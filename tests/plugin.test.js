// node --test tests/*.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Segmenter, wav } = require('../lib/segmenter');
const { Store, sizeOf } = require('../lib/store');

const chunk = (ms, level) => new Int16Array(16 * ms).fill(level);

test('segmenter: speech bounded by silence becomes one utterance, with a little lead-in', () => {
  const out = [];
  let clock = 1000;
  const s = new Segmenter(u => out.push(u), { now: () => clock });
  for (let i = 0; i < 10; i++) s.push(chunk(100, 0));          // silence before
  clock = 2000;
  for (let i = 0; i < 10; i++) s.push(chunk(100, 3000));       // 1 s of speech
  for (let i = 0; i < 6; i++) s.push(chunk(100, 0));
  assert.equal(out.length, 0, 'not cut during a short pause');
  s.push(chunk(100, 0));                                       // 700 ms of silence ends it
  assert.equal(out.length, 1);
  assert.equal(out[0].startedAt, 2000);
  assert.equal(out[0].pcm.length, 16 * (200 + 1000 + 700), '200 ms lead-in + speech + the closing silence');
  for (let i = 0; i < 20; i++) s.push(chunk(100, 0));
  assert.equal(out.length, 1, 'silence alone is never sent');
});

test('segmenter: a click is ignored, long speech is cut, the rest is flushed when the call ends', () => {
  const out = [];
  const s = new Segmenter(u => out.push(u));
  s.push(chunk(100, 3000));
  for (let i = 0; i < 8; i++) s.push(chunk(100, 0));
  assert.equal(out.length, 0, 'under 300 ms of sound is not speech');
  for (let i = 0; i < 130; i++) s.push(chunk(100, 3000));      // 13 s without a pause
  assert.equal(out.length, 1, 'cut at 12 s');
  s.flush();
  assert.equal(out.length, 2, 'what is left goes out when the call ends');
});

test('wav: a valid 16 kHz mono 16-bit header', () => {
  const b = wav(new Int16Array([1, -2, 3]));
  assert.equal(b.length, 50);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(24), 16000);
  assert.equal(b.readUInt16LE(22), 1);
  assert.equal(b.readInt16LE(46), -2);
});

test('store: in memory, the oldest finished conversations make room; the live one stays', () => {
  const s = new Store({ limitBytes: 3000 });
  const mk = (id, t) => s.start({ id, number: '100', display: 'A', startedAt: t });
  const a = mk('a', 1), b = mk('b', 2);
  for (let i = 0; i < 5; i++) s.addLine(a, { at: i, speaker: 'You', text: 'x'.repeat(100) });
  s.end(a, 10);
  for (let i = 0; i < 5; i++) s.addLine(b, { at: 20 + i, speaker: 'Caller', text: 'y'.repeat(100) });
  s.end(b, 30);
  const c = mk('c', 40);
  for (let i = 0; i < 20; i++) s.addLine(c, { at: 50 + i, speaker: 'You', text: 'z'.repeat(100) });
  assert.deepEqual(s.conversations.map(x => x.callId), ['c'], 'a and b were dropped, oldest first');
  assert.equal(s.evicted, 2);
  assert.ok(sizeOf(c) > 3000, 'the conversation in progress is kept even over the limit');
});

