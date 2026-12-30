// Call Transcription: a plugin for the unofficial Sangoma Phone builds (sangoma-phone-linux).
// Call audio arrives live from the app, is cut into utterances and sent to a Whisper server. While a
// sentence is still being said, its audio so far is sent about once a second and the words show at
// once; the finished sentence replaces them when the speaker pauses.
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
let waiting = 0;          // finished utterances not transcribed yet
// Words of the sentences still being said: `${conversation id}:${channel}` -> { id, channel, speaker, seq, at, text }
const partials = new Map();
let peeking = false;      // one request for such words at a time
let peekFailed = false;   // said once in the log, not for every try
// A test: the Transcripts page sends the microphone, and what is said shows as it would in a call.
// One at a time. It is thrown away when it is closed, unless the settings say to keep tests.
let testId = null;
const TEST_NAME = 'Transcription test';
const TEST_SILENT_MS = 5000;   // no audio from the page for this long: it was closed or left
const TEST_IDLE_MS = 120000;   // nothing said for this long: the microphone is not left open
// A sentence is looked at once it has this much speech in it, and again as often as the settings say
// ("Live text updates per second"); not during a pause, where it is either about to end or has nothing new.
const PEEK = { speech: 8000, quiet: 4800 };  // samples at 16 kHz: 0.5 s, 0.3 s
// How much more of a sentence there must be before it is looked at again. Audio arrives about four
// times a second, so more often than that is not possible; a server that takes longer than this to
// answer is asked as often as it answers.
const peekStep = () => 16000 / Math.min(4, Math.max(1, Number(api.settings.get().liveRate) || 4));
let lastError = null;
let watchdog = null;

const limitFor = s => (s.saveLocally ? Infinity : api.system.totalMemory * Math.min(85, s.memoryPercent) / 100);
const storeOptions = s => ({ limitBytes: limitFor(s), folder: s.saveLocally ? s.folder : '' });

const transcribe = (pcm, expect) => client.transcribe(pcm, { expect });

const view = c => ({ id: c.id, number: c.number, display: c.display, startedAt: c.startedAt, endedAt: c.endedAt, lines: c.lines });
const snapshot = () => ({
  conversations: store.conversations.map(view), evicted: store.evicted, error: lastError,
  partials: [...partials.values()],
  notesOn: notesOn(),
  testId: testId && live.has(testId) ? live.get(testId).conversation.id : null, keepTests: !!api.settings.get().keepTests,
  saving: !!store.folder, folder: store.folder, liveIds: [...live.values()].map(l => l.conversation.id),
  // audio arrives all the time during a call, silence included: a gap means the app stopped passing it on
  noAudio: [...live.values()].some(l => Date.now() - l.audioAt > 15000),
  server: client.status(),
});
const refresh = () => api.send('state', snapshot());

// For other plugins (app builds with plugin API 6), e.g. one that keeps notes of the call:
//   'conversation'  { id, callId, test, live, display, number, startedAt, endedAt, lines: [{ at, speaker, text }] }
//                   when a call is answered, with each finished sentence, and when the call is over (live: false)
//   'speaking'      { speaking }  someone is in the middle of a sentence, or one is still being transcribed
const publish = (name, data) => { if (api.events) { try { api.events.publish(name, data); } catch (e) { api.log('publish failed:', e.message); } } };
//   'selected'      the same of an earlier call that was opened on the Transcripts page; null when it was left again
//   'notes'         the same of an earlier call whose "Notes" button was pressed
const describe = (c, isLive, test) => ({ id: c.id, callId: c.callId, test: !!test, live: isLive, display: c.display, number: c.number, startedAt: c.startedAt, endedAt: isLive ? null : (c.endedAt || Date.now()), lines: c.lines.map(l => ({ at: l.at, speaker: l.speaker, text: l.text })) });
const tell = (entry, isLive) => publish('conversation', describe(entry.conversation, isLive, entry.test));
// An earlier call by its id, described for other plugins; null if it is not one (not there, or still going on).
const earlier = id => { const c = store.conversations.find(x => x.id === id); return c && ![...live.values()].some(e => e.conversation === c) ? describe(c, false, false) : null; };
// The plugin that keeps notes, if it is installed and on: then earlier calls get a "Notes" button.
const notesOn = () => { try { return !!(api.pluginInfo && api.events && api.pluginInfo('live-notes').running); } catch { return false; } };
let wasSpeaking = false;
function tellSpeaking() {
  const speaking = waiting > 0 || [...live.values()].some(e => e.segmenters.local.length > 0 || e.segmenters.remote.length > 0);
  if (speaking !== wasSpeaking) publish('speaking', { speaking: wasSpeaking = speaking });
}

