/**
 * Tests for ProtonDiag: the persistent auth/session diagnostic ring buffer.
 *
 * It's a dependency-light browser IIFE (storage.local + debugLog); eval it with
 * an in-memory storage stub and grab the global.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// The background loads lib/log-safe.js before diag.js (manifest.json); the
// tests do the same unless a case checks what happens without it.
function load({ withLogSafe = true } = {}) {
  const store = {};
  globalThis.browser = {
    storage: {
      local: {
        get: async (k) => (k in store ? { [k]: store[k] } : {}),
        set: async (obj) => { Object.assign(store, obj); },
      },
    },
  };
  globalThis.debugLog = () => {};
  if (withLogSafe) {
    const logSafe = readFileSync(join(__dirname, '..', 'lib', 'log-safe.js'), 'utf-8');
    globalThis.ProtonLogSafe = new Function(logSafe + '\nreturn ProtonLogSafe;')();
  } else {
    delete globalThis.ProtonLogSafe;
  }
  const code = readFileSync(join(__dirname, '..', 'background', 'diag.js'), 'utf-8');
  const Diag = new Function(code + '\nreturn ProtonDiag;')();
  return { Diag, store };
}

// Made up in our own words; the token is fake.
const FAKE_TOKEN = 'zzTESTtoken0000aaaa1111bbbb2222cccc';
const SESSION_LIMIT_TEXT = 'Too many devices are signed in to this test account. ' +
  '<a href="https://account.example.test/sign-out-everywhere#selector=' + FAKE_TOKEN + '">' +
  'Sign out of every device</a>';
const PROSE = 'Too many devices are signed in to this test account. Sign out of every device';

describe('ProtonDiag.fp', () => {
  it('fingerprints a token as last-6 + length without exposing it', () => {
    const { Diag } = load();
    expect(Diag.fp('abcdef0123456789')).toBe('456789/16');
    expect(Diag.fp(null)).toBe('none');
    expect(Diag.fp('')).toBe('none');
  });

  it('changes when the token rotates (so a lost-write is visible)', () => {
    const { Diag } = load();
    expect(Diag.fp('tokenAAAAAA')).not.toBe(Diag.fp('tokenBBBBBB'));
  });
});

describe('ProtonDiag.record / getAll / clear', () => {
  it('persists structured events with a timestamp and the given fields', async () => {
    const { Diag, store } = load();
    await Diag.record('refresh.ok', { email: 'a@b.c', rotated: true });
    const log = await Diag.getAll();
    expect(log).toHaveLength(1);
    expect(log[0].event).toBe('refresh.ok');
    expect(log[0].email).toBe('a@b.c');
    expect(log[0].rotated).toBe(true);
    expect(typeof log[0].t).toBe('string');
    // It actually lives in storage.local (survives SW death / restart).
    expect(store._authDiag).toHaveLength(1);
  });

  it('preserves order across serialized concurrent writes', async () => {
    const { Diag } = load();
    await Promise.all([
      Diag.record('a'), Diag.record('b'), Diag.record('c'),
    ]);
    const log = await Diag.getAll();
    expect(log.map((e) => e.event)).toEqual(['a', 'b', 'c']);
  });

  it('caps the ring buffer, dropping the oldest entries', async () => {
    const { Diag } = load();
    for (let i = 0; i < 5005; i++) await Diag.record('e', { i });
    const log = await Diag.getAll();
    expect(log).toHaveLength(5000);
    // oldest 5 dropped → first surviving entry is i=5
    expect(log[0].i).toBe(5);
    expect(log[log.length - 1].i).toBe(5004);
  });

  it('clear() empties the log', async () => {
    const { Diag } = load();
    await Diag.record('x');
    await Diag.clear();
    expect(await Diag.getAll()).toEqual([]);
  });
});

describe('ProtonDiag.capture (debug-mode console mirroring)', () => {
  it('appends a console line as a log.<level> entry, msg kept last', async () => {
    const { Diag, store } = load();
    await Diag.capture('warn', 'something failed: x y', 'popup');
    const log = await Diag.getAll();
    expect(log).toHaveLength(1);
    expect(log[0].event).toBe('log.warn');
    expect(log[0].ctx).toBe('popup');
    expect(log[0].msg).toBe('something failed: x y');
    // msg must be the LAST key so spaces in it don't break the key=value export.
    const keys = Object.keys(log[0]);
    expect(keys[keys.length - 1]).toBe('msg');
    expect(store._authDiag).toHaveLength(1);
  });

  it('omits ctx for background-origin captures', async () => {
    const { Diag } = load();
    await Diag.capture('debug', 'hello');
    const log = await Diag.getAll();
    expect(log[0].event).toBe('log.debug');
    expect('ctx' in log[0]).toBe(false);
    expect(log[0].msg).toBe('hello');
  });

  it('shares the ring buffer + cap with record()', async () => {
    const { Diag } = load();
    await Diag.record('refresh.ok', { email: 'a@b.c' });
    await Diag.capture('error', 'boom');
    const log = await Diag.getAll();
    expect(log.map((e) => e.event)).toEqual(['refresh.ok', 'log.error']);
  });
});

describe('ProtonDiag: Proton error text is cleaned before it is stored', () => {
  it('record() keeps the prose of an error field and drops the link with its token', async () => {
    const { Diag, store } = load();
    await Diag.record('refresh.fail', { email: 'user@example.com', message: SESSION_LIMIT_TEXT, status: 401 });
    const [entry] = await Diag.getAll();
    expect(entry.message).toBe(PROSE);
    // Other fields stay as given: the account's own address, numbers.
    expect(entry.email).toBe('user@example.com');
    expect(entry.status).toBe(401);
    const raw = JSON.stringify(store._authDiag);
    expect(raw).not.toContain(FAKE_TOKEN);
    expect(raw).not.toContain('href');
    expect(raw).not.toContain('example.test');
  });

  it('record() redacts token-named keys of an error Details object and caps it', async () => {
    const { Diag } = load();
    await Diag.record('api.fail', {
      apiCode: 9001, apiError: 'Human verification required',
      apiDetails: { HumanVerificationToken: 'shortTok', HumanVerificationMethods: ['captcha'], Pad: 'p'.repeat(400) },
    });
    const [entry] = await Diag.getAll();
    expect(entry.apiCode).toBe(9001);
    expect(entry.apiError).toBe('Human verification required');
    expect(entry.apiDetails).not.toContain('shortTok');
    expect(entry.apiDetails).toContain('HumanVerificationMethods');
    expect(entry.apiDetails.length).toBeLessThanOrEqual(300);
  });

  it('capture() drops links and markup from a console line but keeps addresses', async () => {
    const { Diag, store } = load();
    await Diag.capture('error', '[ProtonMailChecker] Add account failed: ' + SESSION_LIMIT_TEXT + ' for user@example.com');
    const [entry] = await Diag.getAll();
    expect(entry.msg).toBe('[ProtonMailChecker] Add account failed: ' + PROSE + ' for user@example.com');
    expect(JSON.stringify(store._authDiag)).not.toContain(FAKE_TOKEN);
  });

  it('without the cleaner, text is dropped rather than stored raw; numbers stay', async () => {
    const { Diag, store } = load({ withLogSafe: false });
    await Diag.record('refresh.fail', { message: SESSION_LIMIT_TEXT, status: 401, rotated: false });
    await Diag.capture('error', SESSION_LIMIT_TEXT);
    const [rec, cap] = await Diag.getAll();
    expect(rec.message).toBe('');
    expect(rec.status).toBe(401);
    expect(rec.rotated).toBe(false);
    expect(cap.msg).toBe('');
    expect(JSON.stringify(store._authDiag)).not.toContain(FAKE_TOKEN);
  });

  it('without the cleaner, only error fields are dropped; the session history stays', async () => {
    const { Diag } = load({ withLogSafe: false });
    await Diag.record('refresh.ok', { email: 'user@example.com', trigger: 'proactive', rotated: true, oldRefreshFp: 'test01/32' });
    const [entry] = await Diag.getAll();
    expect(entry).toMatchObject({ email: 'user@example.com', trigger: 'proactive', rotated: true, oldRefreshFp: 'test01/32' });
  });

  it('its fallback list of error fields matches lib/log-safe.js', () => {
    const { Diag } = load();
    expect([...Diag.FALLBACK_ERROR_FIELDS].sort()).toEqual(Object.keys(globalThis.ProtonLogSafe.ERROR_FIELDS).sort());
  });

  it('cleans the entries stored before the cleaner existed, once', async () => {
    const { Diag, store } = load();
    store._authDiag = [
      { t: 't1', event: 'refresh.fail', email: 'user@example.com', status: 401, message: SESSION_LIMIT_TEXT },
      { t: 't2', event: 'send.fail', apiCode: 9001, apiDetails: '{"HumanVerificationToken":"shortTok","HumanVerificationMethods":["captcha"]}' },
      { t: 't3', event: 'log.warn', msg: 'Add account failed: ' + SESSION_LIMIT_TEXT + ' for user@example.com' },
      { t: 't4', event: 'send', from: 'mail+<7>@example.com', pkgs: '1:1,4:1' },
    ];
    await Diag.record('refresh.ok', { email: 'user@example.com' });
    const log = await Diag.getAll();
    expect(log).toHaveLength(5);
    expect(log[0]).toEqual({ t: 't1', event: 'refresh.fail', email: 'user@example.com', status: 401, message: PROSE });
    expect(log[1].apiDetails).not.toContain('shortTok');
    expect(log[1].apiCode).toBe(9001);
    expect(log[2].msg).toBe('Add account failed: ' + PROSE + ' for user@example.com');
    expect(log[3]).toEqual({ t: 't4', event: 'send', from: 'mail+<7>@example.com', pkgs: '1:1,4:1' });
    expect(store._authDiagCleaned).toBe(1);
    expect(JSON.stringify(store._authDiag)).not.toContain(FAKE_TOKEN);
  });

  it('does not rewrite the whole log again once it was cleaned', async () => {
    const { Diag, store } = load();
    store._authDiagCleaned = 1;
    const raw = { t: 't1', event: 'refresh.fail', message: SESSION_LIMIT_TEXT };
    store._authDiag = [raw];
    await Diag.record('refresh.ok', {});
    const log = await Diag.getAll();
    expect(log[0].message).toBe(SESSION_LIMIT_TEXT);
  });

  it('a cleaner that throws never breaks record()', async () => {
    const { Diag } = load();
    globalThis.ProtonLogSafe = { field: () => { throw new Error('boom'); }, text: () => { throw new Error('boom'); } };
    await expect(Diag.record('refresh.fail', { message: SESSION_LIMIT_TEXT, status: 401 })).resolves.toBeUndefined();
    await Diag.capture('warn', SESSION_LIMIT_TEXT);
    const [rec, cap] = await Diag.getAll();
    expect(rec.message).toBe('');
    expect(rec.status).toBe(401);
    expect(cap.msg).toBe('');
  });
});