test('store: saving to a folder writes each conversation, reloads them, and delete removes the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcripts-'));
  try {
    const s = new Store({ limitBytes: Infinity });
    const a = s.start({ id: 'a', number: '5551234', display: 'Ann / Sales', startedAt: Date.UTC(2026, 0, 2, 3, 4, 5) });
    s.addLine(a, { at: 2, speaker: 'Caller', text: 'second' });
    s.addLine(a, { at: 1, speaker: 'You', text: 'first' });
    assert.deepEqual(a.lines.map(l => l.text), ['first', 'second'], 'lines are kept in the order they were said');
    s.configure({ limitBytes: Infinity, folder: dir });    // switching "save locally" on keeps what was in memory
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^2026-01-02T03-04-05-000Z_Ann_Sales\.json$/);
    const again = new Store({ limitBytes: Infinity, folder: dir });
    assert.equal(again.conversations.length, 1);
    assert.equal(again.conversations[0].lines[1].text, 'second');
    again.remove(again.conversations[0].id);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('servers: the second server takes over when the first is away, and the first is tried again later', async () => {
  const { createClient, RETRY_MS } = require('../lib/servers');
  let clock = 0, mainUp = false;
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    if (url.startsWith('http://main')) {
      if (!mainUp) { const e = new Error('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
      assert.equal(options.headers.Authorization, 'Bearer k');
      assert.ok(options.body instanceof FormData);
      return { ok: true, json: async () => ({ text: ' from main ' }) };
    }
    assert.equal(options.headers['x-local-secret'], 's');
    return { ok: true, json: async () => ({ text: 'from fallback' }) };
  };
  const settings = { server: 'http://main:8790', endpoint: '/v1/audio/transcriptions', api: 'openai', model: 'salm', authHeader: 'Authorization', authValue: 'Bearer k',
    fallbackEnabled: true, fallbackServer: 'http://127.0.0.1:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw', fallbackAuthHeader: 'x-local-secret', fallbackAuthValue: 's' };
  const c = createClient(() => settings, { fetchImpl, now: () => clock });
  const pcm = new Int16Array(1600);
  assert.equal(await c.transcribe(pcm), 'from fallback');
  assert.deepEqual(c.status().using, 'fallback');
  assert.match(c.status().mainError, /can't be reached \(ECONNREFUSED\)/);
  calls.length = 0;
  assert.equal(await c.transcribe(pcm), 'from fallback');
  assert.deepEqual(calls, ['http://127.0.0.1:8787/transcribe'], 'the absent server is not tried for every utterance');
  mainUp = true; clock = RETRY_MS + 1;
  assert.equal(await c.transcribe(pcm), 'from main');
  assert.equal(c.status().using, 'main');
  settings.fallbackEnabled = false; mainUp = false;
  await assert.rejects(() => c.transcribe(pcm), /can't be reached/, 'without a second server the failure is reported');
});

test('servers: either server can be switched off; with both off nothing is sent', async () => {
  const { createClient, anyServer } = require('../lib/servers');
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return { ok: true, json: async () => ({ text: url.startsWith('http://main') ? 'main' : 'second' }) }; };
  const settings = { serverEnabled: false, server: 'http://main:8790', endpoint: '/transcribe', api: 'raw',
    fallbackEnabled: true, fallbackServer: 'http://second:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw' };
  const c = createClient(() => settings, { fetchImpl });
  const pcm = new Int16Array(1600);
  assert.equal(await c.transcribe(pcm), 'second');
  assert.deepEqual(calls, ['http://second:8787/transcribe'], 'the switched-off server is not tried');
  assert.equal(c.status().mainOff, true);
  assert.equal(c.status().off, false);
  settings.serverEnabled = true; settings.fallbackEnabled = false;
  assert.equal(await c.transcribe(pcm), 'main');
  settings.serverEnabled = false;
  assert.equal(anyServer(settings), false);
  assert.equal(c.status().off, true);
  calls.length = 0;
  await assert.rejects(() => c.transcribe(pcm), /switched off/);
  assert.deepEqual(calls, []);
  assert.equal(anyServer({ server: 'http://main:8790' }), true, 'older settings without the switch: on');
});

test('servers: inUse names the server the next utterance goes to', async () => {
  const { createClient } = require('../lib/servers');
  let mainUp = true;
  const fetchImpl = async url => {
    if (url.startsWith('http://main') && !mainUp) throw new Error('fetch failed');
    return { ok: true, json: async () => ({ text: 'x' }) };
  };
  const settings = { server: 'http://main:8790', endpoint: '/transcribe', api: 'raw', fallbackEnabled: true, fallbackServer: 'http://second:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw' };
  const c = createClient(() => settings, { fetchImpl });
  const names = () => c.inUse().map(t => t.server);
  assert.deepEqual(names(), ['http://main:8790'], 'the main server while it works');
  mainUp = false;
  await c.transcribe(new Int16Array(1600));
  assert.deepEqual(names(), ['http://second:8787'], 'the second one while the main one is away');
  settings.serverEnabled = false;
  assert.deepEqual(names(), ['http://second:8787']);
  settings.fallbackEnabled = false;
  assert.deepEqual(names(), [], 'none with both off');
});

const settle = ms => new Promise(r => setTimeout(r, ms));

test('holds: the server hears when a call rings, again while it lasts, and when it is over', async () => {
  const { createHolds } = require('../lib/holds');
  const sent = [];
  const fetchImpl = async (url, o) => { sent.push(`${o.method} ${url} ${JSON.stringify(o.headers)}`); return { ok: true, status: 200 }; };
  const servers = [{ server: 'http://a:1/', api: 'raw', authHeader: 'x-local-secret', authValue: 's' }, { server: 'http://o:2', api: 'openai' }];
  const h = createHolds(() => servers, { fetchImpl, every: 20 });
  h.start('7 1'); h.start('7 1');
  assert.deepEqual(sent, ['PUT http://a:1/calls/7%201 {"x-local-secret":"s"}'], 'once per call; OpenAI-style servers are left out');
  for (let i = 0; i < 100 && sent.length < 3; i++) await settle(20);  // a busy computer runs timers late
  assert.ok(sent.length >= 3 && sent.every(l => l.startsWith('PUT http://a:1/')), 'repeated while the call goes on');
  await h.end('7 1', { unload: true });
  assert.equal(sent.at(-1), 'DELETE http://a:1/calls/7%201?unload=1 {"x-local-secret":"s"}');
  const n = sent.length;
  await settle(50);
  assert.equal(sent.length, n, 'nothing more once no call is left');
  await h.end('7 1');
  assert.equal(sent.length, n, 'a call is let go once');
});

test('holds: a server without /calls is named once in the log and otherwise left alone', async () => {
  const { createHolds } = require('../lib/holds');
  const logs = [];
  const h = createHolds(() => [{ server: 'http://a', api: 'raw' }], { fetchImpl: async () => ({ ok: false, status: 404 }), log: m => logs.push(m) });
  h.start('1'); h.start('2');
  await h.end('1'); await h.end('2', { unload: true });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /http:\/\/a\/calls answered 404/);
});

test('plugin: the model is asked for when a call rings, and let go after a call nobody answered', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    sent.push(`${o.method} ${url.replace('http://asr:8787', '')}`);
    return { ok: true, status: 200, json: async () => ({ text: 'hello' }) };
  };
  const { EventEmitter } = require('node:events');
  const calls = new EventEmitter(), audio = new EventEmitter();
  const settings = { serverEnabled: false, server: '', fallbackEnabled: true, fallbackServer: 'http://asr:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw', saveLocally: false, memoryPercent: 2, live: false };
  const api = {
    settings: { get: () => settings, onChange() {} }, calls: { on: (n, f) => calls.on(n, f), list: () => [] },
    audio: { on: f => audio.on('pcm', f) }, handle() {}, onAction() {}, send() {}, log() {}, system: { totalMemory: 1e9 },
  };
  const plugin = require('../main');
  try {
    plugin.activate(api);
    // a call that rings and is never answered
    calls.emit('start', { id: '1', state: 'ringing' });
    calls.emit('end', { id: '1', state: 'ended' });
    // an answered call, and a second call ringing during it that nobody takes
    calls.emit('start', { id: '2', state: 'ringing' });
    calls.emit('update', { id: '2', state: 'onThePhone' });
    calls.emit('start', { id: '3', state: 'ringing' });
    calls.emit('end', { id: '3', state: 'ended' });
    audio.emit('pcm', { callId: '2', channel: 'remote', pcm: new Int16Array(16 * 1000).fill(3000) });  // a second of speech
    calls.emit('end', { id: '2', state: 'ended' });
    await settle(50);
    assert.deepEqual(sent, [
      'PUT /calls/1', 'DELETE /calls/1?unload=1',
      'PUT /calls/2', 'PUT /calls/3', 'DELETE /calls/3?unload=1',
      'POST /transcribe', 'DELETE /calls/2',  // let go only after its last words, and without unloading
    ]);
  } finally {
    plugin.deactivate();
    globalThis.fetch = realFetch;
  }
});