// In builds whose plugin host has it, the transcripts are an entry in the app's top bar (after Chat);
// in older ones they get a window of their own.
function openWindow() {
  if (api.showNavItem) return api.showNavItem('transcripts');
  if (win && !win.isDestroyed()) { win.show(); return; }
  win = api.openWindow('window/transcripts.html', { width: 720, height: 620, title: 'Call Transcripts' });
}

// The words so far of a sentence in progress are no longer needed: it is finished (its line is in the
// transcript), failed, or was no speech after all.
function settle(entry, channel, seq) {
  entry.done[channel] = Math.max(entry.done[channel], seq);
  const key = `${entry.conversation.id}:${channel}`;
  if (partials.has(key) && partials.get(key).seq <= seq) { partials.delete(key); return true; }
  return false;
}

// Sends the sentence in progress, as far as it has got, to show its words now. One request at a time,
// the caller's side first, and never while a finished sentence waits: that one matters more.
function peekNext() {
  if (peeking || waiting || api.settings.get().live === false) return;
  for (const channel of ['remote', 'local']) {
    for (const entry of live.values()) {
      const p = entry.segmenters[channel].peek(), last = entry.peeked[channel];
      if (!p || p.speech < PEEK.speech || p.quiet > PEEK.quiet) continue;
      if (last.seq === p.seq && p.length - last.length < peekStep()) continue;
      entry.peeked[channel] = { seq: p.seq, length: p.length };
      peeking = true;
      client.peek(p.pcm()).then(text => {
        peekFailed = false;
        if (!text || entry.done[channel] >= p.seq) return;  // nothing heard yet, or the sentence is finished by now
        const key = `${entry.conversation.id}:${channel}`, shown = partials.get(key);
        if (shown && (shown.seq > p.seq || (shown.seq === p.seq && shown.text === text))) return;
        const partial = { id: entry.conversation.id, channel, speaker: SPEAKER[channel], seq: p.seq, at: p.startedAt, text };
        partials.set(key, partial);
        api.send('partial', partial);
      }).catch(e => {
        if (!peekFailed) api.log('words of a sentence in progress not available:', e && e.message);
        peekFailed = true;
      }).finally(() => { peeking = false; });
      return;
    }
  }
}

const ANSWERED = new Set(['onThePhone', 'onHold']);
const incoming = new Set();  // calls that rang here, as opposed to calls dialled from here
// How you answer the phone is said quickly while the call connects, and speech-to-text gets it wrong
// nearly every time. The first thing you say on a call that rang here, if you say it within this long,
// is sent with the greeting from the settings: the server writes the greeting when it fits the sound.
const GREETING_MS = 6000;

