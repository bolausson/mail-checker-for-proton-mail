/**
 * Tests for ProtonLogSafe (lib/log-safe.js): what text may reach the
 * diagnostic log, and how the extension wires it in.
 *
 * The session-limit sample below is made up in our own words and its token
 * is fake. Invisible characters are built with String.fromCharCode and never
 * written literally: a literal U+2028 inside a regex literal is a syntax error.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const read = (p) => readFileSync(join(__dirname, '..', p), 'utf-8');
const L = new Function(read('lib/log-safe.js') + '\nreturn ProtonLogSafe;')();
const ch = (c) => String.fromCharCode(c);

const FAKE_TOKEN = 'zzTESTtoken0000aaaa1111bbbb2222cccc';
const SESSION_LIMIT_TEXT = 'Too many devices are signed in to this test account. ' +
  '<a href="https://account.example.test/sign-out-everywhere#selector=' + FAKE_TOKEN + '">' +
  'Sign out of every device</a>';
const PROSE = 'Too many devices are signed in to this test account. Sign out of every device';

function expectNoTrace(out) {
  expect(out).not.toContain(FAKE_TOKEN);
  expect(out).not.toContain('href');
  expect(out).not.toContain('example.test');
  expect(out).not.toMatch(/<|>/);
}

describe('ProtonLogSafe.text: Proton error text', () => {
  it('keeps the prose of a session-limit error and drops the link with its token', () => {
    const out = L.text(SESSION_LIMIT_TEXT);
    expect(out).toBe(PROSE);
    expectNoTrace(out);
    // A captured console line loses the link too.
    const line = L.text('[ProtonMailChecker] Add account failed: ' + SESSION_LIMIT_TEXT, { mode: 'line' });
    expect(line).toBe('[ProtonMailChecker] Add account failed: ' + PROSE);
  });

  it('drops encoded and double-encoded markup the same way', () => {
    const encoded = SESSION_LIMIT_TEXT.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const twice = encoded.replace(/&/g, '&amp;');
    const numeric = SESSION_LIMIT_TEXT.replace(/</g, '&#60;').replace(/>/g, '&#x3E;');
    for (const s of [encoded, twice, numeric]) {
      const out = L.text(s);
      expect(out).toBe(PROSE);
      expectNoTrace(out);
    }
  });

  it('drops a link when the text was cut inside its tag', () => {
    for (const cut of [90, 100, 120, 140]) {
      const out = L.text(SESSION_LIMIT_TEXT.slice(0, cut));
      expectNoTrace(out);
      expect(out.startsWith('Too many devices are signed in to this test account.')).toBe(true);
    }
  });

  it('drops links that are not in a tag, with or without a scheme', () => {
    expect(L.text('Open https://account.example.test/out#t=' + FAKE_TOKEN + ' now')).toBe('Open [link] now');
    expect(L.text('Open account.example.test/out#' + FAKE_TOKEN + ' now')).toBe('Open [link] now');
  });

  it('leaves our own messages as they are', () => {
    for (const s of [
      'Mailbox password submission failed: Session expired, please sign in again',
      'Token refresh failed',
      'RECIPIENT_KEYS_UNAVAILABLE',
      'Invalid or missing message signature, please sign out and back in again',
      'HTTP 422',
    ]) {
      expect(L.text(s)).toBe(s);
      expect(L.text(s, { mode: 'line' })).toBe(s);
    }
  });
});

describe('ProtonLogSafe.text: secrets', () => {
  it('redacts the value written after a secret name', () => {
    expect(L.text('failed token=abc123 and refresh_token: zz9 and password = hunter2 end'))
      .toBe('failed token=[redacted] and refresh_token: [redacted] and password = [redacted] end');
    expect(L.text('{"accessToken":"short","Code":10013}', { mode: 'line' }))
      .toBe('{"accessToken":[redacted],"Code":10013}');
  });

  it('redacts token-named keys of an object before it becomes text', () => {
    const out = L.text({ HumanVerificationToken: 'abc', HumanVerificationMethods: ['captcha'], Title: 'Human verification' });
    expect(out).not.toContain('abc');
    expect(out).toContain('HumanVerificationMethods');
    expect(out).toContain('Human verification');
  });

  it('redacts anything shaped like a JSON Web Token, in both modes', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlX3BhcnQ';
    expect(L.text('value ' + jwt + ' here')).toBe('value [redacted] here');
    expect(L.text('value ' + jwt + ' here', { mode: 'line' })).toBe('value [redacted] here');
  });

  it('strict mode redacts long runs mixing letters and digits, even split by invisible characters', () => {
    expect(L.text('run ' + FAKE_TOKEN + ' end')).toBe('run [redacted] end');
    for (const c of [0x200b, 0x200d, 0xfeff, 0x00ad, 0x202e]) {
      const split = FAKE_TOKEN.slice(0, 10) + ch(c) + FAKE_TOKEN.slice(10);
      expect(L.text('run ' + split + ' end')).toBe('run [redacted] end');
    }
    // Long words without digits are prose, not tokens.
    expect(L.text('Pneumonoultramicroscopicsilicovolcanoconiosis')).toBe('Pneumonoultramicroscopicsilicovolcanoconiosis');
  });
});

describe('ProtonLogSafe.text: addresses, IDs and console lines', () => {
  it('strict mode masks email addresses, line mode keeps them', () => {
    expect(L.text('Address user.name+tag@example.com is invalid')).toBe('Address [email] is invalid');
    expect(L.text('Loaded user.name@example.com', { mode: 'line' })).toBe('Loaded user.name@example.com');
  });

  it('line mode keeps IDs and extension stack frames', () => {
    const id = 'TESTmsgIDmadeUp0000aaaa1111bbbb0000aaaa1111bbbb0000aaaa1111bbbb0000aaaa1111bbbb0000aaa==';
    expect(L.text('GET mail/v4/messages/' + id + ' failed', { mode: 'line' })).toBe('GET mail/v4/messages/' + id + ' failed');
    const stack = 'Error: x' + '\n' + '    at moz-extension://1234-abcd/background/accounts.js:1611:9';
    expect(L.text(stack, { mode: 'line' })).toBe('Error: x at moz-extension://1234-abcd/background/accounts.js:1611:9');
  });

  it('line mode keeps only the scheme and host of other addresses, and no credentials', () => {
    expect(L.text('GET https://mail-api.proton.me/mail/v4/messages?Page=0 failed', { mode: 'line' }))
      .toBe('GET https://mail-api.proton.me/[...] failed');
    expect(L.text('see https://user:pw@host.example.test/x', { mode: 'line' })).toBe('see https://host.example.test/[...]');
  });

  it('turns control characters and line breaks into spaces', () => {
    const s = 'first' + ch(0x2028) + 'second' + '\n' + 'third' + ch(0x07) + 'fourth';
    expect(L.text(s, { mode: 'line' })).toBe('first second third fourth');
  });
});

describe('ProtonLogSafe.text: robustness', () => {
  it('turns any input into a string and never throws', () => {
    const circular = {}; circular.self = circular;
    expect(L.text(null)).toBe('');
    expect(L.text(undefined)).toBe('');
    expect(L.text(42)).toBe('42');
    expect(L.text(false)).toBe('false');
    expect(L.text(new Error('<b>Bold</b> message'))).toBe('Bold message');
    expect(L.text(circular)).toBe('[unloggable]');
    expect(typeof L.text(Symbol('x'))).toBe('string');
    expect(typeof L.text(10n)).toBe('string');
  });

  it('cuts to the limit with an ellipsis, never splitting a surrogate pair', () => {
    expect(L.text('a'.repeat(500))).toHaveLength(200);
    expect(L.text('a'.repeat(500)).endsWith('...')).toBe(true);
    expect(L.text('a'.repeat(5000), { mode: 'line' })).toHaveLength(1500);
    expect(L.text('a'.repeat(500), { max: 50 })).toHaveLength(50);
    expect(L.text('a'.repeat(500), { max: 3 })).toHaveLength(200); // invalid: the default applies
    const emoji = String.fromCodePoint(0x1f600);
    const out = L.text('a'.repeat(195) + emoji.repeat(5), { max: 200 });
    const last = out.charCodeAt(out.length - 4);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it('is idempotent in both modes', () => {
    const samples = [
      SESSION_LIMIT_TEXT, 'failed token=abc123', 'Address a@example.com', 'run ' + FAKE_TOKEN,
      'GET https://mail-api.proton.me/mail/v4/x?y=1', 'see account.example.test/a#b', '<b>x</b> &amp;lt;y&amp;gt;',
    ];
    for (const s of samples) {
      const strict = L.text(s);
      expect(L.text(strict)).toBe(strict);
      const line = L.text(s, { mode: 'line' });
      expect(L.text(line, { mode: 'line' })).toBe(line);
    }
  });

  it('stays fast on long hostile input', () => {
    const inputs = [
      'a'.repeat(8000), 'a@'.repeat(4000), '<'.repeat(8000), 'eyJ'.repeat(2600), 'x.'.repeat(4000) + '/',
      '&amp;'.repeat(1600), 'token='.repeat(1300), 'token'.repeat(1600), '"token":"'.repeat(800), 'ab-'.repeat(2600) + '.c/',
    ];
    for (const s of inputs) {
      for (const mode of ['strict', 'line']) {
        const t0 = performance.now();
        L.text(s, { mode });
        expect(performance.now() - t0).toBeLessThan(50);
      }
    }
  });
});

describe('ProtonLogSafe.field', () => {
  it('cleans error fields strictly, each within its own limit', () => {
    expect(L.field('message', SESSION_LIMIT_TEXT, 'refresh.fail')).toBe(PROSE);
    expect(L.field('error', 'x'.repeat(400), 'send.fail')).toHaveLength(200);
    expect(L.field('apiDetails', { Token: 'abc', Hint: 'y'.repeat(400) }, 'api.fail')).toHaveLength(300);
    expect(L.field('apiDetails', { Token: 'abc' }, 'api.fail')).not.toContain('abc');
  });

  it('cleans the msg of a console line in line mode, and a msg error field strictly', () => {
    expect(L.field('msg', 'Loaded a@example.com', 'log.debug')).toBe('Loaded a@example.com');
    expect(L.field('msg', 'Upload failed for a@example.com', 'drive.file_fail')).toBe('Upload failed for [email]');
  });

  it('stores other fields as given, and cleans them only for the export', () => {
    expect(L.field('email', 'a@example.com', 'refresh.ok', false)).toBe('a@example.com');
    expect(L.field('note', 'see https://x.example.test/a#b', 'x', false)).toBe('see https://x.example.test/a#b');
    expect(L.field('note', 'see https://x.example.test/a#b', 'x', true)).toBe('see https://x.example.test/[...]');
    expect(L.field('email', 'a@example.com', 'refresh.ok', true)).toBe('a@example.com');
  });

  it('returns numbers, booleans, null and undefined as they are', () => {
    expect(L.field('status', 422, 'refresh.http_fail', true)).toBe(422);
    expect(L.field('rotated', true, 'refresh.ok', true)).toBe(true);
    expect(L.field('error', null, 'x')).toBe(null);
    expect(L.field('error', undefined, 'x')).toBe(undefined);
  });
});

describe('ProtonLogSafe.text: only real markup is removed (review findings)', () => {
  it('keeps a lone "<" that does not start a tag', () => {
    const v8 = "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON";
    expect(L.text(v8)).toBe(v8);
    expect(L.text('a < b and c > d')).toBe('a < b and c > d');
    const frame = '_resolveSenderInfo/<@moz-extension://1234/background/accounts.js:3120:30';
    expect(L.text(frame, { mode: 'line' })).toBe(frame);
  });

  it('keeps the +alias marker that ProtonSenderAlias.forLog writes', () => {
    expect(L.field('from', 'mail+<7>@example.com', 'send', true)).toBe('mail+<7>@example.com');
    expect(L.text('from=mail+<7>@example.com', { mode: 'line' })).toBe('from=mail+<7>@example.com');
  });

  it('removes a tag whose quoted attribute holds ">", and HTML comments', () => {
    expect(L.text('<a title="a>b" href="/sign-out/' + FAKE_TOKEN + '">Sign out</a>')).toBe('Sign out');
    expect(L.text("<a title='a>b' href='/x'>Sign out</a>")).toBe('Sign out');
    expect(L.text('<!-- a > ' + FAKE_TOKEN + ' -->Sign out')).toBe('Sign out');
  });
});

describe('ProtonLogSafe.text: more secret shapes (review findings)', () => {
  it('redacts a quoted value whose closing quote was cut off', () => {
    expect(L.text('{"HumanVerificationToken":"9f3kq2mz81')).toBe('{"HumanVerificationToken":[redacted]');
    expect(L.text('[X] resp {"AccessToken":"9f3kq2mz81', { mode: 'line' })).toBe('[X] resp {"AccessToken":[redacted]');
  });

  it('redacts secrets in JSON that was stringified twice, and after "=>"', () => {
    const twice = JSON.stringify(JSON.stringify({ AccessToken: 'Sk7Qx2pW' }));
    expect(L.text(twice)).not.toContain('Sk7Qx2pW');
    expect(L.text("password => 'Sk7Qx2pW' next")).toBe('password => [redacted] next');
  });

  it('knows passphrases, Authorization and Bearer, and Proton session cookies', () => {
    expect(L.text({ KeyPassphrase: 'Sk7Qx2pW', Title: 'x' })).toBe('{"KeyPassphrase":[redacted],"Title":"x"}');
    expect(L.text('Passphrase: Sk7Qx2pW')).toBe('Passphrase: [redacted]');
    expect(L.text('Authorization: Bearer Sk7Qx2pW')).not.toContain('Sk7Qx2pW');
    expect(L.text('sent Bearer Sk7Qx2pW', { mode: 'line' })).toBe('sent Bearer [redacted]');
    expect(L.text('Cookie: Session-Id=abc; AUTH-uid123=Sk7Qx2pW; REFRESH-uid123=Zz9', { mode: 'line' }))
      .toBe('Cookie: [redacted]; AUTH-uid123=[redacted]; REFRESH-uid123=[redacted]');
  });

  it('removes addresses with a port, a query right after the host, an IP host, encoded slashes or schemes', () => {
    expect(L.text('see account.proton.me:443/sign-out/Sk7Qx2pW')).toBe('see [link]');
    expect(L.text('see account.proton.me?t=Sk7Qx2pW')).toBe('see [link]');
    expect(L.text('see 10.0.0.1/x/Sk7Qx2pW')).toBe('see [link]');
    expect(L.text('https:\\/\\/account.proton.me\\/sign-out\\/Sk7Qx2pW', { mode: 'line' })).toBe('https://account.proton.me/[...]');
    expect(L.text('https%3A%2F%2Faccount.proton.me%2Fsign-out%23selector%3DSk7Qx2pW', { mode: 'line' })).toBe('[link]');
    expect(L.text('https&colon;&sol;&sol;account.proton.me&sol;sign-out&sol;Sk7Qx2pW')).toBe('[link]');
    // Stack frames and file locations are not addresses.
    expect(L.text('at foo (background/accounts.js:12:3)', { mode: 'line' })).toBe('at foo (background/accounts.js:12:3)');
  });

  it('rejoins a token split by any default-ignorable character', () => {
    for (const c of [0x034f, 0x061c, 0x180e, 0xfe0f, 0x2061]) {
      const split = FAKE_TOKEN.slice(0, 16) + ch(c) + FAKE_TOKEN.slice(16);
      expect(L.text('run ' + split + ' end')).toBe('run [redacted] end');
    }
  });
});

describe('ProtonLogSafe.text: second review findings', () => {
  it("keeps Chrome's <anonymous> stack marker", () => {
    expect(L.text('    at Array.map (<anonymous>)', { mode: 'line' })).toBe('at Array.map (anonymous)');
    expect(L.text('at Object.<anonymous> (background/x.js:1:1)', { mode: 'line' })).toBe('at Object.anonymous (background/x.js:1:1)');
    // A real tag is still removed with its link.
    expect(L.text('<a href="https://account.example.test/#' + FAKE_TOKEN + '">Sign out</a>')).toBe('Sign out');
  });

  it('redacts an Authorization header of any scheme', () => {
    expect(L.text('Authorization: Basic dXNlcjpwYXNzd29yZA== next')).toBe('Authorization: [redacted] next');
    expect(L.text('Proxy-Authorization: Token Sk7Qx2pW9', { mode: 'line' })).toBe('Proxy-Authorization: [redacted]');
  });

  it('redacts a quoted secret longer than 500 characters', () => {
    const armored = '-----BEGIN PGP MESSAGE----- ' + 'A'.repeat(560) + ' -----END PGP MESSAGE-----';
    const out = L.text('{"Token":"' + armored + '","ok":1}', { mode: 'line' });
    expect(out).toBe('{"Token":[redacted],"ok":1}');
  });

  it('strips URL user info up to the last "@"', () => {
    expect(L.text('see https://user:p@ssSk7Qx2pW9@host.example.test/x', { mode: 'line' })).toBe('see https://host.example.test/[...]');
  });

  it('leaves our reworded passphrase lines whole', () => {
    for (const s of [
      '[ProtonAccounts] Per-key passphrase restore failed; Incorrect key passphrase',
      '[CalendarDecrypt] Bootstrap: keys: 2 member passphrase count 3',
    ]) expect(L.text(s, { mode: 'line' })).toBe(s);
  });

  it('stays fast on a long run of comment openings', () => {
    for (const mode of ['strict', 'line']) {
      const t0 = performance.now();
      L.text('<!--'.repeat(2000), { mode });
      expect(performance.now() - t0).toBeLessThan(50);
    }
  });
});

describe('ProtonLogSafe.json and errorLine', () => {
  it('json() replaces the value of every secret-named key, nested ones too', () => {
    expect(L.json({ AccessToken: { Value: 'Sk7Qx2pW' }, Tokens: ['a'], ok: 1 }))
      .toBe('{"AccessToken":"[redacted]","Tokens":"[redacted]","ok":1}');
    const circular = {}; circular.self = circular;
    expect(L.json(circular)).toBe('[unloggable]');
    expect(L.json(undefined)).toBe('undefined');
  });

  it('errorLine() gives the cleaned message, the code and the HTTP status', () => {
    const err = Object.assign(new Error(SESSION_LIMIT_TEXT), { code: 10406, status: 422 });
    expect(L.errorLine(err)).toBe(PROSE + ' code=10406 status=422');
    expect(L.errorLine(new Error('Token refresh failed'))).toBe('Token refresh failed');
    expect(L.errorLine(undefined)).toBe('');
  });
});

describe('wiring: the call sites outside diag.js', () => {
  // Lift a function body by name so the checks look at the right place.
  function body(src, name) {
    const start = src.indexOf('function ' + name + '(');
    if (start === -1) throw new Error('not found: ' + name);
    let i = src.indexOf('{', src.indexOf(')', start));
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces: ' + name);
  }
  const CONSTANTS = read('background/constants.js');
  const ACCOUNTS = read('background/accounts.js');
  const AUTH = read('background/auth.js');
  const BACKGROUND = read('background/background.js');
  const POPUP = read('popup/popup.js');

  it('console capture formats objects with the cleaner and only cuts before capture', () => {
    expect(body(CONSTANTS, '_fmtDiagArg')).toContain('ProtonLogSafe.json(a)');
    const capture = body(CONSTANTS, '_captureToDiag');
    expect(capture).toContain('.slice(0, 4096)');
    expect(capture).not.toMatch(/replace\(\/\\s\+\/g/);
    expect(POPUP).toContain("typeof ProtonLogSafe !== 'undefined' ? ProtonLogSafe.json(a)");
    expect(POPUP).toContain("args.map(fmt).join(' ').slice(0, 4096)");
    expect(BACKGROUND).toContain("String(message.msg).slice(0, 4096), 'popup'");
  });

  it('API error text and Details reach ProtonDiag.record raw, for it to clean', () => {
    const api = body(ACCOUNTS, '_recordApiCall');
    expect(api).toContain('fields.apiError = String(errorBody.Error);');
    expect(api).toContain('fields.apiDetails = errorBody.Details;');
    expect(body(ACCOUNTS, '_recordSendDiag')).toContain('fields.apiDetails = err.details;');
  });

  it('sign-in errors print cleaned, with code and status', () => {
    expect(body(AUTH, '_apiError')).toContain('err.status = status;');
    expect(AUTH).not.toContain("'Error:', body.Error");
    // Add account, verified sign-in, security key, 2FA, mailbox password.
    expect(BACKGROUND.match(/console\.error\('\[ProtonMailChecker\] [^']*failed:', _signInErrorForLog\(err\)\)/g) || []).toHaveLength(5);
    for (const label of ['Could not fetch email:', 'Key unlock failed:', 'Mailbox password submission failed:', 'Phishing report API call failed:']) {
      expect(ACCOUNTS).toMatch(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "', _errForLog\\("));
    }
  });

  it('the export cleans every entry, and lint knows the module', () => {
    expect(read('options/options.js')).toContain('log.map(_diagExportLine)');
    expect(read('eslint.config.js')).toContain("ProtonLogSafe: 'readonly'");
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.lint).toContain('lib/log-safe.js');
    expect(pkg.scripts['lint:fix']).toContain('lib/log-safe.js');
  });
});

describe('wiring', () => {
  it('the popup loads the cleaner before popup.js', () => {
    const html = read('popup/popup.html');
    const at = html.indexOf('../lib/log-safe.js');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(html.indexOf('src="popup.js"'));
  });

  it('the background loads the cleaner before the diagnostic log', () => {
    const scripts = JSON.parse(read('manifest.json')).background.scripts;
    expect(scripts.indexOf('lib/log-safe.js')).toBeGreaterThan(-1);
    expect(scripts.indexOf('lib/log-safe.js')).toBeLessThan(scripts.indexOf('background/diag.js'));
  });

  it('the options page loads the cleaner before options.js', () => {
    const html = read('options/options.html');
    const at = html.indexOf('../lib/log-safe.js');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(html.indexOf('src="options.js"'));
  });

  it('the source holds no literal invisible or control characters', () => {
    const src = read('lib/log-safe.js');
    expect([...src].filter((c) => c.codePointAt(0) > 126 || (c.codePointAt(0) < 32 && c !== '\n')).length).toBe(0);
  });
});