test('servers: the expected words go along as x-expect (WAV servers) or as the prompt (OpenAI style)', async () => {
  const { createClient } = require('../lib/servers');
  const seen = [];
  const fetchImpl = async (url, o) => { seen.push(o.body instanceof FormData ? `prompt=${o.body.get('prompt')}` : `x-expect=${o.headers['x-expect']}`); return { ok: true, json: async () => ({ text: 'x' }) }; };
  const settings = { server: 'http://main', endpoint: '/transcribe', api: 'raw' };
  const c = createClient(() => settings, { fetchImpl });
  await c.transcribe(new Int16Array(1600), { expect: "Agile, it's Jacob" });
  await c.transcribe(new Int16Array(1600));
  settings.api = 'openai';
  await c.transcribe(new Int16Array(1600), { expect: "Agile, it's Jacob" });
  await c.transcribe(new Int16Array(1600));
  assert.deepEqual(seen, ["x-expect=Agile%2C%20it's%20Jacob", 'x-expect=undefined', "prompt=Agile, it's Jacob", 'prompt=null']);
});

test('plugin: the greeting goes with the first thing said on a call that rang here, and only then', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    if (url.endsWith('/transcribe')) sent.push(o.headers['x-expect'] ? decodeURIComponent(o.headers['x-expect']) : '-');
    return { ok: true, status: 200, json: async () => ({ text: 'hello' }) };
  };
  const { EventEmitter } = require('node:events');
  const calls = new EventEmitter(), audio = new EventEmitter();
  const settings = { serverEnabled: false, fallbackEnabled: true, fallbackServer: 'http://asr:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw', saveLocally: false, memoryPercent: 2, live: false, greeting: " Agile, it's Jacob " };
  const api = {
    settings: { get: () => settings, onChange() {} }, calls: { on: (n, f) => calls.on(n, f), list: () => [] },
    audio: { on: f => audio.on('pcm', f) }, handle() {}, onAction() {}, send() {}, log() {}, system: { totalMemory: 1e9 },
  };
  const say = (callId, channel) => {  // a second of speech and the pause after it
    audio.emit('pcm', { callId, channel, pcm: new Int16Array(16 * 1000).fill(3000) });
    audio.emit('pcm', { callId, channel, pcm: new Int16Array(16 * 800) });
  };
  delete require.cache[require.resolve('../main')];
  const plugin = require('../main');
  try {
    plugin.activate(api);
    calls.emit('start', { id: 'in', state: 'ringing' });
    calls.emit('update', { id: 'in', state: 'onThePhone' });
    say('in', 'remote'); say('in', 'local'); say('in', 'local');
    calls.emit('end', { id: 'in', state: 'ended' });
    calls.emit('start', { id: 'out', state: 'dialing' });
    calls.emit('update', { id: 'out', state: 'onThePhone' });
    say('out', 'local');
    calls.emit('end', { id: 'out', state: 'ended' });
    const realNow = Date.now;
    let ahead = 0;
    Date.now = () => realNow() + ahead;  // in place before the call, so its segmenters read it too
    try {
      calls.emit('start', { id: 'late', state: 'ringing' });
      calls.emit('update', { id: 'late', state: 'onThePhone' });
      ahead = 7000;  // the user only speaks 7 s after answering
      say('late', 'local');
      calls.emit('end', { id: 'late', state: 'ended' });
    } finally { Date.now = realNow; }
    await settle(50);
    assert.deepEqual(sent, ['-', "Agile, it's Jacob", '-', '-', '-'], 'caller, greeting, then later sentences, a dialled call and a late first sentence go without');
  } finally {
    plugin.deactivate();
    globalThis.fetch = realFetch;
  }
});

