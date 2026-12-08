/**
 * Key lookups never come from the browser's HTTP cache.
 *
 * The API answers GET core/v4/keys (and core/v4/keys/all) with
 * "Cache-Control: max-age=3600, must-revalidate, private" (measured
 * 2026-12-05), so a plain fetch may be served an answer up to an hour old: a
 * recipient who has just reset their keys or created a Proton address would
 * still look like the old answer. Proton's own client sets the fetch cache
 * mode 'no-cache' for this lookup (WebClients packages/key-transparency/lib/
 * keys/getAndVerifyApiKeys.ts); _rawRequest takes the same mode as `cache`,
 * and both key lookups pass it. Other routes keep the default mode.
 *
 * House style: the functions under test are lifted out of accounts.js by
 * name and run with their dependencies injected (as in
 * self-send-packages.test.js); the send path's own lookup is covered there.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ACCOUNTS = readFileSync(join(__dirname, '..', 'background', 'accounts.js'), 'utf-8');

function lift(name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(ACCOUNTS);
  if (!m) throw new Error('function not found in accounts.js: ' + name);
  // The body starts after the parameter list, which may hold a destructuring
  // default ({ params, data, cache } = {}) whose braces are not the body's.
  let paren = 0;
  let close = -1;
  for (let i = m.index + m[0].length - 1; i < ACCOUNTS.length; i++) {
    if (ACCOUNTS[i] === '(') paren++;
    else if (ACCOUNTS[i] === ')') { paren--; if (paren === 0) { close = i; break; } }
  }
  let depth = 0;
  for (let i = ACCOUNTS.indexOf('{', close); i < ACCOUNTS.length; i++) {
    if (ACCOUNTS[i] === '{') depth++;
    else if (ACCOUNTS[i] === '}') { depth--; if (depth === 0) return ACCOUNTS.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

/** The named functions with `env` as their constants and `state` as module-level lets. */
function sandbox(names, env, state = {}) {
  const vars = Object.keys(state);
  const src = [
    'const { ' + Object.keys(env).join(', ') + ' } = __env;',
    vars.length ? 'let ' + vars.map((v) => v + ' = __state.' + v).join(', ') + ';' : '',
    ...names.map(lift),
    'return { ' + names.join(', ') + ' };',
  ].join('\n');
  return new Function('__env', '__state', src)(env, state);
}

function rawRequest() {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ Code: 1000, Keys: [] }), headers: { get: () => null } };
  };
  const { _rawRequest } = sandbox(['_rawRequest'], {
    BASE_URL: 'https://api.example',
    ProtonConfig: { buildHeaders: () => ({ 'x-pm-uid': 'u' }) },
    _recordApiCall: () => {},
    ProtonAuth: { parseDateHeader: () => null },
    fetch,
  });
  return { _rawRequest, calls };
}

describe('_rawRequest and the fetch cache mode', () => {
  it('hands a given cache mode to fetch', async () => {
    const { _rawRequest, calls } = rawRequest();
    await _rawRequest('u', 't', 'GET', 'core/v4/keys', { params: { Email: 'friend@example.net' }, cache: 'no-cache' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.example/core/v4/keys?Email=friend%40example.net');
    expect(calls[0].init.cache).toBe('no-cache');
    expect(calls[0].init.credentials).toBe('omit');
  });

  it('leaves the cache mode out when none is given, so other routes keep the default', async () => {
    const { _rawRequest, calls } = rawRequest();
    await _rawRequest('u', 't', 'GET', 'mail/v4/messages', { params: { Page: 0 } });
    expect('cache' in calls[0].init).toBe(false);
  });
});

describe('the sender-key lookup for attachment signatures', () => {
  it('asks core/v4/keys with the cache mode no-cache', async () => {
    const seen = [];
    const { _getSenderPublicKeys } = sandbox(['_getSenderPublicKeys'], {
      request: async (accountId, method, path, opts) => { seen.push({ method, path, opts }); return { Code: 1000, Keys: [] }; },
      openpgp: { readKey: async () => { throw new Error('no key expected'); } },
      debugLog: () => {},
      SENDER_KEY_CACHE_MAX: 500,
      SENDER_KEY_CACHE_MS: 5 * 60 * 1000,
    }, { _senderKeyCache: new Map() });
    expect(await _getSenderPublicKeys('acc1', 'Friend@example.net')).toEqual([]);
    expect(seen).toEqual([{ method: 'GET', path: 'core/v4/keys', opts: { params: { Email: 'Friend@example.net' }, cache: 'no-cache' } }]);
  });
});
