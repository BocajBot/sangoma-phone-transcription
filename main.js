// Call Transcription: a plugin for the unofficial Sangoma Phone builds (sangoma-phone-linux).
// Call audio arrives live from the app, is cut into utterances and sent to a Whisper server; the text
// shows up in the transcript window a moment after it was said.
'use strict';
const { Segmenter, wav } = require('./lib/segmenter');
const { Store } = require('./lib/store');
const { createClient, anyServer } = require('./lib/servers');
const { createHolds } = require('./lib/holds');

const SPEAKER = { local: 'You', remote: 'Caller' };
// A page with lines of text, drawn in the colour of the app's own navigation icons.
const ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l4 4v14H6z"/><path d="M9 11h7M9 15h7M9 7h4"/></svg>';
let api, store, client, holds, win = null;
const live = new Map();   // call id -> { conversation, segmenters: { local, remote }, pending }
let queue = Promise.resolve();
let lastError = null;
let watchdog = null;

const limitFor = s => (s.saveLocally ? Infinity : api.system.totalMemory * Math.min(85, s.memoryPercent) / 100);
const storeOptions = s => ({ limitBytes: limitFor(s), folder: s.saveLocally ? s.folder : '' });

const transcribe = pcm => client.transcribe(pcm);

const view = c => ({ id: c.id, number: c.number, display: c.display, startedAt: c.startedAt, endedAt: c.endedAt, lines: c.lines });
const snapshot = () => ({
  conversations: store.conversations.map(view), evicted: store.evicted, error: lastError,
  saving: !!store.folder, folder: store.folder, liveIds: [...live.values()].map(l => l.conversation.id),
  // audio arrives all the time during a call, silence included: a gap means the app stopped passing it on
  noAudio: [...live.values()].some(l => Date.now() - l.audioAt > 15000),
  server: client.status(),
});
const refresh = () => api.send('state', snapshot());

// In builds whose plugin host has it, the transcripts are an entry in the app's top bar (after Chat);
// in older ones they get a window of their own.
function openWindow() {
  if (api.showNavItem) return api.showNavItem('transcripts');
  if (win && !win.isDestroyed()) { win.show(); return; }
  win = api.openWindow('window/transcripts.html', { width: 720, height: 620, title: 'Call Transcripts' });
}

const ANSWERED = new Set(['onThePhone', 'onHold']);

// A call only becomes a conversation once it is answered: calls that ring and are never taken (and the
// ringing before an answer) are not transcribed and leave nothing behind.
function startCall(call) {
  if (live.has(call.id) || !ANSWERED.has(call.state)) return;
  const conversation = store.start({ ...call, startedAt: Date.now() });
  const entry = { conversation, segmenters: {}, pending: 0, audioAt: Date.now() };
  for (const channel of ['local', 'remote']) {
    entry.segmenters[channel] = new Segmenter(u => {
      entry.pending++;
      // One request at a time, in the order things were said. Nothing may break the chain: a step
      // that throws would silently stop every later one.
      queue = queue.then(async () => {
        try {
          const text = await transcribe(u.pcm);
          lastError = null;
          if (text) store.addLine(conversation, { at: u.startedAt, speaker: SPEAKER[channel], text });
        } catch (e) {
          lastError = e.message;
          api.log('transcription failed:', e.message);
        }
        entry.pending--;
        try { refresh(); } catch (e) { api.log('refresh failed:', e.message); }
      }).catch(e => api.log('queue step failed:', e && e.message));
    });
  }
  live.set(call.id, entry);
  if (api.settings.get().openOnCall) openWindow();
  refresh();
}

function endCall(call) {
  const entry = live.get(call.id);
  if (!entry) return;
  for (const s of Object.values(entry.segmenters)) s.flush();
  live.delete(call.id);
  queue = queue.then(() => {
    holds.end(call.id);  // its last words are in: the server can let the model go when it likes
    if (entry.conversation.lines.length) store.end(entry.conversation, call.endedAt || Date.now());
    else store.remove(entry.conversation.id);  // answered, but nothing was said
    refresh();
  });
  refresh();
}

module.exports = {
  activate(pluginApi) {
    api = pluginApi;
    store = new Store(storeOptions(api.settings.get()));
    client = createClient(() => api.settings.get());
    // The server is told when a call rings, so the model is ready before anyone speaks; and when it
    // ends, so the model can go after a call nobody answered (lib/holds.js).
    holds = createHolds(() => client.inUse(), { log: (...a) => api.log(...a) });
    api.settings.onChange(s => { try { store.configure(storeOptions(s)); lastError = null; } catch (e) { lastError = `Can't use the folder: ${e.message}`; } refresh(); });
    api.calls.on('start', call => { holds.start(call.id); startCall(call); });
    api.calls.on('update', call => {
      startCall(call);  // answered now?
      const entry = live.get(call.id);
      if (entry) { Object.assign(entry.conversation, { number: call.number || entry.conversation.number, display: call.display || entry.conversation.display }); refresh(); }
    });
    api.calls.on('end', call => {
      if (!live.has(call.id)) holds.end(call.id, { unload: true });  // never answered
      endCall(call);
    });
    api.audio.on(({ callId, channel, pcm }) => {
      const entry = live.get(callId);
      if (!entry) return;
      entry.audioAt = Date.now();
      if (!anyServer(api.settings.get())) return;  // both servers switched off: the audio goes nowhere
      entry.segmenters[channel].push(pcm);
    });
    api.handle('state', snapshot);
    api.handle('remove', id => { store.remove(id); refresh(); });
    // The page can't write to the clipboard itself (the app only grants pages media permissions).
    api.handle('copy', text => { require('electron').clipboard.writeText(String(text)); return true; });
    api.onAction('open', openWindow);
    for (const call of api.calls.list ? api.calls.list() : []) { holds.start(call.id); startCall(call); }  // switched on during a call
    watchdog = setInterval(() => { if (live.size) refresh(); }, 5000);
    // The call in progress (the app's own call list with hold, transfer, merge, hang up...) stays in view
    // above the transcript. For a transfer the app's dialer is needed, so the page steps aside meanwhile.
    // Hosts before plugin API 3 ignore the pin and show the page alone.
    if (api.addNavItem) {
      api.addNavItem({ id: 'transcripts', label: 'Transcripts', file: 'window/transcripts.html', icon: ICON,
        pin: { selector: '.calls', when: '.callRow, .CallRow, .incomingCallRow', stepAsideFor: '.dialer .dialButton.transfer' } });
    }
  },
  deactivate() { clearInterval(watchdog); for (const id of [...live.keys()]) endCall({ id, endedAt: Date.now() }); holds.endAll(); },
};