test('segmenter: the sentence in progress can be looked at; sound that was no speech is reported as dropped', () => {
  const out = [], dropped = [];
  const s = new Segmenter(u => out.push(u), { onDrop: seq => dropped.push(seq), now: () => 5000 });
  assert.equal(s.peek(), null, 'nothing before anyone speaks');
  s.push(chunk(100, 0));
  s.push(chunk(100, 3000));
  for (let i = 0; i < 8; i++) s.push(chunk(100, 0));              // a click, then silence: thrown away
  assert.deepEqual(dropped, [1]);
  assert.equal(s.peek(), null);
  for (let i = 0; i < 10; i++) s.push(chunk(100, 3000));
  s.push(chunk(100, 0));
  const p = s.peek();
  assert.deepEqual([p.seq, p.startedAt, p.speech, p.quiet, p.length], [2, 5000, 16000, 1600, 16 * (100 + 1000 + 100)]);
  assert.equal(p.pcm().length, p.length);
  for (let i = 0; i < 6; i++) s.push(chunk(100, 0));
  assert.equal(out.length, 1);
  assert.equal(out[0].seq, 2, 'the finished sentence carries the same number');
  assert.equal(p.pcm().length, p.length, 'a look taken earlier still gives what it saw');
  assert.deepEqual(dropped, [1]);
});

