// Tells the speech-to-text server about calls, so that a server which loads its model only when it is
// needed can load it while the phone rings, keep it for as long as any call goes on, and let it go
// after a call nobody answered:
//   PUT    <server>/calls/<id>            the call rings, is being dialled or goes on (repeated every 30 s)
//   DELETE <server>/calls/<id>?unload=1   it ended without being answered
//   DELETE <server>/calls/<id>            it was answered, and its last words have been transcribed
// The server decides what to do with these; it holds the model while it has heard of any call.
// Only servers that take WAV files get them (OpenAI-style servers have nothing like it). One without
// them answers 404 and is left to load its model with the first words, as before.
// Pure apart from fetch, which can be replaced in tests.
'use strict';

const EVERY = 30000;
const TIMEOUT = 5000;
const address = t => String(t.server || '').trim().replace(/\/+$/, '');

// servers() returns the servers in use right now (client.inUse()).
function createHolds(servers, { fetchImpl = fetch, log = () => {}, every = EVERY } = {}) {
  const calls = new Map();     // call id -> Map(server address -> server) of the servers told about it
  const failing = new Set();   // servers whose last answer was a failure (said once in the log)
  let timer = null;

  async function tell(method, target, id, unload) {
    const url = `${address(target)}/calls/${encodeURIComponent(id)}${unload ? '?unload=1' : ''}`;
    const headers = {};
    if (target.authHeader && target.authValue) headers[target.authHeader] = target.authValue;
    let problem = null;
    try {
      const res = await fetchImpl(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT) });
      if (!res.ok) problem = `answered ${res.status}`;
    } catch (e) { problem = `can't be reached (${e.cause?.code || e.name || e.message})`; }
    const key = address(target);
    if (!problem) failing.delete(key);
    else if (!failing.has(key)) { failing.add(key); log(`${key}/calls ${problem}: the server loads its model with the first words instead`); }
  }

  function announce(id) {
    const told = calls.get(id);
    for (const t of servers()) {
      if (t.api === 'openai' || !address(t)) continue;
      told.set(address(t), t);
      tell('PUT', t, id, false);
    }
  }

  const holds = {
    // A call rings or is being dialled (or was going on already when the plugin started).
    start(id) {
      if (calls.has(id)) return;
      calls.set(id, new Map());
      announce(id);
      if (!timer) { timer = setInterval(() => { for (const c of calls.keys()) announce(c); }, every); timer.unref?.(); }
    },
    // The call is over. unload: nobody answered it.
    end(id, { unload = false } = {}) {
      const told = calls.get(id);
      if (!told) return Promise.resolve();
      calls.delete(id);
      if (!calls.size) { clearInterval(timer); timer = null; }
      return Promise.all([...told.values()].map(t => tell('DELETE', t, id, unload)));
    },
    endAll: () => Promise.all([...calls.keys()].map(id => holds.end(id))),
    ids: () => [...calls.keys()],
  };
  return holds;
}

module.exports = { createHolds };
