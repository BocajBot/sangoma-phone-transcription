// Sends an utterance to the speech-to-text server, and to a second one when the first can't be reached
// or is switched off. Either can be switched off; with both off nothing is sent.
// Pure apart from fetch, which can be replaced in tests.
'use strict';
const { wav } = require('./segmenter');

const RETRY_MS = 30000;      // how long the main server is left alone after it failed
const MAIN_TIMEOUT = 15000;  // with a fallback at hand, don't wait long for the main one
const TIMEOUT = 60000;
const PEEK_TIMEOUT = 8000;   // for the words of a sentence still being said: late, they are no use

const main = s => ({ name: 'main', server: s.server, endpoint: s.endpoint, api: s.api, model: s.model, language: s.language, authHeader: s.authHeader, authValue: s.authValue });
// Which servers are switched on (and have an address).
const useMain = s => s.serverEnabled !== false && !!String(s.server || '').trim();
const useSecond = s => !!(s.fallbackEnabled && String(s.fallbackServer || '').trim());
const anyServer = s => useMain(s) || useSecond(s);
const second = s => ({ name: 'fallback', server: s.fallbackServer, endpoint: s.fallbackEndpoint, api: s.fallbackApi, model: s.fallbackModel, language: s.language, authHeader: s.fallbackAuthHeader, authValue: s.fallbackAuthValue });

async function post(target, pcm, timeout, fetchImpl, expect, partial) {
  const url = String(target.server || '').replace(/\/+$/, '') + '/' + String(target.endpoint || '').replace(/^\/+/, '');
  const headers = {};
  if (target.authHeader && target.authValue) headers[target.authHeader] = target.authValue;
  let body = wav(pcm);
  if (target.api === 'openai') {
    const form = new FormData();
    form.append('file', new Blob([body], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', target.model || 'whisper-1');
    if (target.language) form.append('language', target.language);
    if (expect) form.append('prompt', expect);  // Whisper reads it as the words that came just before
    form.append('response_format', 'json');
    body = form;
  } else {
    headers['content-type'] = 'audio/wav';
    if (expect) headers['x-expect'] = encodeURIComponent(expect);  // headers are Latin-1
    if (partial) headers['x-partial'] = '1';  // a sentence still being said: more of it follows
  }
  let res;
  try { res = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeout) }); }
  catch (e) { throw new Error(`${url} can't be reached (${e.cause?.code || e.name || e.message})`); }
  if (!res.ok) throw new Error(`${url} answered ${res.status}${res.status === 401 ? ' (check the secret under Plugins)' : ''}`);
  return String((await res.json()).text || '').trim();
}

// getSettings() returns the plugin's current settings each time, so changes apply to the next utterance.
// transcribe(pcm, { expect }) is for a finished sentence, peek(pcm) for one still being said. expect = words the speaker very likely said (the greeting they answer with).
function createClient(getSettings, { fetchImpl = fetch, now = Date.now } = {}) {
  let mainDownUntil = 0, using = 'main', mainError = null;
  return {
    async transcribe(pcm, { expect = '' } = {}) {
      const s = getSettings();
      const hasMain = useMain(s), hasSecond = useSecond(s);
      if (!hasMain && !hasSecond) throw new Error('both speech-to-text servers are switched off');
      if (!hasMain) mainError = null;
      if (hasMain && (!hasSecond || now() >= mainDownUntil)) {
        try {
          const text = await post(main(s), pcm, hasSecond ? MAIN_TIMEOUT : TIMEOUT, fetchImpl, expect);
          using = 'main'; mainError = null; mainDownUntil = 0;
          return text;
        } catch (e) {
          if (!hasSecond) throw e;
          mainError = e.message;
          mainDownUntil = now() + RETRY_MS;  // don't hold up every utterance on a server that is away
        }
      }
      const text = await post(second(s), pcm, TIMEOUT, fetchImpl, expect);
      using = 'fallback';
      return text;
    },
    // The words so far of a sentence still being said. Goes to the server in use and nowhere else, and
    // changes nothing here when it fails: the finished sentence follows through transcribe().
    async peek(pcm) {
      const [target] = this.inUse();
      if (!target) throw new Error('both speech-to-text servers are switched off');
      return post(target, pcm, PEEK_TIMEOUT, fetchImpl, '', true);
    },
    // The servers the next utterance goes to: the main one, or the second one while the main one is
    // away or switched off.
    inUse() {
      const s = getSettings();
      const hasMain = useMain(s), hasSecond = useSecond(s);
      return [hasMain && (!hasSecond || using === 'main') && main(s), hasSecond && (!hasMain || using === 'fallback') && second(s)].filter(Boolean);
    },
    status: () => {
      const s = getSettings();
      return { using, mainError, mainOff: !useMain(s), off: !anyServer(s) };
    },
  };
}

module.exports = { createClient, anyServer, RETRY_MS };
