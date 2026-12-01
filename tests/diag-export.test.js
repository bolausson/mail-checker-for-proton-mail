/**
 * The diagnostic-log export (options page) and the sign-in console lines
 * (background) must not pass on Proton's raw error text, whose link can carry a
 * token. Entries stored before the background started cleaning still sit in
 * storage, so the export cleans every value once more.
 *
 * The sample is made up in our own words; its token is fake.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const read = (p) => readFileSync(join(__dirname, '..', p), 'utf-8');
const LOG_SAFE = new Function(read('lib/log-safe.js') + '\nreturn ProtonLogSafe;')();

// Lift a function declaration out of a source file.
function lift(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start === -1) throw new Error('not found: ' + name);
  let i = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

const exportLineWith = (logSafe) =>
  new Function('ProtonLogSafe', lift(read('options/options.js'), '_diagExportLine') + '\nreturn _diagExportLine;')(logSafe);
const signInLogWith = (logSafe) =>
  new Function('ProtonLogSafe', lift(read('background/background.js'), '_signInErrorForLog') + '\nreturn _signInErrorForLog;')(logSafe);

const FAKE_TOKEN = 'zzTESTtoken0000aaaa1111bbbb2222cccc';
const SESSION_LIMIT_TEXT = 'Too many devices are signed in to this test account. ' +
  '<a href="https://account.example.test/sign-out-everywhere#selector=' + FAKE_TOKEN + '">' +
  'Sign out of every device</a>';
const PROSE = 'Too many devices are signed in to this test account. Sign out of every device';

describe('diagnostic export', () => {
  const exportLine = exportLineWith(LOG_SAFE);

  it('cleans an entry stored raw before this change, and keeps it on one line', () => {
    const forged = SESSION_LIMIT_TEXT + '\n2026-11-27T10:00:01.000Z  refresh.ok  rotated=true';
    const line = exportLine({ t: '2026-11-27T10:00:00.000Z', event: 'refresh.fail', email: 'user@example.com', status: 401, message: forged });
    expect(line).not.toContain(FAKE_TOKEN);
    expect(line).not.toContain('href');
    expect(line).not.toContain('\n');
    expect(line.startsWith('2026-11-27T10:00:00.000Z  refresh.fail  email=user@example.com status=401 message=' + PROSE)).toBe(true);
  });

  it('renders ordinary entries exactly as before', () => {
    expect(exportLine({ t: '2026-11-20T10:00:00.000Z', event: 'refresh.ok', email: 'user@example.com', trigger: 'proactive', rotated: true, oldRefreshFp: 'test01/32' }))
      .toBe('2026-11-20T10:00:00.000Z  refresh.ok  email=user@example.com trigger=proactive rotated=true oldRefreshFp=test01/32');
    expect(exportLine({ t: '2026-11-21T10:00:01.000Z', event: 'api', method: 'GET', path: 'mail/v4/messages/TESTmsgIDmadeUp', status: 200 }))
      .toBe('2026-11-21T10:00:01.000Z  api  method=GET path=mail/v4/messages/TESTmsgIDmadeUp status=200');
    expect(exportLine({ t: '2026-11-21T10:00:02.000Z', event: 'log.debug', msg: '[ProtonAIAssistant] capability ok mode server' }))
      .toBe('2026-11-21T10:00:02.000Z  log.debug  msg=[ProtonAIAssistant] capability ok mode server');
  });

  it('cleans a stored console line but keeps its addresses', () => {
    const line = exportLine({ t: 't', event: 'log.error', msg: 'Add account failed: ' + SESSION_LIMIT_TEXT + ' for user@example.com' });
    expect(line).toBe('t  log.error  msg=Add account failed: ' + PROSE + ' for user@example.com');
  });

  it('without the cleaner, leaves text values out and keeps the time, the event and numbers', () => {
    const line = exportLineWith(undefined)({ t: 't', event: 'refresh.fail', message: SESSION_LIMIT_TEXT, status: 401 });
    expect(line).not.toContain(FAKE_TOKEN);
    expect(line).toBe('t  refresh.fail  message= status=401');
  });

  it('keeps the +alias sender marker of a send record intact', () => {
    expect(exportLine({ t: 't', event: 'send', email: 'user@example.com', from: 'mail+<7>@example.com', keySrc: 'aliasBase', pkgs: '1:1,4:1' }))
      .toBe('t  send  email=user@example.com from=mail+<7>@example.com keySrc=aliasBase pkgs=1:1,4:1');
  });
});

describe('sign-in console lines', () => {
  const signInLog = signInLogWith(LOG_SAFE);

  it('print the cleaned text with the code and HTTP status', () => {
    const err = Object.assign(new Error(SESSION_LIMIT_TEXT), { code: 10406, status: 422 });
    const out = signInLog(err);
    expect(out).toBe(PROSE + ' code=10406 status=422');
    expect(out).not.toContain(FAKE_TOKEN);
  });

  it('cope with a missing cleaner or a bare error', () => {
    expect(signInLogWith(undefined)(Object.assign(new Error(SESSION_LIMIT_TEXT), { code: 10406 }))).toBe(' code=10406');
    expect(signInLog(new Error('Incorrect login credentials. Please try again.'))).toBe('Incorrect login credentials. Please try again.');
    expect(signInLog(undefined)).toBe('');
  });
});
