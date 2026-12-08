/**
 * Proton sessions nobody will use again are ended, and the sign-in races
 * that left them (or worse) are closed.
 *
 * - Removing an account ends its session also when the access token ran out
 *   (it lives about 30 minutes): a 401 is answered with one refresh and a
 *   second DELETE. Before, the DELETE failed after half an hour without a
 *   request and the session stayed on Proton's side until it expired.
 * - A sign-in that replaces an account's session ends the old one, and a
 *   refresh of the old session that was still running when the new sign-in
 *   landed no longer writes the old tokens over the new session.
 * - A sign-in cancelled at its 2FA, security-key or mailbox-password step ends
 *   its session; a Cancel while a code is checked wins (the check used to
 *   throw a TypeError and leave a signed-in session); keys this version
 *   cannot read end the session too; a half-finished sign-in another one
 *   replaces is ended.
 * - Two popups: a check that returns after another popup started a sign-in
 *   finishes its own sign-in, with its own username, and leaves the other
 *   one's waiting step alone (the session used to land in the other account).
 * - Removing an account clears its notifications and their click data, and a
 *   poll that finishes afterwards announces nothing for it.
 *
 * House style: the real functions are lifted out of auth.js, accounts.js and
 * notifier.js and run with their dependencies stubbed. Made-up values only.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf-8');
const AUTH = read('background', 'auth.js');
const ACCOUNTS = read('background', 'accounts.js');
const NOTIFIER = read('background', 'notifier.js');

/** `(async )?function name(...) { ... }` out of src, past a parameter list with defaults. */
function lift(src, name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(src);
  if (!m) throw new Error('function not found: ' + name);
  let paren = 0;
  let close = -1;
  for (let i = m.index + m[0].length - 1; i < src.length; i++) {
    if (src[i] === '(') paren++;
    else if (src[i] === ')') { paren--; if (paren === 0) { close = i; break; } }
  }
  let depth = 0;
  for (let i = src.indexOf('{', close); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } });

afterEach(() => { vi.useRealTimers(); });

// ------------------------------------------------------------------ auth.js