// A call only becomes a conversation once it is answered: calls that ring and are never taken (and the
// ringing before an answer) are not transcribed and leave nothing behind.
function startCall(call, { test = false } = {}) {
  if (live.has(call.id) || !ANSWERED.has(call.state)) return;
  if (!test) endTest();  // a call is answered: the microphone is the call's now
  const conversation = store.start({ ...call, startedAt: Date.now() });
  if (test) conversation.temp = !api.settings.get().keepTests;
  const entry = { conversation, test, spokeAt: Date.now(), segmenters: {}, pending: 0, audioAt: Date.now(), greeting: incoming.has(call.id),
    peeked: { local: { seq: 0, length: 0 }, remote: { seq: 0, length: 0 } },  // how far each sentence in progress was last sent
    done: { local: 0, remote: 0 } };                                          // the last sentence of each side that is settled
  for (const channel of ['local', 'remote']) {
    entry.segmenters[channel] = new Segmenter(u => {
      let expect = '';
      if (channel === 'local' && entry.greeting) {
        entry.greeting = false;
        if (u.startedAt - conversation.startedAt < GREETING_MS) expect = String(api.settings.get().greeting || '').trim();
      }
      entry.pending++;
      entry.spokeAt = Date.now();
      waiting++;
      // One request at a time, in the order things were said. Nothing may break the chain: a step
      // that throws would silently stop every later one.
      queue = queue.then(async () => {
        try {
          const text = await transcribe(u.pcm, expect);
          lastError = null;
          if (text) { store.addLine(conversation, { at: u.startedAt, speaker: SPEAKER[channel], text }); tell(entry, live.get(call.id) === entry); }
        } catch (e) {
          lastError = e.message;
          api.log('transcription failed:', e.message);
          // better the words that showed while it was said than nothing
          const shown = partials.get(`${conversation.id}:${channel}`);
          if (shown && shown.seq === u.seq) store.addLine(conversation, { at: u.startedAt, speaker: SPEAKER[channel], text: shown.text });
        }
        entry.pending--;
        waiting--;
        settle(entry, channel, u.seq);  // the line is in: the words shown meanwhile go
        tellSpeaking();
        try { refresh(); } catch (e) { api.log('refresh failed:', e.message); }
      }).catch(e => api.log('queue step failed:', e && e.message));
    }, { onDrop: seq => { if (settle(entry, channel, seq)) refresh(); } });
  }
  live.set(call.id, entry);
  tell(entry, true);
  if (!test && api.settings.get().openOnCall) openWindow();
  refresh();
}

function endCall(call) {
  const entry = live.get(call.id);
  if (!entry) return;
  for (const s of Object.values(entry.segmenters)) s.flush();
  live.delete(call.id);
  queue = queue.then(() => {
    holds.end(call.id);  // its last words are in: the server can let the model go when it likes
    const c = entry.conversation;
    tell(entry, false);  // its last words are in
    tellSpeaking();
    if (entry.test && api.settings.get().keepTests) delete c.temp;  // kept: from here on it is saved like a call
    if (c.lines.length && !c.temp) store.end(c, call.endedAt || Date.now());
    else store.remove(c.id);  // answered, but nothing was said; or a test, which goes when it is closed
    refresh();
  });
  refresh();
}

// Audio of a call (or of the test) as it arrives.
function hear(callId, channel, pcm) {
  const entry = live.get(callId);
  if (!entry) return;
  entry.audioAt = Date.now();
  if (!anyServer(api.settings.get())) return;  // both servers switched off: the audio goes nowhere
  entry.segmenters[channel].push(pcm);
  tellSpeaking();
  peekNext();
}

function startTest() {
  if (testId && live.has(testId)) return live.get(testId).conversation.id;
  if (!anyServer(api.settings.get())) throw new Error('both speech-to-text servers are switched off under Plugins');
  if ([...live.values()].some(e => !e.test)) throw new Error('a call is in progress');
  testId = `test-${Date.now()}`;
  holds.start(testId);  // the server loads its model, as it does when a call rings
  startCall({ id: testId, number: '', display: TEST_NAME, state: 'onThePhone' }, { test: true });
  return live.get(testId).conversation.id;
}

function endTest() {
  if (!testId) return;
  const id = testId;
  testId = null;
  if (live.has(id)) endCall({ id, endedAt: Date.now() });
  else holds.end(id);
}