test('servers: a sentence in progress goes to the server in use, marked x-partial, and a failure changes nothing', async () => {
  const { createClient } = require('../lib/servers');
  const seen = [];
  let down = false;
  const fetchImpl = async (url, o) => {
    seen.push(`${url} ${o.headers['x-partial'] || '-'}`);
    if (down) throw new Error('down');
    return { ok: true, json: async () => ({ text: ' so far ' }) };
  };
  const settings = { server: 'http://main', endpoint: '/transcribe', api: 'raw', fallbackEnabled: true, fallbackServer: 'http://second', fallbackEndpoint: '/transcribe', fallbackApi: 'raw' };
  const c = createClient(() => settings, { fetchImpl });
  assert.equal(await c.peek(new Int16Array(1600)), 'so far');
  down = true;
  await assert.rejects(c.peek(new Int16Array(1600)));
  assert.deepEqual(seen, ['http://main/transcribe 1', 'http://main/transcribe 1'], 'not passed on to the second server');
  assert.deepEqual(c.status(), { using: 'main', mainError: null, mainOff: false, off: false });
  settings.serverEnabled = false; settings.fallbackEnabled = false;
  await assert.rejects(c.peek(new Int16Array(1600)), /switched off/);
});

// A plugin on a stand-in app. hear(url, o) answers a request to the speech-to-text server.
function standIn(settings, hear, more = {}) {
  const { EventEmitter } = require('node:events');
  const calls = new EventEmitter(), audio = new EventEmitter(), sent = [], handlers = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => ({ ok: true, status: 200, json: async () => (url.endsWith('/transcribe') ? await hear(url, o) : {}) });
  const api = {
    settings: { get: () => settings, onChange() {} }, calls: { on: (n, f) => calls.on(n, f), list: () => [] },
    audio: { on: f => audio.on('pcm', f) }, handle: (n, f) => { handlers[n] = f; }, onAction() {}, send: (n, d) => sent.push([n, d]), log() {}, system: { totalMemory: 1e9 }, ...more,
  };
  delete require.cache[require.resolve('../main')];
  const plugin = require('../main');
  plugin.activate(api);
  return { calls, sent, state: () => handlers.state(), invoke: (n, ...a) => handlers[n](...a), stop() { plugin.deactivate(); globalThis.fetch = realFetch; },
    feed: (callId, channel, ms, level) => { for (let i = 0; i < ms / 100; i++) audio.emit('pcm', { callId, channel, pcm: chunk(100, level) }); } };
}
const base = { serverEnabled: false, fallbackEnabled: true, fallbackServer: 'http://asr:8787', fallbackEndpoint: '/transcribe', fallbackApi: 'raw', saveLocally: false, memoryPercent: 2 };

