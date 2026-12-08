// @vitest-environment jsdom
/**
 * Proton asking to verify the new session's user lookup.
 *
 * After a sign-in it finds risky, Proton can create the session and then answer
 * its user lookup (GET core/v4/users) with Code 9001 and the methods
 * ownership-email and ownership-sms: prove the account is yours with a code sent
 * to the recovery address or phone. Seen in a real sign-in: right after an
 * account's 2FA and second password were removed, the sign-in got its CAPTCHA,
 * then this, and 2.1.2 left the CAPTCHA page on "signing in" for good.
 *
 * Proton's own clients answer any 9001 the same way (WebClients
 * withApiHandlers.ts): show the verification page for that request's challenge,
 * then send THE SAME request again with x-pm-human-verification-token and -type.
 * Here: Proton's page in the CAPTCHA tab again, then the user lookup again on
 * the same half-finished session, then the account. Made-up tokens throughout.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf-8');
const AUTH = read('background', 'auth.js');
const ACCOUNTS = read('background', 'accounts.js');
const BACKGROUND = read('background', 'background.js');
const INJECT = read('captcha', 'captcha-inject.js');
const POPUP = read('popup', 'popup.js');
const FIDO2 = read('fido2', 'fido2-inject.js');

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

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } });
const HV_9001 = (token) => reply(422, {
  Code: 9001, Error: 'Human verification required',
  Details: { HumanVerificationToken: token, HumanVerificationMethods: ['ownership-email', 'ownership-sms'] },
});
const USER = { User: { ID: 'user-1', Keys: [{ ID: 'k1', PrivateKey: 'armored' }] } };

afterEach(() => { vi.useRealTimers(); });

// ------------------------------------------------------------------ auth.js

function loadAuth(fetchImpl) {
  const calls = [];
  const stored = {};
  const fetchStub = async (url, opts) => {
    const call = { url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    return fetchImpl(call, calls.length);
  };
  const ProtonConfig = { BASE_URL: 'https://api.example', buildHeaders: (uid, token) => ({ uid: uid || null, token: token || null }) };
  const ProtonPqc = { selectUsableKey: (keys) => ({ key: keys[0], allUnsupported: false }) };
  const browser = { storage: { local: { set: async (o) => { Object.assign(stored, o); } } } };
  const Auth = new Function('ProtonConfig', 'fetch', 'debugLog', 'ProtonDiag', 'ProtonPqc', 'dcodeIO', 'browser',
    AUTH + '\nreturn ProtonAuth;')(ProtonConfig, fetchStub, () => {}, { record() {} }, ProtonPqc, undefined, browser);
  return { Auth, calls };
}
const MBX = { uid: 'uid-1', accessToken: 'at-1', refreshToken: 'rt-1', passwordMode: 2 };

describe('the user lookup of a new session that Proton wants verified (auth.js)', () => {
  it('is a step, not a failure: the result carries the challenge and what resuming needs, and the session stays', async () => {
    const { Auth, calls } = loadAuth((call) => {
      if (call.url.endsWith('/core/v4/keys/salts')) return reply(200, { KeySalts: [] });
      return HV_9001('hv-2');
    });
    const out = await Auth.submitMailboxPassword(MBX, 'mailbox secret');
    expect(out).toMatchObject({
      needsHumanVerification: true, humanVerificationToken: 'hv-2', verificationMethods: ['ownership-email', 'ownership-sms'],
      uid: 'uid-1', accessToken: 'at-1', refreshToken: 'rt-1', passwordMode: 2, _password: 'mailbox secret', _keySalts: [],
    });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('resumes with the same lookup on the same session, the token and its type, and the salts it already had', async () => {
    const { Auth, calls } = loadAuth(() => reply(200, USER));
    const pending = { ...MBX, _password: 'pw', _keySalts: [] };
    const out = await Auth.resumeLogin(pending, 'solved-token', 'ownership-email');
    expect(calls.map((c) => c.method + ' ' + c.url.replace('https://api.example/', ''))).toEqual(['GET core/v4/users']);
    expect(calls[0].headers).toMatchObject({
      uid: 'uid-1', token: 'at-1',
      'x-pm-human-verification-token': 'solved-token', 'x-pm-human-verification-token-type': 'ownership-email',
    });
    // The verified lookup's user travels on, for a two-password account's mailbox check (no second lookup).
    expect(out).toMatchObject({ success: true, uid: 'uid-1', userId: 'user-1', accessToken: 'at-1', refreshToken: 'rt-1', keyPassword: 'pw', _user: USER.User });
  });

  it('a new 9001 on the retry is a new step, with its own challenge', async () => {
    const { Auth } = loadAuth(() => HV_9001('hv-3'));
    const out = await Auth.resumeLogin({ ...MBX, _password: 'pw', _keySalts: [] }, 'solved', 'ownership-sms');
    expect(out).toMatchObject({ needsHumanVerification: true, humanVerificationToken: 'hv-3', uid: 'uid-1' });
  });

  it('refreshes once on a 401 (the code took a while), then sends the lookup again with the verification', async () => {
    const { Auth, calls } = loadAuth((call, n) => {
      if (call.url.endsWith('/auth/v4/refresh')) return reply(200, { AccessToken: 'at-2', RefreshToken: 'rt-2', UID: 'uid-1' });
      return n === 1 ? reply(401, { Code: 401 }) : reply(200, USER);
    });
    const pending = { ...MBX, _password: 'pw', _keySalts: [] };
    const out = await Auth.resumeLogin(pending, 'solved', 'ownership-email');
    const users = calls.filter((c) => c.url.endsWith('/core/v4/users'));
    expect(users).toHaveLength(2);
    expect(users[1].headers).toMatchObject({ token: 'at-2', 'x-pm-human-verification-token': 'solved' });
    expect(pending).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect(out).toMatchObject({ success: true, accessToken: 'at-2' });
  });

  it('refuses a type Proton\'s page never reports, and sends nothing', async () => {
    const { Auth, calls } = loadAuth(() => reply(200, USER));
    await expect(Auth.resumeLogin({ ...MBX, _password: 'pw', _keySalts: [] }, 'solved', 'payment')).rejects.toThrow('Unknown verification type');
    expect(calls).toEqual([]);
  });

  it('the sign-in request sends the type Proton\'s page reported; a bare token is a CAPTCHA', () => {
    const headers = new Function("const VERIFICATION_TOKEN_TYPES = new Set(['captcha', 'email', 'sms', 'ownership-email', 'ownership-sms']);\n"
      + lift(AUTH, '_verificationHeaders') + '\nreturn _verificationHeaders;')();
    expect(headers('tok')).toEqual({ 'x-pm-human-verification-token': 'tok', 'x-pm-human-verification-token-type': 'captcha' });
    expect(headers({ token: 'tok', type: 'ownership-sms' })['x-pm-human-verification-token-type']).toBe('ownership-sms');
    expect(headers({ token: 'tok', type: 'payment' })).toBe(null);
    expect(headers(undefined)).toBe(null);
    expect(AUTH).toMatch(/const authHeaders = _verificationHeaders\(hv\) \|\| \{\};/);
  });
});

// ------------------------------------------------------------------ accounts.js

const PENDING_FNS = ['_abandonPending', '_holdsPending', '_stopIfCancelled', '_checkPendingStep', '_finishPending',
  'cancelPendingAuth', '_holdVerification', 'heldVerificationChallenge', 'submitHumanVerification', 'dropPendingVerification',
  'login', 'submit2FA', 'submitFIDO2', 'submitMailboxPassword', '_checkMailboxPassword', '_validateMailboxKey',
  'endOrphanedHalfSessions', 'pendingMailboxPasswordWasWrong'];

// accounts.js as it is from the held-session key through _orphansEnded: _syncHeldSessions and the read of
// what an earlier background left (_heldAtStart), so the harness runs the real read as the module loads.
const HELD_PREAMBLE = (() => {
  const start = ACCOUNTS.indexOf("const HELD_SESSIONS_KEY = 'heldHalfSessions';");
  const mark = 'let _orphansEnded = false;';
  const end = ACCOUNTS.indexOf(mark, start);
  if (start < 0 || end < 0) throw new Error('held-session preamble not found');
  return ACCOUNTS.slice(start, end + mark.length);
})();

const held = (uid, more = {}) => ({
  needsHumanVerification: true, humanVerificationToken: 'hv-' + uid, verificationMethods: ['ownership-email', 'ownership-sms'],
  uid, accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, passwordMode: 1, _password: 'pw', _keySalts: [], ...more,
});
const done = (uid) => ({ success: true, uid, userId: 'user-' + uid, accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, keyPassword: 'kp' });

function signIn(auth = {}, { decryptKey = async () => ({}), accounts = [], session = {}, rawRequest,
  pqc = (keys) => ({ key: keys[0], allUnsupported: false }) } = {}) {
  const ended = [];
  const completed = [];
  const resumed = [];
  // browser.storage.session: memory only, kept across a background restart.
  const sessionStore = JSON.parse(JSON.stringify(session));
  const browser = { storage: { session: {
    get: async (k) => (k in sessionStore ? { [k]: JSON.parse(JSON.stringify(sessionStore[k])) } : {}),
    set: async (o) => { Object.assign(sessionStore, JSON.parse(JSON.stringify(o))); },
    remove: async (k) => { delete sessionStore[k]; },
  } } };
  const ProtonAuth = {
    login: async () => ({}),
    submit2FA: async () => ({}),
    submitFIDO2: async () => ({}),
    submitMailboxPassword: async () => ({}),
    resumeLogin: async (pending, token, type) => { resumed.push([pending.uid, token, type]); return done(pending.uid); },
    endSession: (session, reason) => { ended.push([session && session.uid, reason]); return Promise.resolve({ ok: true }); },
    sessionLimitError: () => new Error('SESSION_LIMIT_REACHED'),
    ...auth,
  };
  const env = {
    ProtonAuth, debugLog: () => {}, console: { warn() {}, log() {}, error() {} },
    _completeLoginWithResult: async (result, opts) => {
      completed.push({ uid: result.uid, matchUser: opts.matchUser, initialUserId: opts.initialUserId, label: opts.label, pending: !!opts.pending, validateMailbox: opts.validateMailbox });
      return 'acct-' + result.uid;
    },
    _rawRequest: rawRequest || (async () => ({ User: { Keys: [{ PrivateKey: 'k' }] } })),
    browser,
    _accounts: accounts,
    ProtonPqc: { selectUsableKey: pqc },
    openpgp: { readPrivateKey: async () => ({}), decryptKey },
    ERROR_CODE_SESSION_LIMIT: 10406,
    _errForLog: () => '',
  };
  const api = new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + 'let _pending2FA = null, _pendingMailboxPwd = null, _pendingVerification = null;\n'
    + 'const _finishingSignIns = new Set();\n'
    + "const WRONG_MAILBOX_PASSWORD = 'Mailbox password is incorrect';\n"
    + HELD_PREAMBLE + '\n'
    + PENDING_FNS.map((n) => lift(ACCOUNTS, n)).join('\n')
    + '\nreturn { ' + PENDING_FNS.join(', ') + ', state: () => ({ _pending2FA, _pendingMailboxPwd, _pendingVerification }) };')(env);
  return { api, ended, completed, resumed, sessionStore };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('a sign-in held for the verification (accounts.js)', () => {
  it('is held, and the caller hears the challenge only, never the session or the password', async () => {
    const s = signIn({ login: async () => held('u1') });
    const out = await s.api.login('u1@example.com', 'pw');
    expect(out).toStrictEqual({ needsHumanVerification: true, humanVerificationToken: 'hv-u1', verificationMethods: ['ownership-email', 'ownership-sms'] });
    expect(s.api.state()._pendingVerification).toMatchObject({ uid: 'u1' });
    expect(s.ended).toEqual([]);
  });

  it('resumes with the token and type it is given, then adds the account the way the password sign-in would', async () => {
    const s = signIn({ login: async () => held('u1') });
    await s.api.login('u1@example.com', 'pw');
    expect(await s.api.submitHumanVerification('solved', 'ownership-email')).toBe('acct-u1');
    expect(s.resumed).toEqual([['u1', 'solved', 'ownership-email']]);
    expect(s.completed).toEqual([{ uid: 'u1', matchUser: 'u1@example.com', initialUserId: 'user-u1', label: undefined, pending: true, validateMailbox: undefined }]);
    expect(s.api.state()._pendingVerification).toBe(null);
    expect(s.ended).toEqual([]);
  });

  it('a new challenge on the retry is held again and answered with', async () => {
    const s = signIn({ login: async () => held('u1'), resumeLogin: async () => held('u1', { humanVerificationToken: 'hv-again' }) });
    await s.api.login('u1@example.com', 'pw');
    const out = await s.api.submitHumanVerification('solved', 'ownership-email');
    expect(out).toMatchObject({ needsHumanVerification: true, humanVerificationToken: 'hv-again' });
    expect(s.api.state()._pendingVerification).toMatchObject({ humanVerificationToken: 'hv-again' });
    expect(s.completed).toEqual([]);
  });

  it('cancelled while the retry runs: nothing is added, and its session is ended once the retry returns', async () => {
    let release;
    const s = signIn({ login: async () => held('u1'), resumeLogin: () => new Promise((r) => { release = r; }) });
    await s.api.login('u1@example.com', 'pw');
    const pending = s.api.submitHumanVerification('solved', 'ownership-email');
    s.api.cancelPendingAuth();
    expect(s.ended).toEqual([]);
    release(done('u1'));
    await expect(pending).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.completed).toEqual([]);
    expect(s.ended).toEqual([['u1', 'cancelled']]);
  });

  it('given up (expired, left, replaced by another sign-in): its session is ended', async () => {
    const s = signIn({ login: async () => held('u1') });
    await s.api.login('u1@example.com', 'pw');
    s.api.dropPendingVerification('cancelled');
    expect(s.ended).toEqual([['u1', 'cancelled']]);
    expect(s.api.state()._pendingVerification).toBe(null);
    await expect(s.api.submitHumanVerification('solved', 'ownership-email')).rejects.toThrow('No pending verification');
  });

  it('a second held sign-in ends the first one\'s session', async () => {
    let n = 0;
    const s = signIn({ login: async () => held(++n === 1 ? 'u1' : 'u2') });
    await s.api.login('u1@example.com', 'pw');
    await s.api.login('u2@example.com', 'pw');
    expect(s.ended).toEqual([['u1', 'superseded']]);
    expect(s.api.state()._pendingVerification).toMatchObject({ uid: 'u2' });
  });

  it('after a 2FA code: held with the 2FA sign-in\'s options, and finished with them', async () => {
    const s = signIn({
      login: async () => ({ needs2FA: true, twoFactorType: 'totp', uid: 'u1', accessToken: 'at', refreshToken: 'rt', _username: 'u1@example.com' }),
      submit2FA: async () => held('u1'),
    });
    await s.api.login('u1@example.com', 'pw');
    expect(await s.api.submit2FA('123456')).toMatchObject({ needsHumanVerification: true });
    expect(s.api.state()._pending2FA).toBe(null);
    expect(await s.api.submitHumanVerification('solved', 'ownership-sms')).toBe('acct-u1');
    expect(s.completed[0]).toMatchObject({ matchUser: 'u1@example.com', label: '2FA', pending: true });
  });

  it('a two-password sign-in checks its mailbox password once the verified lookup has answered', async () => {
    const decryptKey = vi.fn(async () => ({}));
    const s = signIn({
      login: async () => ({ needsMailboxPassword: true, uid: 'u1', accessToken: 'at', refreshToken: 'rt', passwordMode: 2, _username: 'u1@example.com' }),
      submitMailboxPassword: async () => held('u1', { passwordMode: 2 }),
    }, { decryptKey });
    await s.api.login('u1@example.com', 'pw');
    expect(await s.api.submitMailboxPassword('mbx')).toMatchObject({ needsHumanVerification: true });
    expect(decryptKey).not.toHaveBeenCalled();
    expect(await s.api.submitHumanVerification('solved', 'ownership-email')).toBe('acct-u1');
    expect(decryptKey).toHaveBeenCalledTimes(1);
    expect(s.completed[0]).toMatchObject({ uid: 'u1', label: 'two-password', validateMailbox: undefined });
  });

  it('a mailbox password the verified lookup shows wrong goes back to its step on the verified session, for another try', async () => {
    const decryptKey = vi.fn(async () => { throw new Error('wrong passphrase'); });
    let mbxCalls = 0;
    const s = signIn({
      login: async () => ({ needsMailboxPassword: true, uid: 'u1', accessToken: 'at', refreshToken: 'rt', passwordMode: 2, _username: 'u1@example.com' }),
      submitMailboxPassword: async () => (++mbxCalls === 1 ? held('u1', { passwordMode: 2 }) : done('u1')),
      resumeLogin: async (pending) => ({ ...done(pending.uid), accessToken: 'at-verified', refreshToken: 'rt-verified' }),
    }, { decryptKey });
    await s.api.login('u1@example.com', 'pw');
    await s.api.submitMailboxPassword('wrong');
    expect(await s.api.submitHumanVerification('solved', 'ownership-email')).toStrictEqual({ needsMailboxPassword: true });
    // Proton verified the session: it is kept, not ended, and waits for the password again.
    expect(s.ended).toEqual([]);
    expect(s.api.state()._pendingVerification).toBe(null);
    expect(s.api.state()._pendingMailboxPwd).toMatchObject({
      needsMailboxPassword: true, uid: 'u1', accessToken: 'at-verified', refreshToken: 'rt-verified', passwordMode: 2,
      _username: 'u1@example.com', _wrongPassword: true,
    });
    expect(s.completed).toEqual([]);
    // The step is in session storage with the verified session's tokens.
    await settle();
    expect(s.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-verified', refreshToken: 'rt-verified' }]);
    // The popup hears it, to say so in its sign-in error line, as after a wrong one typed in the form.
    expect(s.api.pendingMailboxPasswordWasWrong()).toBe(true);
    expect(BACKGROUND).toMatch(/case 'GET_PENDING_MAILBOX_PASSWORD':[\s\S]*?wrongPassword: !!ProtonAccounts\.pendingMailboxPasswordWasWrong\(\),/);
    // The next try with the right password finishes the sign-in.
    decryptKey.mockImplementation(async () => ({}));
    expect(await s.api.submitMailboxPassword('right')).toBe('acct-u1');
    expect(s.completed[0]).toMatchObject({ uid: 'u1', label: 'two-password' });
    expect(s.api.state()._pendingMailboxPwd).toBe(null);
    expect(s.api.pendingMailboxPasswordWasWrong()).toBe(false);
    await settle();
    expect(s.sessionStore.heldHalfSessions).toBeUndefined();
  });

  it('keys this version cannot read, or the session limit, still end it after the verification', async () => {
    const twoPassword = {
      login: async () => ({ needsMailboxPassword: true, uid: 'u1', accessToken: 'at', refreshToken: 'rt', passwordMode: 2, _username: 'u1@example.com' }),
      submitMailboxPassword: async () => held('u1', { passwordMode: 2 }),
    };
    const pqc = signIn(twoPassword, { pqc: () => ({ allUnsupported: true }) });
    await pqc.api.login('u1@example.com', 'pw');
    await pqc.api.submitMailboxPassword('mbx');
    await expect(pqc.api.submitHumanVerification('solved', 'ownership-email')).rejects.toMatchObject({ code: 'PQC_UNSUPPORTED' });
    expect(pqc.ended).toEqual([['u1', 'refused']]);
    expect(pqc.api.state()).toMatchObject({ _pendingVerification: null, _pendingMailboxPwd: null });

    // The session limit: no password can finish it, the step is not offered
    // again, and the background ends the held session (one attempt).
    const limit = signIn(twoPassword, { rawRequest: async () => { throw Object.assign(new Error('Too many sessions'), { code: 10406 }); } });
    await limit.api.login('u1@example.com', 'pw');
    await limit.api.submitMailboxPassword('mbx');
    await expect(limit.api.submitHumanVerification('solved', 'ownership-email')).rejects.toThrow('SESSION_LIMIT_REACHED');
    expect(limit.api.state()._pendingMailboxPwd).toBe(null);
    expect(limit.api.state()._pendingVerification).toMatchObject({ uid: 'u1' });
  });

  it('the mailbox password is checked against the lookup the sign-in has just made, not a second one', async () => {
    const decryptKey = vi.fn(async () => ({}));
    const rawRequest = vi.fn(async () => { throw new Error('no second lookup'); });
    const s = signIn({
      login: async () => ({ needsMailboxPassword: true, uid: 'u1', accessToken: 'at', refreshToken: 'rt', passwordMode: 2, _username: 'u1@example.com' }),
      submitMailboxPassword: async () => held('u1', { passwordMode: 2 }),
      resumeLogin: async (pending) => ({ ...done(pending.uid), _user: { ID: 'user-u1', Keys: [{ PrivateKey: 'verified-key' }] } }),
    }, { decryptKey, rawRequest });
    await s.api.login('u1@example.com', 'pw');
    await s.api.submitMailboxPassword('mbx');
    expect(await s.api.submitHumanVerification('solved', 'ownership-email')).toBe('acct-u1');
    expect(rawRequest).not.toHaveBeenCalled();
    expect(decryptKey).toHaveBeenCalledTimes(1);
  });
});

describe('a half-finished sign-in across a background the browser stops', () => {
  const twoFactor = { needs2FA: true, twoFactorType: 'totp', uid: 'u1', accessToken: 'at-u1', refreshToken: 'rt-u1', _username: 'u1@example.com', _password: 'pw' };

  it('each held step\'s session is in session storage, the UID and the tokens only, and goes with the step', async () => {
    const s = signIn({ login: async () => ({ ...twoFactor }), submit2FA: async () => done('u1') });
    await s.api.login('u1@example.com', 'pw');
    await settle();
    expect(s.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-u1', refreshToken: 'rt-u1' }]);
    expect(JSON.stringify(s.sessionStore)).not.toContain('pw');
    await s.api.submit2FA('123456');
    await settle();
    expect(s.sessionStore.heldHalfSessions).toBeUndefined();
  });

  it('the same for a verification, a mailbox password, a cancel and a drop', async () => {
    const v = signIn({ login: async () => held('u1') });
    await v.api.login('u1@example.com', 'pw');
    await settle();
    expect(v.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-u1', refreshToken: 'rt-u1' }]);
    v.api.dropPendingVerification('cancelled');
    await settle();
    expect(v.sessionStore.heldHalfSessions).toBeUndefined();

    const m = signIn({ login: async () => ({ needsMailboxPassword: true, uid: 'u2', accessToken: 'at-u2', refreshToken: 'rt-u2', passwordMode: 2 }) });
    await m.api.login('u2@example.com', 'pw');
    await settle();
    expect(m.sessionStore.heldHalfSessions).toEqual([{ uid: 'u2', accessToken: 'at-u2', refreshToken: 'rt-u2' }]);
    m.api.cancelPendingAuth();
    await settle();
    expect(m.sessionStore.heldHalfSessions).toBeUndefined();
  });

  it('a step kept for another try keeps its refreshed tokens there', async () => {
    const s = signIn({
      login: async () => ({ ...twoFactor }),
      submit2FA: async (partial) => { partial.accessToken = 'at-fresh'; partial.refreshToken = 'rt-fresh'; throw new Error('Incorrect code'); },
    });
    await s.api.login('u1@example.com', 'pw');
    await expect(s.api.submit2FA('000000')).rejects.toThrow('Incorrect code');
    await settle();
    expect(s.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-fresh', refreshToken: 'rt-fresh' }]);
  });

  it('the next background ends the sessions an earlier one held, and keeps those a step or an account holds now', async () => {
    const s = signIn({ login: async () => held('u1') }, {
      accounts: [{ id: 'a1', uid: 'acct-uid' }],
      session: { heldHalfSessions: [
        { uid: 'old', accessToken: 'at-old', refreshToken: 'rt-old' },
        { uid: 'acct-uid', accessToken: 'at-a', refreshToken: 'rt-a' },
        { uid: 'u1', accessToken: 'at-u1', refreshToken: 'rt-u1' },
      ] },
    });
    // A step this background holds already, written before the clean-up runs.
    await s.api.login('u1@example.com', 'pw');
    await settle();
    await s.api.endOrphanedHalfSessions();
    expect(s.ended).toEqual([['old', 'abandoned']]);
    await settle();
    expect(s.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-u1', refreshToken: 'rt-u1' }]);
    // Once per background.
    await s.api.endOrphanedHalfSessions();
    expect(s.ended).toEqual([['old', 'abandoned']]);
  });

  it('nothing left there: nothing ended', async () => {
    const s = signIn();
    await s.api.endOrphanedHalfSessions();
    expect(s.ended).toEqual([]);
  });

  it('nothing held now: the list is emptied, so the background after that ends nothing again', async () => {
    const s = signIn({}, {
      accounts: [{ id: 'a1', uid: 'acct-uid' }],
      session: { heldHalfSessions: [
        { uid: 'old', accessToken: 'at-old', refreshToken: 'rt-old' },
        { uid: 'acct-uid', accessToken: 'at-a', refreshToken: 'rt-a' },
      ] },
    });
    await s.api.endOrphanedHalfSessions();
    expect(s.ended).toEqual([['old', 'abandoned']]);
    await settle();
    expect(s.sessionStore.heldHalfSessions).toBeUndefined();
    const next = signIn({}, { session: s.sessionStore });
    await next.api.endOrphanedHalfSessions();
    expect(next.ended).toEqual([]);
  });

  it('a mailbox step held after a 2FA code or a security key is there too, with that step\'s tokens', async () => {
    const mailboxAfter = (tokens) => ({ needsMailboxPassword: true, uid: 'u1', ...tokens, passwordMode: 2 });
    const t = signIn({
      login: async () => ({ ...twoFactor }),
      submit2FA: async () => mailboxAfter({ accessToken: 'at-2fa', refreshToken: 'rt-2fa' }),
    });
    await t.api.login('u1@example.com', 'pw');
    expect(await t.api.submit2FA('123456')).toStrictEqual({ needsMailboxPassword: true });
    await settle();
    expect(t.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-2fa', refreshToken: 'rt-2fa' }]);

    const k = signIn({
      login: async () => ({ ...twoFactor, twoFactorType: 'fido2' }),
      submitFIDO2: async () => mailboxAfter({ accessToken: 'at-key', refreshToken: 'rt-key' }),
    });
    await k.api.login('u1@example.com', 'pw');
    expect(await k.api.submitFIDO2({ credential: 'c' })).toStrictEqual({ needsMailboxPassword: true });
    await settle();
    expect(k.sessionStore.heldHalfSessions).toEqual([{ uid: 'u1', accessToken: 'at-key', refreshToken: 'rt-key' }]);
  });

  it('the background ends them once the accounts are known, not waited for', () => {
    expect(BACKGROUND).toMatch(/_markLoaded\(\);\s*(\/\/[^\n]*\n\s*)*ProtonAccounts\.endOrphanedHalfSessions\(\)\.catch\(\(\) => \{\}\);/);
  });

  it('the challenge a held step waits for is known, so an answer for another one is told apart', async () => {
    const s = signIn({ login: async () => held('u1') });
    expect(s.api.heldVerificationChallenge()).toBe(null);
    await s.api.login('u1@example.com', 'pw');
    expect(s.api.heldVerificationChallenge()).toBe('hv-u1');
  });

  it('another sign-in that took the slot during the retry keeps it: Proton asking again ends this one instead', async () => {
    let release;
    let n = 0;
    const s = signIn({
      login: async () => held(++n === 1 ? 'u1' : 'u2'),
      resumeLogin: () => new Promise((r) => { release = r; }),
    });
    await s.api.login('u1@example.com', 'pw');
    const retry = s.api.submitHumanVerification('solved', 'ownership-email');
    await s.api.login('u2@example.com', 'pw');
    expect(s.ended).toEqual([]); // u1 is being checked: its check owns it
    release(held('u1', { humanVerificationToken: 'hv-again' }));
    await expect(retry).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.ended).toEqual([['u1', 'superseded']]);
    expect(s.api.state()._pendingVerification).toMatchObject({ uid: 'u2' });
  });

  it('the same for a wrong mailbox password: the other sign-in\'s steps stay as they are', async () => {
    let release;
    let n = 0;
    const s = signIn({
      login: async () => (++n === 1
        ? { needsMailboxPassword: true, uid: 'u1', accessToken: 'at', refreshToken: 'rt', passwordMode: 2, _username: 'u1@example.com' }
        : held('u2')),
      submitMailboxPassword: async () => held('u1', { passwordMode: 2 }),
      resumeLogin: () => new Promise((r) => { release = r; }),
    }, { decryptKey: async () => { throw new Error('wrong passphrase'); } });
    await s.api.login('u1@example.com', 'pw');
    await s.api.submitMailboxPassword('wrong');
    const retry = s.api.submitHumanVerification('solved', 'ownership-email');
    await s.api.login('u2@example.com', 'pw');
    release(done('u1'));
    await expect(retry).rejects.toThrow('SIGN_IN_CANCELLED');
    expect(s.ended).toEqual([['u1', 'superseded']]);
    expect(s.api.state()).toMatchObject({ _pendingMailboxPwd: null, _pendingVerification: { uid: 'u2' } });
  });
});

// ------------------------------------------------------------------ background.js

function background({ login, submit, heldChallenge = () => null } = {}) {
  const log = [];
  const diag = [];
  const tabs = [];
  const ProtonAccounts = {
    login: login || (async () => held('u1')),
    submitHumanVerification: submit || (async () => 'acct-1'),
    dropPendingVerification: (reason) => log.push('drop ' + reason),
    heldVerificationChallenge: heldChallenge,
    cancelPendingAuth: () => log.push('cancel all'),
  };
  const body = "let _pendingLogin = null; let _pendingCaptcha = false;\n"
    + "const CAPTCHA_EXPIRE_ALARM = 'proton-captcha-expire'; const CAPTCHA_EXPIRE_MIN = 15;\n"
    + "const VERIFICATION_TOKEN_TYPES = new Set(['captcha', 'email', 'sms', 'ownership-email', 'ownership-sms']);\n"
    + ['_setPendingLogin', '_userText', '_userTexts', '_isSessionLimit', '_captchaRetryErrorText', '_signInErrorReply', '_recordSignInFailure',
      '_clearPopupAccountDraft', '_verificationTabUrl', '_verificationStepReply', '_openVerificationStep', '_isCurrentChallenge',
      '_cancelPendingSignIn', '_resumeVerifiedLogin', '_tryLogin']
      .map((n) => lift(BACKGROUND, n)).join('\n')
    + '\nreturn { set: _setPendingLogin, tryLogin: _tryLogin, resume: _resumeVerifiedLogin, open: _openVerificationStep,'
    + ' current: _isCurrentChallenge, cancel: _cancelPendingSignIn, record: _recordSignInFailure,'
    + ' get: () => ({ login: _pendingLogin, captcha: _pendingCaptcha }) };';
  const api = new Function('ProtonCSPShim', 'browser', 'ProtonAccounts', 'ProtonI18n', 'getSettings',
    '_signInErrorForLog', 'debugLog', '_finishLoginFlow', 'console', 'ProtonDiag', 'ProtonPoller', body)(
    { enableLoginCSPOverride: () => log.push('rules on'), disableLoginCSPOverride: () => log.push('rules off') },
    {
      alarms: { create: () => {}, clear: async () => {} },
      tabs: { create: (o) => { tabs.push(o.url); log.push('tab opened'); } },
      storage: { local: { remove: async (k) => { log.push('removed ' + k); } } },
    },
    ProtonAccounts,
    { getLanguage: () => 'en', setLanguage: () => {}, t: (k) => 'text:' + k },
    async () => ({ language: 'en' }),
    () => 'logged', () => {}, async () => { log.push('finished'); }, { error: () => {} },
    { record: (kind, fields) => diag.push([kind, fields]) },
    { initialLoad: async () => { log.push('initial load'); }, resetBackoff: async () => {} });
  return { api, log, diag, tabs };
}

describe('the verification step in the background', () => {
  it('a sign-in whose user lookup needs it is held at the user stage, without the password, and the page gets the challenge', async () => {
    const b = background();
    const out = await b.api.tryLogin('u1@example.com', 'pw');
    expect(out).toStrictEqual({ needsCaptcha: true, humanVerificationToken: 'hv-u1', verificationMethods: ['ownership-email', 'ownership-sms'] });
    expect(b.api.get()).toEqual({ login: { username: 'u1@example.com', stage: 'user', challenge: 'hv-u1' }, captcha: true });
    expect(b.log).toEqual(['rules on']);
  });

  it('the same after a solved CAPTCHA: the retried sign-in\'s new step is shown, not ended', async () => {
    const b = background();
    b.api.set({ username: 'u1@example.com', password: 'pw', stage: 'auth' }, { needsCspOverride: true });
    const out = await b.api.tryLogin('u1@example.com', 'pw', { token: 'solved', type: 'captcha' });
    expect(out).toMatchObject({ needsCaptcha: true, humanVerificationToken: 'hv-u1' });
    expect(b.api.get().login).toEqual({ username: 'u1@example.com', stage: 'user', challenge: 'hv-u1' });
  });

  it('the page\'s answer at the user stage finishes the sign-in', async () => {
    const submit = vi.fn(async () => 'acct-1');
    const b = background({ submit });
    b.api.set({ username: 'u1@example.com', stage: 'user' }, { needsCspOverride: true });
    expect(await b.api.resume('solved', 'ownership-email')).toStrictEqual({ success: true, accountId: 'acct-1' });
    expect(submit).toHaveBeenCalledWith('solved', 'ownership-email');
    expect(b.log).toContain('finished');
  });

  it('a failed retry gets one attempt, as a CAPTCHA: the sign-in and its session end, with the reason for the page', async () => {
    const b = background({ submit: async () => { throw Object.assign(new Error('Invalid verification'), { code: 12087, status: 422 }); } });
    b.api.set({ username: 'u1@example.com', stage: 'user' }, { needsCspOverride: true });
    const out = await b.api.resume('solved', 'ownership-email');
    expect(out).toStrictEqual({ error: 'Invalid verification', errorText: 'text:loginFailed: Invalid verification' });
    expect(b.api.get()).toEqual({ login: null, captcha: false });
    expect(b.log).toContain('drop cancelled');
    expect(b.diag).toEqual([['signin.fail', { step: 'verification', code: 12087, status: 422 }]]);
  });

  it('Proton asking once more is a new step, still at the user stage', async () => {
    const b = background({ submit: async () => ({ needsHumanVerification: true, humanVerificationToken: 'hv-again', verificationMethods: ['ownership-sms'] }) });
    b.api.set({ username: 'u1@example.com', stage: 'user' }, { needsCspOverride: true });
    expect(await b.api.resume('solved', 'ownership-email')).toStrictEqual({ needsCaptcha: true, humanVerificationToken: 'hv-again', verificationMethods: ['ownership-sms'] });
    expect(b.api.get().login.stage).toBe('user');
    expect(b.log).not.toContain('drop cancelled');
  });

  it('leaving the user stage any way but success ends the held session; staying in it does not', () => {
    const b = background();
    b.api.set({ username: 'u', stage: 'user' }, { needsCspOverride: true });
    b.api.set({ username: 'u', stage: 'user' }, { needsCspOverride: true });
    expect(b.log.filter((l) => l.startsWith('drop'))).toEqual([]);
    b.api.set(null);
    expect(b.log.filter((l) => l.startsWith('drop'))).toEqual(['drop cancelled']);
    b.api.set({ username: 'u', password: 'p', stage: 'auth' }, { needsCspOverride: true });
    b.api.set(null);
    expect(b.log.filter((l) => l.startsWith('drop'))).toEqual(['drop cancelled']);
  });

  it('a step whose page cannot open the tab (2FA, mailbox password, security key): the background opens it', () => {
    const b = background();
    const out = b.api.open(held('u1'));
    expect(out).toStrictEqual({ needsVerification: true });
    expect(b.tabs).toEqual(['https://account.proton.me/login#ext-captcha=hv-u1&methods=ownership-email%2Cownership-sms']);
    expect(b.api.get().login).toMatchObject({ stage: 'user', challenge: 'hv-u1' });
    for (const kase of ['SUBMIT_2FA', 'SUBMIT_MAILBOX_PASSWORD']) {
      const start = BACKGROUND.indexOf("case '" + kase + "':");
      const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
      expect(block, kase).toMatch(/if \(result && result\.needsHumanVerification\) \{\s*sendResponse\(_openVerificationStep\(result\)\);/);
    }
    // The security-key page gets the text that sends the user on, in the user's language.
    const start = BACKGROUND.indexOf("case 'FIDO2_COMPLETE':");
    const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
    expect(block).toMatch(/if \(result && result\.needsHumanVerification\) \{[^}]*sendResponse\(\{ \.\.\._openVerificationStep\(result\), text: await _userText\('fido2ContinueInNewTab'\) \}\);/);
  });

  it('the popup\'s saved sign-in form goes before the background opens the verification tab', () => {
    const b = background();
    b.api.open(held('u1'));
    expect(b.log).toEqual(['rules on', 'removed popupAccountDraft', 'tab opened']);
  });

  it('leaving Proton\'s flow ends a sign-in only for the challenge it waits for now; the popup\'s Cancel always does', () => {
    let heldNow = null;
    const b = background({ heldChallenge: () => heldNow });
    const steps = () => b.log.filter((l) => l === 'cancel all' || l.startsWith('drop'));
    // Another sign-in waits at its 2FA step: a tab left from an earlier one ends nothing.
    const twoFactor = { username: 'u2', password: 'p' };
    b.api.set(twoFactor);
    expect(b.api.cancel('hv-u1')).toBe(false);
    expect(b.api.get().login).toBe(twoFactor);
    // Another sign-in waits at its own verification: the same.
    heldNow = 'hv-u2';
    const verifying = { username: 'u2', stage: 'user', challenge: 'hv-u2' };
    b.api.set(verifying, { needsCspOverride: true });
    expect(b.api.cancel('hv-u1')).toBe(false);
    expect(b.api.get().login).toBe(verifying);
    expect(steps()).toEqual([]);
    // Its own page's CLOSE ends it.
    expect(b.api.cancel('hv-u2')).toBe(true);
    expect(b.api.get().login).toBe(null);
    expect(steps()).toEqual(['drop cancelled', 'cancel all']);
    // The popup's Cancel names no challenge and ends the step it shows.
    b.api.set(twoFactor);
    expect(b.api.cancel(undefined)).toBe(true);
    expect(b.api.get().login).toBe(null);
    expect(steps()).toEqual(['drop cancelled', 'cancel all', 'cancel all']);
    const start = BACKGROUND.indexOf("case 'CANCEL_PENDING_AUTH':");
    const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
    expect(block).toContain('sendResponse({ ok: _cancelPendingSignIn(message.challenge) });');
  });

  it('an answer counts only for the challenge the sign-in waits for now', () => {
    let heldNow = null;
    const b = background({ heldChallenge: () => heldNow });
    expect(b.api.current('hv-1')).toBe(false); // nothing pending
    b.api.set({ username: 'u', password: 'p' }); // a 2FA step waits for no challenge
    expect(b.api.current(undefined)).toBe(false);
    expect(b.api.current('hv-1')).toBe(false);
    b.api.set({ username: 'u', password: 'p', stage: 'auth', challenge: 'hv-1' }, { needsCspOverride: true });
    expect(b.api.current('hv-1')).toBe(true);
    expect(b.api.current('hv-old')).toBe(false); // a tab left from an earlier sign-in
    expect(b.api.current(undefined)).toBe(false);
    heldNow = 'hv-2';
    b.api.set({ username: 'u', stage: 'user', challenge: 'hv-2' }, { needsCspOverride: true });
    expect(b.api.current('hv-2')).toBe(true);
    expect(b.api.current('hv-1')).toBe(false);
    heldNow = 'hv-3'; // ProtonAccounts holds another one: not this answer's
    expect(b.api.current('hv-2')).toBe(false);
    const start = BACKGROUND.indexOf("case 'CAPTCHA_SOLVED':");
    const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
    expect(block).toContain('if (message.captchaToken && _isCurrentChallenge(message.challenge)) {');
  });

  it('a retry that returns after another sign-in started leaves that one alone, whatever its outcome', async () => {
    let release;
    const b = background({ submit: () => new Promise((resolve, reject) => { release = { resolve, reject }; }) });
    b.api.set({ username: 'u1@example.com', stage: 'user', challenge: 'hv-u1' }, { needsCspOverride: true });
    const failing = b.api.resume('solved', 'ownership-email');
    const other = { username: 'u2@example.com', stage: 'user', challenge: 'hv-u2' };
    b.api.set(other, { needsCspOverride: true });
    release.reject(Object.assign(new Error('Invalid verification'), { code: 12087 }));
    expect((await failing).error).toBe('Invalid verification');
    expect(b.api.get().login).toBe(other);
    expect(b.log.filter((l) => l.startsWith('drop'))).toEqual([]);

    const succeeding = b.api.resume('solved', 'ownership-email');
    const third = { username: 'u3@example.com', stage: 'user', challenge: 'hv-u3' };
    b.api.set(third, { needsCspOverride: true });
    release.resolve('acct-1');
    expect(await succeeding).toStrictEqual({ success: true, accountId: 'acct-1' });
    expect(b.api.get().login).toBe(third);
    expect(b.log).not.toContain('finished');
    expect(b.log).toContain('initial load');
  });

  it('a mailbox password the verified lookup shows wrong goes back to the popup\'s step, and the page reopens the popup', async () => {
    const b = background({ submit: async () => ({ needsMailboxPassword: true }) });
    b.api.set({ username: 'u1@example.com', stage: 'user', challenge: 'hv-u1' }, { needsCspOverride: true });
    expect(await b.api.resume('solved', 'ownership-email')).toStrictEqual({ needsMailboxPassword: true });
    expect(b.api.get()).toEqual({ login: { username: 'u1@example.com' }, captcha: false });
    expect(b.diag).toEqual([]);
    expect(INJECT).toMatch(/result\.needs2FA \|\| result\.needsMailboxPassword\)\) \{\s*status\.textContent = texts\.verifyContinueInPopup;[^}]*closeAndReopen\(\);/);
  });

  it('CAPTCHA_SOLVED takes the page\'s method as the type, routes by stage, and refuses an unknown type', () => {
    const start = BACKGROUND.indexOf("case 'CAPTCHA_SOLVED':");
    const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
    expect(block).toContain("const tokenType = message.tokenType === undefined ? 'captcha' : message.tokenType;");
    expect(block).toMatch(/if \(!VERIFICATION_TOKEN_TYPES\.has\(tokenType\)\) \{\s*_setPendingLogin\(null\);/);
    expect(block).toMatch(/_pendingLogin\.stage === 'user'\s*\? _resumeVerifiedLogin\(message\.captchaToken, tokenType\)\s*: _tryLogin\(_pendingLogin\.username, _pendingLogin\.password, \{ token: message\.captchaToken, type: tokenType \}\)/);
  });

  it('a session limit at the 2FA or mailbox-password step ends the half-session, as the security-key page does', () => {
    for (const kase of ['SUBMIT_2FA', 'SUBMIT_MAILBOX_PASSWORD']) {
      const start = BACKGROUND.indexOf("case '" + kase + "':");
      const block = BACKGROUND.slice(start, BACKGROUND.indexOf("case '", start + 1));
      expect(block, kase).toMatch(/if \(_isSessionLimit\(err\)\) \{\s*_setPendingLogin\(null\);\s*ProtonAccounts\.cancelPendingAuth\(\);\s*\}/);
    }
  });

  it('the diagnostic log takes a wrapped error\'s code and status from its cause (the mailbox-password check)', () => {
    const b = background();
    const wrapped = Object.assign(new Error('Mailbox password is incorrect'), { cause: Object.assign(new Error('HTTP 503'), { status: 503 }) });
    b.api.record('mailbox_password', wrapped);
    const wrong = Object.assign(new Error('Mailbox password is incorrect'), { cause: Object.assign(new Error('bad key'), { code: 3 }) });
    b.api.record('mailbox_password', wrong);
    expect(b.diag).toEqual([
      ['signin.fail', { step: 'mailbox_password', code: null, status: 503 }],
      ['signin.fail', { step: 'mailbox_password', code: null, status: null }],
    ]);
  });
});

// ------------------------------------------------------------------ the verification tab (captcha-inject.js)

describe('the verification tab', () => {
  let sent;
  let answer;
  let added;
  let observers;
  let realAdd;
  let RealObserver;

  function runScript(hash = '/login#ext-captcha=tok123&methods=captcha') {
    window.history.replaceState(null, '', hash);
    if (document.body) document.documentElement.removeChild(document.body);
    window.stop = () => {};
    globalThis.browser = {
      runtime: {
        sendMessage: async (msg) => {
          sent.push(msg);
          if (msg.type === 'CAPTCHA_KEEPALIVE') return { pending: true };
          if (msg.type === 'CAPTCHA_SOLVED') return answer(msg);
          return undefined;
        },
      },
    };
    new Function(INJECT)();
    document.documentElement.appendChild(document.createElement('body'));
  }
  const frame = () => document.getElementById('captcha-iframe');
  const post = (data, source = frame().contentWindow) => window.dispatchEvent(new MessageEvent('message', {
    origin: 'https://verify.proton.me', source, data: JSON.stringify(data),
  }));
  const pings = () => sent.filter((m) => m.type === 'CAPTCHA_KEEPALIVE').length;
  const solve = (type) => post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 'solved-' + type, type } });

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    answer = () => ({ success: true });
    added = [];
    observers = [];
    realAdd = window.addEventListener;
    window.addEventListener = function (type, fn, opts) {
      added.push([type, fn, opts]);
      return realAdd.call(this, type, fn, opts);
    };
    RealObserver = globalThis.MutationObserver;
    globalThis.MutationObserver = class extends RealObserver {
      constructor(cb) { super(cb); observers.push(this); }
    };
  });
  afterEach(() => {
    for (const [type, fn, opts] of added) window.removeEventListener(type, fn, opts);
    window.addEventListener = realAdd;
    for (const o of observers) o.disconnect();
    globalThis.MutationObserver = RealObserver;
    vi.clearAllTimers();
    vi.useRealTimers();
    delete globalThis.browser;
    if (!document.body) document.documentElement.appendChild(document.createElement('body'));
  });

  it('frames Proton\'s page for the challenge and its methods, as an embedded page', async () => {
    runScript('/login#ext-captcha=hv-1&methods=ownership-email%2Cownership-sms');
    await vi.advanceTimersByTimeAsync(0);
    expect(frame().src).toBe('https://verify.proton.me/?methods=ownership-email%2Cownership-sms&token=hv-1&embed=true');
  });

  it('sends the method Proton\'s page reported with its token', async () => {
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    solve('ownership-email');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.find((m) => m.type === 'CAPTCHA_SOLVED')).toEqual({ type: 'CAPTCHA_SOLVED', captchaToken: 'solved-ownership-email', tokenType: 'ownership-email', challenge: 'tok123' });
  });

  it('shows the next step Proton asks for in the same frame, usable again, the background kept awake again', async () => {
    answer = () => ({ needsCaptcha: true, humanVerificationToken: 'hv-2', verificationMethods: ['ownership-email', 'ownership-sms'] });
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    solve('captcha');
    await vi.advanceTimersByTimeAsync(0);
    expect(frame().src).toBe('https://verify.proton.me/?methods=ownership-email%2Cownership-sms&token=hv-2&embed=true');
    expect(frame().style.pointerEvents).toBe('');
    expect(frame().style.opacity).toBe('');
    expect(document.getElementById('status').textContent).toBe('One more step: Proton asks you to confirm it is you.');
    const before = pings();
    await vi.advanceTimersByTimeAsync(20000);
    expect(pings()).toBeGreaterThan(before);
    // And the next answer goes to the background too.
    answer = () => ({ success: true });
    solve('ownership-email');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((m) => m.type === 'CAPTCHA_SOLVED').map((m) => m.tokenType)).toEqual(['captcha', 'ownership-email']);
    // Each answer names the challenge its step showed.
    expect(sent.filter((m) => m.type === 'CAPTCHA_SOLVED').map((m) => m.challenge)).toEqual(['tok123', 'hv-2']);
  });

  it('takes no second answer while the first is with the background', async () => {
    let release;
    answer = () => new Promise((r) => { release = r; });
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    solve('captcha');
    solve('captcha');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((m) => m.type === 'CAPTCHA_SOLVED')).toHaveLength(1);
    release({ success: true });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('takes answers from its own frame only', async () => {
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 'forged', type: 'captcha' } }, window);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.some((m) => m.type === 'CAPTCHA_SOLVED')).toBe(false);
  });

  it('when the user leaves Proton\'s flow (CLOSE), the sign-in ends and the page says so', async () => {
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'CLOSE' });
    await vi.advanceTimersByTimeAsync(0);
    // It names the challenge it showed: the background ends only that sign-in.
    expect(sent.filter((m) => m.type === 'CANCEL_PENDING_AUTH')).toEqual([{ type: 'CANCEL_PENDING_AUTH', challenge: 'tok123' }]);
    expect(document.getElementById('status').textContent).toBe('Sign-in cancelled. Sign in again from the extension.');
    const after = pings();
    await vi.advanceTimersByTimeAsync(40000);
    expect(pings()).toBe(after);
  });

  it('after a next step, leaving the flow names that step\'s challenge', async () => {
    answer = () => ({ needsCaptcha: true, humanVerificationToken: 'hv-2', verificationMethods: ['ownership-email'] });
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    solve('captcha');
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'CLOSE' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((m) => m.type === 'CANCEL_PENDING_AUTH')).toEqual([{ type: 'CANCEL_PENDING_AUTH', challenge: 'hv-2' }]);
  });

  it('when Proton\'s page cannot load a step (ERROR), it offers to load it again', async () => {
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'ERROR', payload: { status: 422 } });
    await vi.advanceTimersByTimeAsync(0);
    const again = document.getElementById('verify-reload');
    expect(again).not.toBe(null);
    const src = frame().src;
    again.click();
    expect(frame().src).toBe(src);
    expect(document.getElementById('verify-reload')).toBe(null);
  });

  it('an answer it does not know ends with a message, not "signing in" for good', async () => {
    answer = () => ({});
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    solve('captcha');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('status').textContent).toBe('Login failed. Sign in again from the extension.');
  });

  it('asks the background for its texts as it loads', async () => {
    runScript();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((m) => m.type === 'VERIFY_PAGE_TEXTS')).toHaveLength(1);
  });
});

describe('the verification tab in the user\'s language', () => {
  let added;
  let realAdd;
  beforeEach(() => {
    vi.useFakeTimers();
    added = [];
    realAdd = window.addEventListener;
    window.addEventListener = function (type, fn, opts) { added.push([type, fn, opts]); return realAdd.call(this, type, fn, opts); };
  });
  afterEach(() => {
    for (const [type, fn, opts] of added) window.removeEventListener(type, fn, opts);
    window.addEventListener = realAdd;
    vi.clearAllTimers();
    vi.useRealTimers();
    delete globalThis.browser;
    if (!document.body) document.documentElement.appendChild(document.createElement('body'));
  });

  const T = {
    verifyDescription: 'T-description', verifyNextStep: 'T-next', verifyLoadFailed: 'T-load-failed',
    verifyLoadAgain: 'T-again', verifyCancelled: 'T-cancelled', verifyUnknownReply: 'T-unknown',
    verifyTitle: 'T-title', verifySigningIn: 'T-signing-in', verifySignedIn: 'T-signed-in',
    verifyContinueInPopup: 'T-continue', loginFailed: 'T-login-failed',
  };
  function page({ texts, answer }) {
    window.history.replaceState(null, '', '/login#ext-captcha=tok123&methods=captcha');
    if (document.body) document.documentElement.removeChild(document.body);
    window.stop = () => {};
    const sent = [];
    globalThis.browser = {
      runtime: {
        sendMessage: async (msg) => {
          sent.push(msg);
          if (msg.type === 'VERIFY_PAGE_TEXTS') return texts;
          if (msg.type === 'CAPTCHA_KEEPALIVE') return { pending: true };
          if (msg.type === 'CAPTCHA_SOLVED') return typeof answer === 'function' ? answer() : answer;
          return undefined;
        },
      },
    };
    new Function(INJECT)();
    document.documentElement.appendChild(document.createElement('body'));
    const frame = () => document.getElementById('captcha-iframe');
    const post = (data) => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://verify.proton.me', source: frame().contentWindow, data: JSON.stringify(data),
    }));
    return { sent, post, status: () => document.getElementById('status'), desc: () => document.querySelector('.desc') };
  }

  it('asks the background for its texts and uses them: description, next step, cancelled, could not load, unknown answer', async () => {
    const p = page({ texts: { texts: T }, answer: { needsCaptcha: true, humanVerificationToken: 'hv-2', verificationMethods: ['ownership-email'] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.sent.filter((m) => m.type === 'VERIFY_PAGE_TEXTS')).toHaveLength(1);
    expect(p.desc().textContent).toBe('T-description');
    p.post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 's', type: 'captcha' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.status().textContent).toBe('T-next');
    p.post({ type: 'ERROR' });
    expect(p.status().textContent).toBe('T-load-failed T-again');
    expect(document.getElementById('verify-reload').textContent).toBe('T-again');
    p.post({ type: 'CLOSE' });
    expect(p.status().textContent).toBe('T-cancelled');
  });

  it('an unknown answer gets the text too', async () => {
    const p = page({ texts: { texts: T }, answer: {} });
    await vi.advanceTimersByTimeAsync(0);
    p.post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 's', type: 'captcha' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.status().textContent).toBe('T-unknown');
  });

  it('without an answer, or with an empty text, English stays', async () => {
    const p = page({ texts: { texts: { verifyDescription: '' } }, answer: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.desc().textContent).toBe('Complete the verification below to sign in.');
    expect(document.querySelector('h1').textContent).toBe('Human Verification');
    expect(document.title).toBe('Human Verification: Mail Checker for Proton Mail (unofficial)');
  });

  it('the tab keeps its title when the texts come before the page is drawn, or never come', async () => {
    for (const [reply, title] of [[{ texts: T }, 'T-title: Mail Checker for Proton Mail (unofficial)'],
      [undefined, 'Human Verification: Mail Checker for Proton Mail (unofficial)']]) {
      window.history.replaceState(null, '', '/login#ext-captcha=tok123&methods=captcha');
      if (document.body) document.documentElement.removeChild(document.body);
      // Proton's own <title>, which the page's new <head> takes away.
      document.head.appendChild(Object.assign(document.createElement('title'), { textContent: 'Proton Account' }));
      window.stop = () => {};
      globalThis.browser = { runtime: { sendMessage: async (msg) => (msg.type === 'VERIFY_PAGE_TEXTS' ? reply
        : msg.type === 'CAPTCHA_KEEPALIVE' ? { pending: true } : undefined) } };
      new Function(INJECT)();
      await vi.advanceTimersByTimeAsync(0); // the answer first
      document.documentElement.appendChild(document.createElement('body'));
      await vi.advanceTimersByTimeAsync(0);
      expect(document.title, JSON.stringify(reply)).toBe(title);
    }
  });

  it('the heading and the tab\'s title too, the extension\'s name after it as it is', async () => {
    page({ texts: { texts: T }, answer: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('h1').textContent).toBe('T-title');
    expect(document.title).toBe('T-title: Mail Checker for Proton Mail (unofficial)');
  });

  it('signing in, signed in, and the next step in the popup', async () => {
    for (const [answer, end] of [[{ success: true }, 'T-signed-in'], [{ needs2FA: true }, 'T-continue'],
      [{ needsMailboxPassword: true }, 'T-continue']]) {
      const p = page({ texts: { texts: T }, answer });
      await vi.advanceTimersByTimeAsync(0);
      p.post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 's', type: 'captcha' } });
      expect(p.status().textContent).toBe('T-signing-in');
      await vi.advanceTimersByTimeAsync(0);
      expect(p.status().textContent, JSON.stringify(answer)).toBe(end);
    }
  });

  it('a failure without a text of the background\'s, and one the background never answered, start with "Login failed"', async () => {
    for (const [answer, end] of [[{ error: 'Incorrect captcha' }, 'T-login-failed: Incorrect captcha'],
      [() => { throw new Error('Receiving end does not exist.'); }, 'T-login-failed: Receiving end does not exist.']]) {
      const p = page({ texts: { texts: T }, answer });
      await vi.advanceTimersByTimeAsync(0);
      p.post({ type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token: 's', type: 'captcha' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.status().textContent).toBe(end);
    }
  });

  /** A key list of background.js, e.g. VERIFY_PAGE_TEXT_KEYS. */
  const keyList = (name) => JSON.parse(new RegExp('const ' + name + ' = (\\[[^\\]]*\\]);').exec(BACKGROUND)[1].replace(/'/g, '"'));
  /** The keys of a page's own `texts`, in its source. */
  const pageKeys = (src) => {
    const at = src.indexOf('const texts = {');
    return [...src.slice(at, src.indexOf('};', at)).matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]);
  };

  it('each page asks for exactly the texts it has', () => {
    expect(pageKeys(INJECT).sort()).toEqual(keyList('VERIFY_PAGE_TEXT_KEYS').sort());
    expect(pageKeys(FIDO2).sort()).toEqual(keyList('FIDO2_PAGE_TEXT_KEYS').sort());
    expect(pageKeys(INJECT).length).toBe(11);
    expect(pageKeys(FIDO2).length).toBe(15);
  });

  it('each text the pages ask for exists in English and in every language, none left as its key', () => {
    const I18N = new Function('window', 'self', read('lib', 'i18n.js')
      + '; return window.ProtonI18n || self.ProtonI18n || ProtonI18n;')({}, {});
    const verifyKeys = keyList('VERIFY_PAGE_TEXT_KEYS');
    const fido2Keys = keyList('FIDO2_PAGE_TEXT_KEYS');
    const keys = [...new Set([...verifyKeys, ...fido2Keys])];
    const english = {};
    for (const lang of ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'ru', 'tr', 'sv', 'da', 'nb', 'fi', 'uk', 'cs',
      'ro', 'hu', 'el', 'hr', 'sk', 'bg', 'lt', 'lv', 'et', 'sl', 'sr', 'ca']) {
      I18N.setLanguage(lang);
      for (const key of keys) {
        const text = I18N.t(key);
        expect(text, lang + ' ' + key).not.toBe(key);
        if (lang === 'en') english[key] = text;
        else expect(text, lang + ' ' + key).not.toBe(english[key]);
      }
    }
    I18N.setLanguage('en');
    // Each page's English fallbacks are the English texts.
    for (const key of verifyKeys) expect(INJECT).toContain(key + ': ' + JSON.stringify(english[key]).replace(/"/g, "'"));
    for (const key of fido2Keys) expect(FIDO2).toContain(key + ': ' + JSON.stringify(english[key]).replace(/"/g, "'"));
  });

  it('the background answers with each text in the user\'s language, for every sign-in, and for the page that asks', async () => {
    const at = BACKGROUND.indexOf("case 'VERIFY_PAGE_TEXTS':");
    const handler = BACKGROUND.slice(BACKGROUND.indexOf('_userTexts(', at), BACKGROUND.indexOf('return true;', at));
    const body = ['_userText', '_userTexts'].map((n) => lift(BACKGROUND, n)).join('\n')
      + '\nconst VERIFY_PAGE_TEXT_KEYS = ' + JSON.stringify(keyList('VERIFY_PAGE_TEXT_KEYS')) + ';'
      + '\nconst FIDO2_PAGE_TEXT_KEYS = ' + JSON.stringify(keyList('FIDO2_PAGE_TEXT_KEYS')) + ';'
      + '\nreturn (message) => new Promise((sendResponse) => { ' + handler + ' });';
    let lang = 'en';
    const answer = new Function('ProtonI18n', 'getSettings', body)(
      { getLanguage: () => lang, setLanguage: (l) => { lang = l; }, t: (k) => lang + ':' + k }, async () => ({ language: 'de' }));
    const expected = (name) => Object.fromEntries(keyList(name).map((k) => [k, 'de:' + k]));
    expect(await answer({ type: 'VERIFY_PAGE_TEXTS' })).toEqual({ texts: expected('VERIFY_PAGE_TEXT_KEYS') });
    expect(await answer({ type: 'VERIFY_PAGE_TEXTS', page: 'fido2' })).toEqual({ texts: expected('FIDO2_PAGE_TEXT_KEYS') });
    expect(lang).toBe('en'); // the background keeps its own language
    expect(BACKGROUND).toMatch(/'CANCEL_PENDING_AUTH', 'CLOSE_THIS_TAB', 'CAPTCHA_KEEPALIVE', 'VERIFY_PAGE_TEXTS',/);
  });
});

describe('the security-key tab in the user\'s language', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const F = {
    securityKeyVerification: 'F-title', fido2TouchToSignIn: 'F-touch', fido2TryAgain: 'F-again', fido2Close: 'F-close',
    fido2NoConnection: 'F-no-connection', fido2NoChallenge: 'F-no-challenge', fido2CancelledOrTimedOut: 'F-cancelled',
    fido2KeyNotRegistered: 'F-not-registered', fido2UnknownError: 'F-unknown', fido2NoCredential: 'F-no-credential',
    verifying: 'F-verifying', fido2Failed: 'F-failed', fido2ContinueInNewTab: 'F-continue',
    fido2MailboxPasswordNext: 'F-mailbox', fido2SignedIn: 'F-signed-in',
  };
  const b64 = (s) => Buffer.from(s).toString('base64');
  const KEY = { rawIdB64: b64('id'), clientDataJSONB64: b64('{}'), authenticatorDataB64: b64('a'), signatureB64: b64('s') };
  const OPTIONS = { AuthenticationOptions: { publicKey: { challenge: [1, 2, 3], rpId: 'proton.me', allowCredentials: [] } } };
  const open = [];
  afterEach(() => { while (open.length) open.pop().close(); });

  /** The page with its background's answers (a function is called): Chrome's way (an overlay, as in
   *  tests/session-limit.test.js), or `firefox`'s (the whole page taken over). `textsFirst`: the texts answer
   *  before Proton's <body> arrives. */
  async function fido2Page({ texts = { texts: F }, options = OPTIONS, webauthn = KEY, complete = { success: true },
    firefox = false, textsFirst = false } = {}) {
    const dom = new JSDOM('<!DOCTYPE html><html><head><title>Proton Account</title></head><body></body></html>',
      { url: 'https://account.proton.me/login#ext-fido2', runScripts: 'outside-only' });
    const w = dom.window;
    open.push(w);
    if (firefox) {
      // What tells the page it runs in Firefox; the key prompt itself is not under test here.
      w.cloneInto = (o) => o;
      w.wrappedJSObject = w;
      w.stop = () => {};
    }
    const sent = [];
    const reply = (x) => (typeof x === 'function' ? x() : x);
    w.browser = {
      runtime: {
        sendMessage: async (m) => {
          sent.push(m);
          if (m.type === 'VERIFY_PAGE_TEXTS') return reply(texts);
          if (m.type === 'GET_FIDO2_OPTIONS') return reply(options);
          if (m.type === 'FIDO2_PAGE_WEBAUTHN') return reply(webauthn);
          if (m.type === 'FIDO2_COMPLETE') return reply(complete);
          return undefined;
        },
      },
    };
    // As at document_start: no <body> yet; the page takeover runs when it appears.
    w.document.documentElement.removeChild(w.document.body);
    w.eval(FIDO2);
    if (textsFirst) for (let i = 0; i < 4; i++) await tick();
    w.document.documentElement.appendChild(w.document.createElement('body'));
    for (let i = 0; i < 8; i++) await tick();
    const $ = (id) => w.document.getElementById(id);
    const shown = (id) => !!$(id) && !$(id).classList.contains('hidden');
    return { w, sent, $, status: () => $('status').textContent, retry: () => shown('btn-retry') };
  }

  it('asks for its own texts and shows them: the tab\'s title, the heading, the buttons, the status', async () => {
    const p = await fido2Page();
    expect(p.sent.filter((m) => m.type === 'VERIFY_PAGE_TEXTS')).toEqual([{ type: 'VERIFY_PAGE_TEXTS', page: 'fido2' }]);
    expect(p.w.document.title).toBe('F-title');
    expect(p.$('fido2-title').textContent).toBe('F-title');
    expect(p.$('btn-retry').textContent).toBe('F-again');
    expect(p.$('btn-close').textContent).toBe('F-close');
    expect(p.status()).toBe('F-signed-in');
  });

  it('a status shown before the texts arrive is shown again in the user\'s language', async () => {
    let answer;
    const p = await fido2Page({ texts: () => new Promise((r) => { answer = r; }), options: () => new Promise(() => {}) });
    expect(p.status()).toBe('Touch your security key to sign in…');
    expect(p.w.document.title).toBe('Security Key Verification');
    answer({ texts: F });
    await tick();
    expect(p.status()).toBe('F-touch');
    expect(p.w.document.title).toBe('F-title');
  });

  it('its errors, each in the user\'s language, a detail after its colon', async () => {
    const cases = [
      [{ options: null }, 'F-no-challenge'],
      [{ options: () => { throw new Error('gone'); } }, 'F-no-connection'],
      [{ webauthn: { error: 'x', errorName: 'NotAllowedError' } }, 'F-cancelled'],
      [{ webauthn: { error: 'x', errorName: 'InvalidStateError' } }, 'F-not-registered'],
      [{ webauthn: { error: 'Not allowed here', errorName: 'SecurityError' } }, 'SecurityError: Not allowed here'],
      [{ complete: { error: 'Incorrect code' } }, 'F-failed: Incorrect code'],
      [{ complete: () => { throw new Error('Receiving end does not exist.'); } }, 'F-failed: Receiving end does not exist.'],
      [{ complete: { error: 'SESSION_LIMIT_REACHED', errorText: 'Made-up translated text' } }, 'Made-up translated text'],
    ];
    for (const [answers, text] of cases) {
      const p = await fido2Page(answers);
      expect(p.status(), JSON.stringify(answers)).toBe(text);
    }
  });

  it('its successes: signed in, the mailbox password next, the verification tab next', async () => {
    expect((await fido2Page({ complete: { success: true } })).status()).toBe('F-signed-in');
    expect((await fido2Page({ complete: { needsMailboxPassword: true } })).status()).toBe('F-mailbox');
    expect((await fido2Page({ complete: { needsVerification: true } })).status()).toBe('F-continue');
    expect((await fido2Page({ complete: { needsVerification: true, text: 'Made-up' } })).status()).toBe('Made-up');
  });

  it('on Firefox, which takes over the whole page, the tab keeps its title when the texts come first, or never', async () => {
    for (const textsFirst of [true, false]) {
      expect((await fido2Page({ firefox: true, textsFirst })).w.document.title, String(textsFirst)).toBe('F-title');
    }
    expect((await fido2Page({ firefox: true, texts: null })).w.document.title).toBe('Security Key Verification');
    // Chrome's overlay leaves Proton's <head> alone.
    expect((await fido2Page({ textsFirst: true })).w.document.title).toBe('F-title');
  });

  it('on Chrome, where Proton\'s page runs on under the card and sets its own title, the tab keeps ours', async () => {
    for (const [opts, title] of [[{ textsFirst: true }, 'F-title'], [{}, 'F-title'], [{ texts: null }, 'Security Key Verification']]) {
      const p = await fido2Page(opts);
      p.w.document.title = 'Proton Account: Sign-in'; // what Proton's sign-in page does when it renders
      await tick();
      expect(p.w.document.title, JSON.stringify(opts)).toBe(title);
      const titles = p.w.document.head.querySelectorAll('title');
      expect(titles.length).toBe(1);
    }
  });

  it('a title with spaces the tab collapses settles at once (the reset compares what the tab reads back)', async () => {
    const p = await fido2Page({ texts: { texts: { ...F, securityKeyVerification: ' F  title ' } } });
    let changes = 0;
    new p.w.MutationObserver(() => { changes++; })
      .observe(p.w.document.head, { childList: true, subtree: true, characterData: true });
    p.w.document.title = 'Proton Account: Sign-in';
    for (let i = 0; i < 3; i++) await tick();
    expect(p.w.document.title).toBe('F title');
    expect(changes).toBeLessThan(5); // Proton's write and one reset, not one reset after another
  });

  it('without an answer, English stays', async () => {
    const p = await fido2Page({ texts: null, complete: { error: 'Incorrect code' } });
    expect(p.w.document.title).toBe('Security Key Verification');
    expect(p.$('btn-retry').textContent).toBe('Try again');
    expect(p.status()).toBe('Security key verification failed: Incorrect code');
    expect(p.retry()).toBe(true);
  });
});

// ------------------------------------------------------------------ the popup and the security-key page

describe('the steps that hand over to the verification tab', () => {
  it('the popup\'s 2FA and mailbox-password forms step aside for it', () => {
    for (const name of ['handle2FASubmit', 'handleMailboxPasswordSubmit']) {
      expect(lift(POPUP, name), name).toMatch(/if \(result\.needsVerification\) \{[^}]*_handOffToVerificationTab\(\);\s*return;\s*\}/);
    }
  });

  it('the security-key page says to continue in the new tab, and closes without reopening the popup', () => {
    expect(FIDO2).toMatch(/if \(result && result\.needsVerification\) \{/);
    // The background's text in the user's language, the page's own without one.
    expect(FIDO2).toMatch(/if \(typeof result\.text === 'string' && result\.text\) say\(null, 'success', result\.text\);\s*else say\('fido2ContinueInNewTab', 'success'\);/);
    expect(FIDO2).toContain("browser.runtime.sendMessage({ type: 'CLOSE_THIS_TAB', reopenPopup: false })");
  });
});