// What the page sends: 16-bit samples at 16 kHz, as an ArrayBuffer (or a view of one).
function samples(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
  if (!bytes || bytes.length < 2 || bytes.length > 2 * 16000 * 5) return null;
  return new Int16Array(bytes.slice(0, bytes.length & ~1).buffer);
}

module.exports = {
  activate(pluginApi) {
    api = pluginApi;
    partials.clear(); waiting = 0; peeking = false; peekFailed = false; testId = null; wasSpeaking = false;
    store = new Store(storeOptions(api.settings.get()));
    client = createClient(() => api.settings.get());
    // The server is told when a call rings, so the model is ready before anyone speaks; and when it
    // ends, so the model can go after a call nobody answered (lib/holds.js).
    holds = createHolds(() => client.inUse(), { log: (...a) => api.log(...a) });
    api.settings.onChange(s => { try { store.configure(storeOptions(s)); lastError = null; } catch (e) { lastError = `Can't use the folder: ${e.message}`; } refresh(); });
    api.calls.on('start', call => {
      if (call.state === 'ringing') incoming.add(call.id);
      holds.start(call.id);
      startCall(call);
    });
    api.calls.on('update', call => {
      startCall(call);  // answered now?
      const entry = live.get(call.id);
      if (entry) { Object.assign(entry.conversation, { number: call.number || entry.conversation.number, display: call.display || entry.conversation.display }); refresh(); }
    });
    api.calls.on('end', call => {
      if (!live.has(call.id)) holds.end(call.id, { unload: true });  // never answered
      incoming.delete(call.id);
      endCall(call);
    });
    api.audio.on(({ callId, channel, pcm }) => hear(callId, channel, pcm));
    api.handle('testStart', startTest);
    // an update of the app or of this plugin waits until a test in progress is closed (plugin API 4)
    if (api.app && api.app.holdRestart) api.app.holdRestart(() => !!(testId && live.has(testId)));
    api.handle('testStop', () => { endTest(); return true; });
    // false tells the page that the test is over (ended here), so it lets go of the microphone
    api.handle('testAudio', data => {
      const pcm = samples(data);
      if (!pcm || !testId || !live.has(testId)) return false;
      hear(testId, 'local', pcm);
      return true;
    });
    api.handle('state', snapshot);
    api.handle('selected', id => { publish('selected', id ? earlier(id) : null); return true; });
    api.handle('notes', id => { const c = earlier(id); if (c) publish('notes', c); return !!c; });
    api.handle('remove', id => { store.remove(id); refresh(); });
    // The page can't write to the clipboard itself (the app only grants pages media permissions).
    api.handle('copy', text => { require('electron').clipboard.writeText(String(text)); return true; });
    api.onAction('open', openWindow);
    for (const call of api.calls.list ? api.calls.list() : []) { holds.start(call.id); startCall(call); }  // switched on during a call
    watchdog = setInterval(() => {
      const t = testId && live.get(testId), now = Date.now();
      if (t && (now - t.audioAt > TEST_SILENT_MS || now - t.spokeAt > TEST_IDLE_MS)) endTest();
      if (live.size) refresh();
    }, 5000);
    // The call in progress (the app's own call list with hold, transfer, merge, hang up...) stays in view
    // above the transcript. For a transfer the app's dialer is needed, so the page steps aside meanwhile.
    // Hosts before plugin API 3 ignore the pin and show the page alone.
    if (api.addNavItem) {
      api.addNavItem({ id: 'transcripts', label: 'Transcripts', file: 'window/transcripts.html', icon: ICON,
        pin: { selector: '.calls', when: '.callRow, .CallRow, .incomingCallRow', stepAsideFor: '.dialer .dialButton.transfer' } });
    }
  },
  deactivate() { clearInterval(watchdog); partials.clear(); testId = null; for (const id of [...live.keys()]) endCall({ id, endedAt: Date.now() }); holds.endAll(); },
};