test('plugin: the words of a sentence show while it is said, and the finished sentence replaces them', async () => {
  const asked = [];
  const app = standIn({ ...base }, async (url, o) => {
    const samples = (o.body.length - 44) / 2;
    asked.push(`${o.headers['x-partial'] ? 'partial' : 'final'} ${Math.round(samples / 1600) / 10}s`);
    return { text: o.headers['x-partial'] ? `so far ${asked.length}` : 'The whole sentence.' };
  });
  try {
    app.calls.emit('start', { id: 'c', state: 'onThePhone' });
    app.feed('c', 'remote', 400, 3000);
    await settle(5);
    assert.deepEqual([...asked], [], 'not before half a second of speech');
    app.feed('c', 'remote', 200, 3000);
    await settle(5);
    assert.deepEqual([...asked], ['partial 0.5s']);
    app.feed('c', 'remote', 400, 3000);
    await settle(5);
    assert.deepEqual([...asked], ['partial 0.5s', 'partial 0.8s'], 'one request at a time: not again while one is out');
    app.feed('c', 'remote', 100, 3000);
    await settle(5);
    assert.deepEqual([...asked], ['partial 0.5s', 'partial 0.8s', 'partial 1.1s']);
    const partial = app.sent.filter(([n]) => n === 'partial').map(([, d]) => d);
    assert.deepEqual(partial.map(p => [p.channel, p.speaker, p.seq, p.text]), [['remote', 'Caller', 1, 'so far 1'], ['remote', 'Caller', 1, 'so far 2'], ['remote', 'Caller', 1, 'so far 3']]);
    const s = app.state();
    assert.equal(s.partials.length, 1, 'a page opened now gets the words too');
    assert.equal(s.partials[0].id, s.conversations.at(-1).id);
    assert.equal(s.conversations.at(-1).lines.length, 0);
    app.feed('c', 'remote', 700, 0);  // the speaker pauses
    await settle(5);
    assert.equal(asked.at(-1), 'final 1.8s');
    assert.deepEqual([...asked], ['partial 0.5s', 'partial 0.8s', 'partial 1.1s', 'partial 1.4s', 'final 1.8s'], 'once more at the start of the pause, then nothing until the sentence is finished');
    const after = app.state();
    assert.deepEqual(after.partials, []);
    assert.deepEqual(after.conversations.at(-1).lines.map(l => l.text), ['The whole sentence.']);
    assert.deepEqual(app.sent.at(-1)[0], 'state');
    assert.deepEqual(app.sent.at(-1)[1].partials, [], 'the page is told the words are replaced');
  } finally { app.stop(); }
});

test('plugin: words that arrive after their sentence is finished are not shown; a click leaves nothing', async () => {
  let release;
  const app = standIn({ ...base }, async (url, o) => {
    if (!o.headers['x-partial']) return { text: 'Done.' };
    await new Promise(r => { release = r; });  // the server is slow with the words so far
    return { text: 'late words' };
  });
  try {
    app.calls.emit('start', { id: 'c', state: 'onThePhone' });
    app.feed('c', 'local', 600, 3000);
    app.feed('c', 'local', 700, 0);
    await settle(5);
    assert.deepEqual(app.state().conversations.at(-1).lines.map(l => `${l.speaker}: ${l.text}`), ['You: Done.']);
    release();
    await settle(5);
    assert.deepEqual(app.state().partials, []);
    assert.equal(app.sent.filter(([n]) => n === 'partial').length, 0);
  } finally { app.stop(); }
});

test('plugin: with the setting off, or while the finished sentence fails, the old behaviour and the words seen are kept', async () => {
  const asked = [];
  const settings = { ...base, live: false };
  let fail = false;
  const app = standIn(settings, async (url, o) => {
    asked.push(o.headers['x-partial'] ? 'partial' : 'final');
    if (fail && !o.headers['x-partial']) throw new Error('down');
    return { text: o.headers['x-partial'] ? 'words seen' : 'Final.' };
  });
  try {
    app.calls.emit('start', { id: 'c', state: 'onThePhone' });
    app.feed('c', 'remote', 2000, 3000);
    app.feed('c', 'remote', 700, 0);
    await settle(5);
    assert.deepEqual([...asked], ['final'], 'off: one request per sentence');
    settings.live = true; fail = true;
    app.feed('c', 'remote', 1000, 3000);
    await settle(5);
    app.feed('c', 'remote', 700, 0);
    await settle(5);
    assert.deepEqual([...asked], ['final', 'partial', 'partial', 'final'], 'the second look is at the start of the pause, with the whole sentence');
    assert.deepEqual(app.state().conversations.at(-1).lines.map(l => l.text), ['Final.', 'words seen']);
    assert.deepEqual(app.state().partials, []);
  } finally { app.stop(); }
});