function loadAuth(fetchImpl) {
  const calls = [];
  const diag = [];
  const fetchStub = async (url, opts) => {
    const call = { url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    return fetchImpl(call, calls.length);
  };
  const ProtonConfig = { BASE_URL: 'https://api.example', buildHeaders: (uid, token) => ({ uid: uid || null, token: token || null }) };
  const ProtonDiag = { record: (kind, fields) => diag.push([kind, fields]) };
  const ProtonPqc = { selectUsableKey: (keys) => ({ key: keys[0], allUnsupported: false }) };
  const Auth = new Function('ProtonConfig', 'fetch', 'debugLog', 'ProtonDiag', 'ProtonPqc', 'dcodeIO',
    AUTH + '\nreturn ProtonAuth;')(ProtonConfig, fetchStub, () => {}, ProtonDiag, ProtonPqc, undefined);
  return { Auth, calls, diag };
}
const SESSION = { uid: 'uid-1', accessToken: 'at-1', refreshToken: 'rt-1' };

describe('ending a session nobody will use again (auth.js endSession)', () => {
  it('sends DELETE auth/v4 with the session\'s own UID and access token', async () => {
    const { Auth, calls, diag } = loadAuth(() => reply(200, { Code: 1000 }));
    expect(await Auth.endSession(SESSION, 'removed')).toEqual({ ok: true });
    expect(calls.map((c) => [c.method, c.url, c.headers])).toEqual([
      ['DELETE', 'https://api.example/auth/v4', { uid: 'uid-1', token: 'at-1' }]]);
    expect(diag).toEqual([['session.end', { reason: 'removed', ok: true }]]);
  });

  it('on a 401 refreshes once with the refresh token and sends the DELETE again with the new token', async () => {
    const { Auth, calls } = loadAuth((call, n) => {
      if (n === 1) return reply(401, { Code: 401 });
      if (call.url.endsWith('/auth/v4/refresh')) return reply(200, { AccessToken: 'at-2', RefreshToken: 'rt-2', UID: 'uid-1' });
      return reply(200, { Code: 1000 });
    });
    expect(await Auth.endSession(SESSION, 'removed')).toEqual({ ok: true, refreshed: true });
    expect(calls.map((c) => [c.method, c.url.replace('https://api.example/', ''), c.headers.token])).toEqual([
      ['DELETE', 'auth/v4', 'at-1'], ['POST', 'auth/v4/refresh', null], ['DELETE', 'auth/v4', 'at-2']]);
    expect(calls[1].body.RefreshToken).toBe('rt-1');
  });

  it('gives up on any other refusal without a refresh, and never throws', async () => {
    const refused = loadAuth(() => reply(422, { Code: 2001 }));
    expect(await refused.Auth.endSession(SESSION, 'cancelled')).toEqual({ ok: false, status: 422, code: 2001 });
    expect(refused.calls).toHaveLength(1);
    const offline = loadAuth(() => { throw new TypeError('Failed to fetch'); });
    expect((await offline.Auth.endSession(SESSION, 'cancelled')).ok).toBe(false);
  });

  it('asks nothing for a session without a UID or token', async () => {
    const { Auth, calls } = loadAuth(() => reply(200, {}));
    expect(await Auth.endSession({ uid: 'uid-1' }, 'refused')).toEqual({ ok: false });
    expect(await Auth.endSession(null, 'refused')).toEqual({ ok: false });
    expect(calls).toEqual([]);
  });

  it('gives up after 10 seconds, so removing an account never hangs', async () => {
    vi.useFakeTimers();
    const { Auth } = loadAuth(() => new Promise(() => {}));
    const out = Auth.endSession(SESSION, 'removed');
    await vi.advanceTimersByTimeAsync(9999);
    let settled = false;
    out.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await out).toEqual({ ok: false, timedOut: true });
  });

  it('logs the reason and the outcome only, never a token', async () => {
    const { Auth, diag } = loadAuth(() => reply(401, {}));
    await Auth.endSession(SESSION, 'superseded');
    expect(JSON.stringify(diag)).not.toMatch(/at-1|rt-1/);
    const end = diag.filter(([kind]) => kind === 'session.end');
    expect(end).toHaveLength(1);
    expect(Object.keys(end[0][1]).sort()).toEqual(['code', 'ok', 'reason', 'status']);
  });

  it('a password sign-in whose completion fails ends the session Proton just made', () => {
    const login = lift(AUTH, 'login');
    expect(login).toMatch(/return _completeLogin\(auth, password\)\.catch\(\(err\) => \{\s*endSession\(\{ uid: auth\.UID, accessToken: auth\.AccessToken, refreshToken: auth\.RefreshToken \}, 'refused'\);\s*throw err;/);
  });

  it('a 2FA step keeps the half-session\'s tokens current, so a later refusal ends it with them', async () => {
    const partial = { uid: 'uid-1', accessToken: 'at-1', refreshToken: 'rt-1', passwordMode: 1, _password: 'pw' };
    const { Auth } = loadAuth((call) => {
      if (call.url.endsWith('/auth/v4/2fa')) return reply(200, { Code: 1000 });
      if (call.url.endsWith('/auth/v4/refresh')) return reply(200, { AccessToken: 'at-2', RefreshToken: 'rt-2', UID: 'uid-1' });
      if (call.url.endsWith('/core/v4/keys/salts')) return reply(200, { KeySalts: [] });
      return reply(200, { User: { ID: 'u', Keys: [] } });
    });
    await expect(Auth.submit2FA(partial, '123456')).rejects.toMatchObject({ code: 'NO_USER_KEYS' });
    expect(partial).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });
});

// ------------------------------------------------------------------ accounts.js: the waiting sign-in steps

const PENDING_FNS = ['_abandonPending', '_holdsPending', '_stopIfCancelled', '_checkPendingStep', '_finishPending',
  'cancelPendingAuth', '_holdVerification', 'submitHumanVerification', 'dropPendingVerification', 'login', 'submit2FA',
  'submitFIDO2', 'submitMailboxPassword', '_checkMailboxPassword', '_validateMailboxKey', '_syncHeldSessions'];

function signIn(auth = {}, { decryptKey = async () => ({}), complete = null } = {}) {
  const ended = [];
  const completed = [];
  const ProtonAuth = {
    login: async () => ({}),
    submit2FA: async () => ({}),
    submitFIDO2: async () => ({}),
    submitMailboxPassword: async (pending) => ({ uid: pending.uid, accessToken: pending.accessToken, refreshToken: pending.refreshToken, keyPassword: 'kp' }),
    endSession: (session, reason) => { ended.push([session && session.uid, session && session.accessToken, reason]); return Promise.resolve({ ok: true }); },
    sessionLimitError: () => new Error('SESSION_LIMIT_REACHED'),
    ...auth,
  };
  const env = {
    ProtonAuth, debugLog: () => {}, console: { warn() {}, log() {}, error() {} },
    _completeLoginWithResult: complete || (async (result, opts) => { completed.push([result.uid, opts.matchUser]); return 'acct-' + result.uid; }),
    _rawRequest: async () => ({ User: { Keys: [{ PrivateKey: 'k' }] } }),
    ProtonPqc: { selectUsableKey: (keys) => ({ key: keys[0], allUnsupported: false }) },
    openpgp: { readPrivateKey: async () => ({}), decryptKey },
    ERROR_CODE_SESSION_LIMIT: 10406,
    _errForLog: () => '',
  };
  const api = new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + 'let _pending2FA = null, _pendingMailboxPwd = null, _pendingVerification = null;\n'
    + 'const _finishingSignIns = new Set();\n'
    + "const HELD_SESSIONS_KEY = 'heldHalfSessions'; const WRONG_MAILBOX_PASSWORD = 'Mailbox password is incorrect';\n"
    + PENDING_FNS.map((n) => lift(ACCOUNTS, n)).join('\n')
    + '\nreturn { ' + PENDING_FNS.join(', ')
    + ', state: () => ({ _pending2FA, _pendingMailboxPwd, _pendingVerification, finishing: _finishingSignIns.size }) };')(env);
  return { api, ended, completed, ProtonAuth };
}
const half = (uid, more = {}) => ({ needs2FA: true, twoFactorType: 'totp', uid, accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, _username: uid + '@example.com', ...more });
const full = (uid) => ({ uid, accessToken: 'at2-' + uid, refreshToken: 'rt2-' + uid, keyPassword: 'kp' });

describe('a sign-in waiting at its 2FA, security-key or mailbox-password step', () => {
  it('the module exports the cancel that ends the sessions, not a stand-in that only empties the slots', () => {
    // The background's Cancel, session-limit and security-key paths all call ProtonAccounts.cancelPendingAuth.
    expect(ACCOUNTS).toMatch(/^ {4}cancelPendingAuth,$/m);
    expect(ACCOUNTS).not.toMatch(/cancelPendingAuth: \(\) =>/);
  });

  it('cancelled while waiting: its session is ended at once', async () => {
    const s = signIn({ login: async () => half('u1') });
    await s.api.login('u1@example.com', 'pw');
    s.api.cancelPendingAuth();
    expect(s.ended).toEqual([['u1', 'at-u1', 'cancelled']]);
    expect(s.api.state()._pending2FA).toBe(null);
  });

  it('cancelled while its code is checked: Cancel wins, no account is added, and the session the check made is ended', async () => {
    const check = deferred();
    const s = signIn({ login: async () => half('u1'), submit2FA: () => check.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submit2FA('123456');
    await flush();
    s.api.cancelPendingAuth();
    expect(s.ended).toEqual([]); // the check still holds the session, with tokens that may change
    check.resolve(full('u1'));
    await expect(submitted).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.completed).toEqual([]);
    expect(s.ended).toEqual([['u1', 'at2-u1', 'cancelled']]);
  });

  it('cancelled while a wrong code is checked: ended too, with the half-session\'s tokens', async () => {
    const check = deferred();
    const s = signIn({ login: async () => half('u1'), submit2FA: () => check.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submit2FA('000000');
    await flush();
    s.api.cancelPendingAuth();
    check.reject(Object.assign(new Error('Incorrect code'), { code: 8002, status: 422 }));
    await expect(submitted).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.ended).toEqual([['u1', 'at-u1', 'cancelled']]);
  });

  it('a wrong code keeps the step for another try, and ends nothing', async () => {
    const s = signIn({ login: async () => half('u1'), submit2FA: async () => { throw Object.assign(new Error('Incorrect code'), { code: 8002 }); } });
    await s.api.login('u1@example.com', 'pw');
    await expect(s.api.submit2FA('000000')).rejects.toThrow('Incorrect code');
    expect(s.api.state()._pending2FA).toMatchObject({ uid: 'u1' });
    expect(s.ended).toEqual([]);
  });

  it.each([['keys this version cannot read', 'PQC_UNSUPPORTED'], ['no keys at all', 'NO_USER_KEYS']])(
    'refused for %s after the code was accepted: the session is ended and the step goes', async (_, code) => {
      const s = signIn({ login: async () => half('u1'), submit2FA: async () => { throw Object.assign(new Error('refused'), { code }); } });
      await s.api.login('u1@example.com', 'pw');
      await expect(s.api.submit2FA('123456')).rejects.toMatchObject({ code });
      expect(s.ended).toEqual([['u1', 'at-u1', 'refused']]);
      expect(s.api.state()._pending2FA).toBe(null);
    });

  it('two popups: a check that fails after another sign-in took its slot ends its own session, which nothing can reach any more', async () => {
    const check = deferred();
    let n = 0;
    const s = signIn({ login: async () => half(++n === 1 ? 'u1' : 'u2'), submit2FA: () => check.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submit2FA('000000');
    await flush();
    await s.api.login('u2@example.com', 'pw2'); // the second popup
    check.reject(Object.assign(new Error('Incorrect code'), { code: 8002 }));
    await expect(submitted).rejects.toThrow('Incorrect code');
    expect(s.ended).toEqual([['u1', 'at-u1', 'superseded']]);
    expect(s.api.state()._pending2FA).toMatchObject({ uid: 'u2' });
  });

  it('two quick submits of one code: the second failing does not end the session the first one\'s account holds', async () => {
    const first = deferred();
    const second = deferred();
    let n = 0;
    const s = signIn({ login: async () => half('u1'), submit2FA: () => (++n === 1 ? first.promise : second.promise) });
    await s.api.login('u1@example.com', 'pw');
    const a = s.api.submit2FA('123456');
    const b = s.api.submit2FA('123456');
    await flush();
    first.resolve(full('u1'));
    expect(await a).toBe('acct-u1');
    second.reject(Object.assign(new Error('Code already used'), { code: 8002 }));
    await expect(b).rejects.toThrow('Code already used');
    expect(s.ended).toEqual([]);
  });

  it('a Cancel while the account is being saved still reaches the sign-in', async () => {
    const gate = deferred();
    const seen = [];
    const s = signIn({ login: async () => half('u1'), submit2FA: async () => full('u1') }, {
      complete: async (result, opts) => { await gate.promise; seen.push(!!(opts.pending && opts.pending.cancelled)); return 'acct-' + result.uid; },
    });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submit2FA('123456');
    await flush();
    s.api.cancelPendingAuth();
    gate.resolve();
    await submitted;
    expect(seen).toEqual([true]);
    expect(s.api.state().finishing).toBe(0);
  });

  it('two popups: a check that returns after another sign-in started finishes its own, and leaves the other waiting', async () => {
    const check = deferred();
    let n = 0;
    const s = signIn({ login: async () => half(++n === 1 ? 'u1' : 'u2'), submit2FA: () => check.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submit2FA('123456');
    await flush();
    await s.api.login('u2@example.com', 'pw2'); // the second popup
    check.resolve(full('u1'));
    expect(await submitted).toBe('acct-u1');
    expect(s.completed).toEqual([['u1', 'u1@example.com']]);
    expect(s.api.state()._pending2FA).toMatchObject({ uid: 'u2' });
    // The first one was being checked when it lost the slot: not ended for that.
    expect(s.ended).toEqual([]);
  });

  it('a waiting step another sign-in replaces is ended', async () => {
    let n = 0;
    const s = signIn({ login: async () => half(++n === 1 ? 'u1' : 'u2') });
    await s.api.login('u1@example.com', 'pw');
    await s.api.login('u2@example.com', 'pw');
    expect(s.ended).toEqual([['u1', 'at-u1', 'superseded']]);
    expect(s.api.state()._pending2FA).toMatchObject({ uid: 'u2' });
  });

  it('a security key works the same way: Cancel during the check wins', async () => {
    const check = deferred();
    const s = signIn({ login: async () => half('u1', { twoFactorType: 'fido2' }), submitFIDO2: () => check.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submitFIDO2({ id: 'cred' });
    await flush();
    s.api.cancelPendingAuth();
    check.resolve(full('u1'));
    await expect(submitted).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.ended).toEqual([['u1', 'at2-u1', 'cancelled']]);
  });

  const twoPw = (uid) => ({ needsMailboxPassword: true, uid, accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, _username: uid + '@example.com' });

  it('a mailbox password: Cancel during the check wins', async () => {
    const gate = deferred();
    const s = signIn({ login: async () => twoPw('u1'), submitMailboxPassword: () => gate.promise });
    await s.api.login('u1@example.com', 'pw');
    const submitted = s.api.submitMailboxPassword('mbx');
    await flush();
    s.api.cancelPendingAuth();
    gate.resolve(full('u1'));
    await expect(submitted).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.completed).toEqual([]);
    expect(s.ended).toEqual([['u1', 'at2-u1', 'cancelled']]);
  });

  it('a wrong mailbox password keeps the step for another try, and ends nothing', async () => {
    const s = signIn({ login: async () => twoPw('u2') }, { decryptKey: async () => { throw new Error('Incorrect key passphrase'); } });
    await s.api.login('u2@example.com', 'pw');
    await expect(s.api.submitMailboxPassword('wrong')).rejects.toThrow('Mailbox password is incorrect');
    expect(s.api.state()._pendingMailboxPwd).toMatchObject({ uid: 'u2' });
    expect(s.ended).toEqual([]);
  });

  it('a mailbox password for keys this version cannot read ends the session and the step', async () => {
    const s = signIn({ login: async () => twoPw('u4'),
      submitMailboxPassword: async () => { throw Object.assign(new Error('pq'), { code: 'PQC_UNSUPPORTED' }); } });
    await s.api.login('u4@example.com', 'pw');
    await expect(s.api.submitMailboxPassword('mbx')).rejects.toMatchObject({ code: 'PQC_UNSUPPORTED' });
    expect(s.ended).toEqual([['u4', 'at-u4', 'refused']]);
    expect(s.api.state()._pendingMailboxPwd).toBe(null);
  });
});

// ------------------------------------------------------------------ accounts.js: replaced sessions and the refresh race

function adopter(accounts, { rawRequest = null } = {}) {
  const log = [];
  const env = {
    ProtonAuth: { endSession: (s, reason) => { log.push(['end', s.uid, s.accessToken, s.refreshToken, reason]); return Promise.resolve({ ok: true }); } },
    ProtonAccountLimit: { findByLogin: (list, user) => list.find((a) => a.username === user) || null, matchesLogin: () => false, blocksNewAccount: () => false },
    _save: async () => { log.push(['save']); },
    unlockKeys: async () => { log.push(['unlock']); },
    _rawRequest: rawRequest || (async () => ({ Addresses: [], User: { ID: 'u' } })),
    debugLog: () => {}, console: { warn() {} }, _errForLog: () => '',
    _generateId: () => 'new-id', _pickDistinctAccountColor: () => '#000000',
  };
  const fn = new Function('__env', '__accounts', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\nlet _accounts = __accounts;\n'
    + lift(ACCOUNTS, '_stopIfCancelled') + '\n'
    + lift(ACCOUNTS, '_completeLoginWithResult') + '\nreturn _completeLoginWithResult;')(env, accounts);
  return { fn, log };
}

describe('a sign-in that replaces an account\'s session', () => {
  it('a Cancel that comes during the lookups before the account is saved wins: nothing is added, the new session ends', async () => {
    const accounts = [];
    const lookup = deferred();
    const { fn, log } = adopter(accounts, { rawRequest: () => lookup.promise });
    const pending = { uid: 'new' };
    const result = { uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt', keyPassword: 'kp' };
    const run = fn(result, { matchUser: 'robin', initialEmail: 'robin@example.com', initialUserId: 'u', usernameFor: () => 'robin', pending });
    await flush();
    pending.cancelled = true; // cancelPendingAuth marks the finishing sign-in
    lookup.resolve({ Addresses: [] });
    await expect(run).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(accounts).toEqual([]);
    expect(log).toEqual([['end', 'new', 'new-at', 'new-rt', 'cancelled']]);
  });

  it('ends the old session once the new one is saved', async () => {
    const account = { id: 'a1', username: 'robin@example.com', uid: 'old', accessToken: 'old-at', refreshToken: 'old-rt' };
    const { fn, log } = adopter([account]);
    await fn({ uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt', keyPassword: 'kp' }, { matchUser: 'robin@example.com', usernameFor: () => '' });
    expect(account).toMatchObject({ uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt' });
    expect(log).toEqual([['save'], ['end', 'old', 'old-at', 'old-rt', 'superseded'], ['unlock']]);
  });

  it('ends nothing when the session is the same one', async () => {
    const account = { id: 'a1', username: 'robin@example.com', uid: 'same', accessToken: 'at', refreshToken: 'rt' };
    const { fn, log } = adopter([account]);
    await fn({ uid: 'same', accessToken: 'at2', refreshToken: 'rt2', keyPassword: 'kp' }, { matchUser: 'robin@example.com', usernameFor: () => '' });
    expect(log.filter((l) => l[0] === 'end')).toEqual([]);
  });
});

function refresher(refreshSession) {
  const log = [];
  const env = {
    ProtonAuth: { refreshSession, endSession: (s, reason) => { log.push(['end', s.uid, s.accessToken, s.refreshToken, reason]); return Promise.resolve({ ok: true }); } },
    _reloadTokensFromStorage: async () => {},
    ProtonDiag: { record() {}, fp: () => 'fp' },
    _save: async () => { log.push(['save']); },
    debugLog: () => {},
    _REACTIVE_REFRESH_COALESCE_MS: 10000,
  };
  const fn = new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\nlet _coldStartRefresh = false;\n'
    + lift(ACCOUNTS, '_doRefreshTokens') + '\nreturn _doRefreshTokens;')(env);
  return { fn, log };
}

describe('a refresh of a session a new sign-in replaced while it ran', () => {
  it('leaves the new session\'s tokens alone and ends the old session with what the refresh returned', async () => {
    const account = { id: 'a1', email: 'robin@example.com', uid: 'old', accessToken: 'old-at', refreshToken: 'old-rt' };
    const { fn, log } = refresher(async () => {
      // The re-login lands while the refresh is on the wire.
      Object.assign(account, { uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt' });
      return { accessToken: 'old-at2', refreshToken: 'old-rt2' };
    });
    await fn(account, 'proactive');
    expect(account).toMatchObject({ uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt' });
    expect(log).toEqual([['end', 'old', 'old-at2', 'old-rt2', 'superseded']]);
  });

  it('a refresh that fails because the new sign-in ended the old session flags nothing: the new session stays', async () => {
    const account = { id: 'a1', email: 'robin@example.com', uid: 'old', accessToken: 'old-at', refreshToken: 'old-rt' };
    const { fn, log } = refresher(async () => {
      Object.assign(account, { uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt' });
      throw Object.assign(new Error('Invalid refresh token'), { status: 422, code: 10013, permanent: true });
    });
    await expect(fn(account, 'reactive')).resolves.toBeUndefined();
    expect(account).toMatchObject({ uid: 'new', accessToken: 'new-at', refreshToken: 'new-rt' });
    expect(log).toEqual([]);
  });

  it('a refresh of the same session that fails still fails', async () => {
    const account = { id: 'a1', email: 'robin@example.com', uid: 'one', accessToken: 'at', refreshToken: 'rt' };
    const { fn } = refresher(async () => { throw Object.assign(new Error('Invalid refresh token'), { status: 422, code: 10013 }); });
    await expect(fn(account, 'reactive')).rejects.toThrow('Invalid refresh token');
  });

  it('an ordinary refresh still lands on the account', async () => {
    const account = { id: 'a1', email: 'robin@example.com', uid: 'one', accessToken: 'at', refreshToken: 'rt' };
    const { fn, log } = refresher(async () => ({ accessToken: 'at2', refreshToken: 'rt2' }));
    await fn(account, 'proactive');
    expect(account).toMatchObject({ uid: 'one', accessToken: 'at2', refreshToken: 'rt2' });
    expect(log).toEqual([['save']]);
  });
});

// ------------------------------------------------------------------ accounts.js: removing an account

function remover(accounts, { forgetFails = false } = {}) {
  const log = [];
  let list = accounts;
  const env = {
    getAccount: (id) => list.find((a) => a.id === id),
    ProtonAuth: { endSession: async (s, reason) => { log.push(['end', s.uid, s.accessToken, s.refreshToken, reason, list.length]); return { ok: true }; } },
    invalidateBootstrap: () => {},
    ProtonAIAssistant: { clearCapability() {} },
    ProtonNotifier: { forgetAccount: async (id, email) => { log.push(['forget', id, email]); if (forgetFails) throw new Error('gone'); } },
    _save: async () => { log.push(['save']); },
    _wipeEncryptedCache: async () => {}, _persistEncryptedCache: async () => {},
    browser: { storage: { session: { remove: async () => {} } } }, SNAPSHOT_KEY: 'snap', debugLog: () => {},
  };
  const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\nlet _accounts = __get();\n'
    + lift(ACCOUNTS, 'removeAccount') + '\nreturn { removeAccount, list: () => _accounts };';
  const api = new Function('__env', '__get', src)(env, () => list);
  return { api, log };
}

describe('removing an account', () => {
  it('ends its Proton session first, with the refresh token for an access token that ran out, then forgets its notifications', async () => {
    const r = remover([{ id: 'a1', email: 'robin@example.com', uid: 'u1', accessToken: 'at', refreshToken: 'rt' }, { id: 'a2', uid: 'u2' }]);
    await r.api.removeAccount('a1');
    expect(r.log[0]).toEqual(['end', 'u1', 'at', 'rt', 'removed', 2]); // while the account was still listed
    expect(r.log).toContainEqual(['forget', 'a1', 'robin@example.com']);
    expect(r.api.list().map((a) => a.id)).toEqual(['a2']);
  });

  it('a failure to clear the notifications never fails the removal', async () => {
    const r = remover([{ id: 'a1', email: 'robin@example.com', uid: 'u1', accessToken: 'at', refreshToken: 'rt' }], { forgetFails: true });
    await expect(r.api.removeAccount('a1')).resolves.toBeUndefined();
    expect(r.api.list()).toEqual([]);
  });
});

// ------------------------------------------------------------------ notifier.js

function notifierWith({ accounts = ['acc-a', 'acc-b'], stored = [] } = {}) {
  const shown = new Map();
  const cleared = [];
  const session = { protonNotifData: stored };
  const browser = {
    storage: { session: {
      get: async (k) => ({ [k]: session[k] }),
      set: async (o) => { Object.assign(session, JSON.parse(JSON.stringify(o))); },
    } },
    notifications: {
      create: async (id, o) => { shown.set(id, o); },
      clear: async (id) => { cleared.push(id); shown.delete(id); },
      onClicked: { addListener() {} },
    },
  };
  const live = new Set(accounts);
  const ProtonAccounts = { getAccount: (id) => (live.has(id) ? { id } : null), getAccounts: () => [...live].map((id) => ({ id })), getMailUrl: () => '' };
  const notifier = new Function('browser', 'ProtonDND', 'ProtonAccounts', 'ProtonPremium', 'ProtonAudioBridge', 'ProtonI18n', 'getSettings', 'debugLog', 'ProtonPoller',
    NOTIFIER + '\nreturn ProtonNotifier;')(browser, { isActive: () => false }, ProtonAccounts, { isPremium: () => false },
    { playSound: async () => {} }, { t: (k) => k }, async () => ({}), () => {}, { poll() {} });
  return { notifier, shown, cleared, session, live };
}
const mail = (id, conv) => ({ ID: id, ConversationID: conv || id, Subject: 'S ' + id, Sender: { Name: 'N', Address: 'n@example.org' } });

describe('the notifications of a removed account', () => {
  it('go, with their click data, and the other account\'s stay', async () => {
    const n = notifierWith();
    await n.notifier.notifyNewMessages([mail('m1')], 'first@example.com', 'acc-a');
    await n.notifier.notifyNewMessages([mail('m2'), mail('m3')], 'first@example.com', 'acc-a');
    await n.notifier.notifyNewMessages([mail('m4')], 'second@example.com', 'acc-b');
    await n.notifier.notifyAuthError('first@example.com', 'reauth', 'acc-a');
    n.live.delete('acc-a');
    await n.notifier.forgetAccount('acc-a', 'first@example.com');
    expect([...n.shown.keys()]).toEqual(['proton-conv-m4']);
    expect(n.session.protonNotifData.map(([id]) => id)).toEqual(['proton-conv-m4']);
    expect(n.cleared).toContain('proton-autherror-first@example.com');
  });

  it('include what an earlier background stored for it', async () => {
    const n = notifierWith({ stored: [['proton-conv-old', { messageId: 'old', accountId: 'acc-a' }],
      ['proton-conv-keep', { messageId: 'keep', accountId: 'acc-b' }]] });
    await n.notifier.forgetAccount('acc-a', 'first@example.com');
    expect(n.cleared).toContain('proton-conv-old');
    expect(n.session.protonNotifData.map(([id]) => id)).toEqual(['proton-conv-keep']);
  });

  it('a new sign-in of the same address can warn again when its session is lost', async () => {
    const n = notifierWith();
    await n.notifier.notifyAuthError('first@example.com', 'reauth', 'acc-a');
    await n.notifier.forgetAccount('acc-a', 'first@example.com');
    await n.notifier.notifyAuthError('first@example.com', 'reauth', 'acc-a');
    expect(n.shown.has('proton-autherror-first@example.com')).toBe(true);
  });

  it('a poll that finishes after the removal announces nothing for it', async () => {
    const n = notifierWith({ accounts: ['acc-b'] });
    await n.notifier.notifyNewMessages([mail('m9')], 'first@example.com', 'acc-a');
    await n.notifier.notifyAuthError('first@example.com', 'reauth', 'acc-a');
    expect(n.shown.size).toBe(0);
  });
});