test('plugin: a test transcribes the microphone without a call and is gone when it is closed, files and all', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'transcripts-'));
  const settings = { ...base, saveLocally: true, folder };
  const app = standIn(settings, async (url, o) => ({ text: o.headers['x-partial'] ? 'testing one' : 'Testing one two.' }));
  const speak = ms => { for (let i = 0; i < ms / 100; i++) app.invoke('testAudio', chunk(100, 3000).buffer); };
  const pause = () => { for (let i = 0; i < 7; i++) app.invoke('testAudio', chunk(100, 0).buffer); };
  try {
    assert.equal(app.invoke('testAudio', chunk(100, 3000).buffer), false, 'no test: the page is told so');
    const id = app.invoke('testStart');
    assert.equal(app.invoke('testStart'), id, 'one test at a time');
    let s = app.state();
    assert.deepEqual([s.testId, s.keepTests, s.conversations.at(-1).display, s.liveIds.includes(id)], [id, false, 'Transcription test', true]);
    speak(1000);
    await settle(5);
    assert.deepEqual(app.state().partials.map(p => [p.id, p.speaker, p.text]), [[id, 'You', 'testing one']], 'words show while they are said');
    pause();
    await settle(5);
    assert.deepEqual(app.state().conversations.at(-1).lines.map(l => `${l.speaker}: ${l.text}`), ['You: Testing one two.']);
    assert.deepEqual(fs.readdirSync(folder), [], 'nothing of a test is written');
    app.invoke('testStop');
    await settle(5);
    s = app.state();
    assert.deepEqual([s.testId, s.conversations.length, s.liveIds.length], [null, 0, 0], 'closed: wiped');
    assert.deepEqual(fs.readdirSync(folder), []);
    assert.equal(app.invoke('testAudio', chunk(100, 3000).buffer), false);

    settings.keepTests = true;  // the option to keep them
    const kept = app.invoke('testStart');
    speak(1000); pause();
    await settle(5);
    app.invoke('testStop');
    await settle(5);
    s = app.state();
    assert.deepEqual(s.conversations.map(c => [c.id, c.lines.length, c.endedAt > 0]), [[kept, 1, true]], 'kept in the list');
    assert.equal(fs.readdirSync(folder).length, 1, 'and saved like a call');
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8')).temp, undefined);
  } finally { app.stop(); fs.rmSync(folder, { recursive: true, force: true }); }
});

test('plugin: a call ends a test, and no test starts during a call or with the servers off', async () => {
  const settings = { ...base };
  const app = standIn(settings, async () => ({ text: 'Words.' }));
  try {
    const id = app.invoke('testStart');
    for (let i = 0; i < 10; i++) app.invoke('testAudio', chunk(100, 3000).buffer);
    app.calls.emit('start', { id: 'real', state: 'ringing' });
    assert.equal(app.state().testId, id, 'ringing alone leaves it');
    app.calls.emit('update', { id: 'real', state: 'onThePhone' });
    assert.equal(app.invoke('testAudio', chunk(100, 3000).buffer), false, 'the page lets go of the microphone');
    await settle(5);
    const s = app.state();
    assert.equal(s.testId, null);
    assert.deepEqual(s.conversations.map(c => c.id.split('-')[0]), ['real'], 'the test is gone, the call is there');
    assert.throws(() => app.invoke('testStart'), /call is in progress/);
    app.calls.emit('end', { id: 'real', state: 'ended' });
    await settle(5);
    settings.fallbackEnabled = false;
    assert.throws(() => app.invoke('testStart'), /switched off/);
    assert.equal(app.invoke('testAudio', 'not audio'), false);
  } finally { app.stop(); }
});

test('plugin: how often the words are asked for follows "Live text updates per second"', async () => {
  const asked = [];
  const settings = { ...base, liveRate: 1 };
  const app = standIn(settings, async (url, o) => {
    if (o.headers['x-partial']) asked.push(Math.round((o.body.length - 44) / 3200) / 10);
    return { text: `words ${asked.length}` };
  });
  const speak = async times => { for (let i = 0; i < times; i++) { app.feed('c', 'remote', 200, 3000); await settle(5); } };
  try {
    app.calls.emit('start', { id: 'c', state: 'onThePhone' });
    app.feed('c', 'remote', 500, 3000);
    await settle(5);
    await speak(6);  // up to 1.7 s
    assert.deepEqual([...asked], [0.5, 1.5], 'once a second');
    settings.liveRate = 4;
    await speak(4);  // up to 2.5 s
    assert.deepEqual(asked.slice(2), [1.8, 2.1, 2.4], 'four a second: each time a quarter second has been added (audio comes here in tenths)');
    settings.liveRate = 99;
    await speak(2);
    assert.deepEqual(asked.slice(5), [2.7], 'never more than four');
    delete settings.liveRate;
    await speak(2);
    assert.deepEqual(asked.slice(6), [3.0, 3.3], 'four when nothing is set');
  } finally { app.stop(); }
});

test('plugin: other plugins are told of the conversation and of whether someone is speaking', async () => {
  const told = [];
  const app = standIn({ ...base, live: false }, async () => ({ text: 'Hello there.' }), { events: { publish: (name, data) => told.push([name, name === 'speaking' ? data.speaking : `${data.live ? 'live' : 'over'} ${data.display} ${data.lines.map(l => `${l.speaker}: ${l.text}`).join(' / ')}`]) } });
  try {
    app.calls.emit('start', { id: 'c', display: 'Dana', state: 'onThePhone' });
    app.feed('c', 'remote', 600, 3000);
    app.feed('c', 'remote', 700, 0);
    await settle(5);
    app.calls.emit('end', { id: 'c', state: 'ended' });
    await settle(5);
    assert.deepEqual(told, [
      ['conversation', 'live Dana '],
      ['speaking', true],
      ['conversation', 'live Dana Caller: Hello there.'],
      ['speaking', false],
      ['conversation', 'over Dana Caller: Hello there.'],
    ]);
  } finally { app.stop(); }
});

test('plugin: an earlier call that is opened, or whose notes are asked for, is told to other plugins; a call in progress is not', async () => {
  const told = [];
  const app = standIn({ ...base, live: false }, async () => ({ text: 'Hello there.' }), {
    events: { publish: (name, data) => { if (name === 'selected' || name === 'notes') told.push([name, data && `${data.live ? 'live' : 'over'} ${data.display} ${data.lines.length}`]); } },
    pluginInfo: id => ({ running: id === 'live-notes' }),
  });
  try {
    app.calls.emit('start', { id: 'c', display: 'Dana', state: 'onThePhone' });
    app.feed('c', 'remote', 600, 3000);
    app.feed('c', 'remote', 700, 0);
    await settle(5);
    const id = app.state().conversations.at(-1).id;
    assert.equal(app.state().notesOn, true, 'the page shows "Notes" while the notes plugin is on');
    app.invoke('selected', id);
    assert.equal(app.invoke('notes', id), false, 'not for the call in progress');
    app.calls.emit('end', { id: 'c', state: 'ended' });
    await settle(5);
    app.invoke('selected', id);
    assert.equal(app.invoke('notes', id), true);
    app.invoke('selected', null);
    app.invoke('selected', 'gone');
    assert.deepEqual(told, [['selected', null], ['selected', 'over Dana 1'], ['notes', 'over Dana 1'], ['selected', null], ['selected', null]]);
  } finally { app.stop(); }
});
