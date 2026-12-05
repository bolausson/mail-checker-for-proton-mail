/**
 * A mailto: link clicked in Firefox opens in Mail Checker.
 *
 * Firefox lists the extension in its "Choose an application to open the
 * mailto link" dialog under its manifest protocol_handlers name and opens
 * popup/mailto.html with the link in the fragment. The background routes it
 * (OPEN_MAILTO): Mail Checker's compose window for a Pro user whose compose
 * setting is "in the popup", otherwise Proton Mail's web compose in the right
 * account. The compose window takes the link's fields once (TAKE_MAILTO) and
 * never sends by itself. Chrome's build leaves the handler out.
 *
 * House style: functions are lifted out of their source files by name and
 * run with their dependencies injected.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const BACKGROUND = read('background/background.js');
const POPUP = read('popup/popup.js');
const PAGE = read('popup/mailto.js');
const MANIFEST = JSON.parse(read('manifest.json'));
const ProtonMailto = new Function(read('lib/mailto.js') + '\nreturn ProtonMailto;')();

function lift(src, name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(src);
  if (!m) throw new Error('not found: ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', src.indexOf(')', m.index)); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}
/** The value of `const NAME = ...;` in background.js. */
const constant = (name) => new Function('return ' + new RegExp('const ' + name + ' = ([^;]+);').exec(BACKGROUND)[1])();

// --- the link ------------------------------------------------------------------

describe('reading a mailto: link', () => {
  const p = ProtonMailto.parse;

  it('takes the addresses before "?" and every to=, cc= and bcc=', () => {
    const m = p('mailto:a@example.org,b@example.org?to=c@example.org&cc=d@example.org,e@example.org&bcc=f@example.org');
    expect(m.to).toEqual(['a@example.org', 'b@example.org', 'c@example.org']);
    expect(m.cc).toEqual(['d@example.org', 'e@example.org']);
    expect(m.bcc).toEqual(['f@example.org']);
  });

  it('decodes the subject and body, keeping the body\'s line breaks', () => {
    const m = p('mailto:a@example.org?subject=Hello%20there&body=Line%201%0D%0ALine%202%0ALine%203');
    expect(m.subject).toBe('Hello there');
    expect(m.body).toBe('Line 1\nLine 2\nLine 3');
  });

  it('keeps "+" as it is: a +alias stays an address and "1+1" stays "1+1"', () => {
    const m = p('mailto:name+shop@example.org?subject=1+1%3D2&body=a+b');
    expect(m.to).toEqual(['name+shop@example.org']);
    expect(m.subject).toBe('1+1=2');
    expect(m.body).toBe('a+b');
  });

  it('reads the scheme and header names in any case', () => {
    const m = p('MAILTO:a@example.org?Subject=Hi&CC=b@example.org&BODY=x');
    expect(m.subject).toBe('Hi');
    expect(m.cc).toEqual(['b@example.org']);
    expect(m.body).toBe('x');
  });

  it('takes the address of "Name <address>" and drops the name a link supplies', () => {
    // A name from a link could show a trusted name on the chip for an address
    // the user never sees.
    const m = p('mailto:%22Your%20Bank%22%20%3Csomeone@example.net%3E,%22Doe%2C%20Jane%22%20%3Cjane@example.org%3E');
    expect(m.to).toEqual(['someone@example.net', 'jane@example.org']);
    expect(JSON.stringify(m)).not.toMatch(/Bank|Doe/);
  });

  it('refuses a recipient that is no single address', () => {
    expect(p('mailto:a@example.org%20b@example.org,c%3Cd%3E@example.org,%3C%3E').to).toEqual([]);
  });

  it('keeps the text of a broken escape instead of failing the link', () => {
    expect(p('mailto:a@example.org?subject=100%&body=%FF').subject).toBe('100%');
    expect(p('mailto:a@example.org?subject=100%&body=%FF').body).toBe('%FF');
  });

  it('a stray "%" or a broken byte leaves only itself as written; everything else is decoded', () => {
    expect(p('mailto:a@example.org?subject=Save%2050%25%20now%20100%').subject).toBe('Save 50% now 100%');
    expect(p('mailto:a@example.org?body=caf%C3%A9%20%FF%20ok%E2%82%AC%E2').body).toBe('café %FF ok€%E2');
    // Surrogates and overlong forms are no characters: kept as written.
    expect(p('mailto:a@example.org?body=%ED%A0%80x%E0%80%80y%F0%9F%98%80').body).toBe('%ED%A0%80x%E0%80%80y\u{1F600}');
  });

  it('a long run of broken bytes is quick', () => {
    const t0 = Date.now();
    p('mailto:a@example.org?body=' + '%FF'.repeat(340000));
    p('mailto:a@example.org?body=%25' + '%E0%80%80'.repeat(110000) + '%');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('every byte form that is no character is kept as written, and none of it throws', () => {
    // Overlong (C0, C1, E0 80, F0 80), surrogate (ED A0), past U+10FFFF (F4 90, F5),
    // a lone continuation byte, a lead byte cut short, and a lead followed by a
    // byte above the continuation range.
    const body = (s) => p('mailto:a@example.org?body=' + s).body;
    for (const bad of ['%C0%80', '%C1%BF', '%E0%80%80', '%ED%A0%80', '%F0%80%80%80', '%F4%90%80%80', '%F5%80%80%80', '%80', '%E2%82',
      '%C3%C3', '%E2%82%FF', '%F0%9F%98%C0']) {
      expect(body('x' + bad + 'y'), bad).toBe('x' + bad + 'y');
    }
    // The edges of each well-formed range decode (U+0080 to U+009F are C1
    // controls, which the text loses, so the two-byte range starts at U+00A0 here).
    expect(body('%C2%A0%DF%BF%E0%A0%80%ED%9F%BF%EE%80%80%F0%90%80%80%F4%8F%BF%BF'))
      .toBe(String.fromCodePoint(0xa0, 0x7ff, 0x800, 0xd7ff, 0xe000, 0x10000, 0x10ffff));
  });

  it('decodes without decodeURIComponent, so no link can make it throw', () => {
    let calls = 0;
    const Spied = new Function('decodeURIComponent', read('lib/mailto.js') + '\nreturn ProtonMailto;')(
      (s) => { calls++; return decodeURIComponent(s); });
    const m = Spied.parse('mailto:caf%C3%A9@example.org?subject=%E2%82%AC%FF&body=x%F0%9F%98%80y%');
    expect([m.to, m.subject, m.body]).toEqual([['café@example.org'], '€%FF', 'x\u{1F600}y%']);
    expect(calls).toBe(0);
  });

  it('a link made of many short broken escapes is quick: in addresses, header names and the text', () => {
    // About 1 MB, under the link cap: every piece broken, each costing an
    // exception per escape with a try-decode-first reader.
    const link = 'mailto:' + '%FFa,'.repeat(40000) + '?' + '%FF=x&'.repeat(30000)
      + 'cc=' + Array.from({ length: 99 }, (_, i) => 'u' + i + '@example.org').join(',') + ',' + 'u1@example.org,'.repeat(20000)
      + '&body=' + '%FFa'.repeat(60000) + '&subject=' + '%E2%82'.repeat(20000);
    expect(link.length).toBeLessThan(ProtonMailto.LIMITS.link);
    const t0 = Date.now();
    const m = p(link);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(m.to).toHaveLength(1); // the 40000 pieces are one address, "%FFa", once
    expect(m.cc).toHaveLength(99);
    expect(m.body).toHaveLength(ProtonMailto.LIMITS.body);
  });

  it('takes no other header: no sender, no reply target, no attachment', () => {
    const m = p('mailto:a@example.org?from=x@example.net&in-reply-to=%3Cid%3E&attach=file:///etc/passwd&X-Other=1');
    expect(Object.keys(m).sort()).toEqual(['bcc', 'body', 'cc', 'subject', 'to']);
    expect(JSON.stringify(m)).not.toMatch(/x@example\.net|passwd|<id>/);
  });

  it('keeps the first subject and joins several bodies', () => {
    const m = p('mailto:a@example.org?subject=one&subject=two&body=first&body=second');
    expect(m.subject).toBe('one');
    expect(m.body).toBe('first\nsecond');
  });

  it('removes control, direction, zero-width, byte-order and tag characters; a subject stays on one line', () => {
    const enc = (cp) => encodeURIComponent(String.fromCodePoint(cp));
    // C0, DEL, C1, Arabic letter mark, zero-width space, LRM/RLM, embeddings and
    // overrides, word joiner and invisible operators, isolates, BOM, tags.
    const bad = [0x07, 0x0b, 0x7f, 0x85, 0x9b, 0x61c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202e,
      0x2060, 0x2064, 0x2066, 0x2069, 0xfeff, 0xe0001, 0xe0041, 0xe007f];
    const mixed = bad.map((cp) => 'x' + enc(cp)).join('') + 'x';
    const m = p('mailto:a' + enc(0x202e) + '@example.org?subject=Pay%0D%0Anow' + mixed + '&body=' + mixed);
    expect(m.subject).toBe('Pay now' + 'x'.repeat(bad.length + 1));
    expect(m.body).toBe('x'.repeat(bad.length + 1));
    expect(m.to).toEqual(['a@example.org']);
  });

  it('text keeps the zero-width joiners emoji and some scripts need; addresses lose them', () => {
    const zwj = encodeURIComponent(String.fromCodePoint(0x200d));
    const zwnj = encodeURIComponent(String.fromCodePoint(0x200c));
    const m = p('mailto:a' + zwj + 'b@example.org?body=x' + zwj + 'y' + zwnj + 'z');
    expect(m.body).toBe('x' + String.fromCodePoint(0x200d) + 'y' + String.fromCodePoint(0x200c) + 'z');
    expect(m.to).toEqual(['ab@example.org']);
  });

  it('each list drops its own repeats only: an address may be in To and in CC', () => {
    const m = p('mailto:a@example.org?cc=a@example.org,A@example.org&bcc=a@example.org&cc=b@example.org');
    expect([m.to, m.cc, m.bcc]).toEqual([['a@example.org'], ['a@example.org', 'b@example.org'], ['a@example.org']]);
  });

  it('drops empty and repeated addresses and caps the lists and lengths', () => {
    expect(p('mailto:,a@example.org,,A@EXAMPLE.ORG?to=a@example.org').to).toEqual(['a@example.org']);
    const many = Array.from({ length: 150 }, (_, i) => 'u' + i + '@example.org').join(',');
    expect(p('mailto:' + many).to).toHaveLength(ProtonMailto.LIMITS.recipients);
    expect(p('mailto:a@example.org?body=' + 'x'.repeat(200000)).body).toHaveLength(ProtonMailto.LIMITS.body);
    expect(p('mailto:a@example.org?subject=' + 'x'.repeat(5000)).subject).toHaveLength(ProtonMailto.LIMITS.subject);
    expect(p('mailto:' + 'a'.repeat(400) + '@example.org').to).toEqual([]);
  });

  it('reads a huge or hostile link quickly', () => {
    const t0 = Date.now();
    // Over the length cap: cut, and its one huge part refused.
    p('mailto:' + 'a'.repeat(5000000) + '@example.org');
    // Under both caps, every piece read: runs of "<" and of spaces around one.
    const link = 'mailto:x@example.org?cc=' + ('<'.repeat(3000) + ' ,').repeat(150) + '&to=' + (' '.repeat(3000) + '<a>,').repeat(150);
    expect(link.length).toBeLessThan(ProtonMailto.LIMITS.link);
    expect(p(link).to).toEqual(['x@example.org', 'a']);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('a link of recipients with long runs of spaces inside them is quick', () => {
    // The shape that cost seconds with a backtracking "Name <address>" pattern
    // (round 1 of the review): both caps let it through, so every part is read.
    const link = 'mailto:' + ('a' + ' '.repeat(4000) + 'b,').repeat(250);
    expect(link.length).toBeLessThan(ProtonMailto.LIMITS.link);
    const t0 = Date.now();
    const m = p(link);
    expect(Date.now() - t0).toBeLessThan(250);
    expect(m.to).toEqual([]);
    const encoded = 'mailto:' + ('a' + '%20'.repeat(1300) + 'b,').repeat(250);
    expect(p(encoded).to).toEqual([]);
  });

  it('is an empty mail for "mailto:" and nothing at all for another scheme', () => {
    expect(p('mailto:')).toEqual({ to: [], cc: [], bcc: [], subject: '', body: '' });
    expect(p('https://example.org/')).toBeNull();
    expect(p('')).toBeNull();
    expect(p(undefined)).toBeNull();
  });

  it('ignores a fragment', () => {
    expect(p('mailto:a@example.org?subject=x#frag').subject).toBe('x');
  });

  it('the reader and the handler page are plain ASCII: no invisible or direction character in the source', () => {
    for (const f of ['lib/mailto.js', 'popup/mailto.js', 'popup/mailto.html']) {
      const bad = [...read(f)].filter((c) => c.codePointAt(0) > 126 || (c.codePointAt(0) < 32 && c !== '\n'));
      expect(bad, f).toEqual([]);
    }
  });
});

// --- where the link goes ---------------------------------------------------------

describe('where a clicked link opens', () => {
  const route = new Function(lift(BACKGROUND, '_mailtoRoute') + '\nreturn _mailtoRoute;')();
  const A = { id: 'a' };
  const B = { id: 'b' };
  const OUT = { id: 'out', authError: true };

  it('opens Mail Checker\'s compose for Pro with compose "in the popup", in the first signed-in account', () => {
    expect(route([OUT, A, B], true, 'popup', false, false)).toEqual({ route: 'compose', accountId: 'a' });
  });

  it('opens the web for a link clicked in a private window: compose and its draft would leave private browsing', () => {
    expect(route([A], true, 'popup', false, true)).toEqual({ route: 'web', accountId: 'a' });
  });

  it('opens Proton Mail on the web otherwise, in the slot of the first signed-in account', () => {
    expect(route([OUT, A], true, 'webui', false)).toEqual({ route: 'web', accountId: 'a' });
    expect(route([OUT, A], false, 'popup', false)).toEqual({ route: 'web', accountId: 'a' });
  });

  it('opens the web while a sign-in step waits: a new popup window would show that step, not the mail', () => {
    expect(route([A], true, 'popup', true)).toEqual({ route: 'web', accountId: 'a' });
  });

  it('opens the web when no account is signed in, in the first account or slot 0', () => {
    expect(route([OUT], true, 'popup', false)).toEqual({ route: 'web', accountId: 'out' });
    expect(route([], true, 'popup', false)).toEqual({ route: 'web', accountId: null });
    expect(route(undefined, true, 'popup', false)).toEqual({ route: 'web', accountId: null });
  });
});

/** The background's link functions as they are, over fake windows and session storage. */
function background({ premium = true, composeMode = 'popup', accounts = [{ id: 'a' }], signingIn = false } = {}) {
  const store = new Map();
  const windows = [];
  const open = new Set();
  let nextId = 100;
  const env = {
    ProtonMailto,
    MAILTO_JOB_TTL_MS: constant('MAILTO_JOB_TTL_MS'),
    MAILTO_JOB_PREFIX: constant('MAILTO_JOB_PREFIX'),
    MAILTO_WINDOW_KEY: constant('MAILTO_WINDOW_KEY'),
    getSettings: async () => ({ composeMode, popupWidth: 420, popupHeight: 540 }),
    ProtonAccounts: {
      getAccounts: () => accounts,
      hasPending2FA: () => signingIn,
      hasPendingMailboxPassword: () => false,
      getComposeUrl: (id, link) => 'https://mail.proton.me/u/' + (id || 0) + '/inbox#mailto=' + (link ? encodeURIComponent(link) : 'mailto:'),
    },
    ProtonPremium: { isPremium: () => premium },
    crypto: globalThis.crypto,
    Date: { now: () => clock.now },
    browser: {
      runtime: { getURL: (p) => 'moz-extension://id/' + p },
      windows: {
        create: async (o) => { const id = nextId++; windows.push(o); open.add(id); return { id }; },
        get: async (id) => { if (!open.has(id)) throw new Error('No window with id: ' + id); return { id }; },
      },
      storage: { session: {
        get: async (k) => (k === null ? Object.fromEntries(store) : (store.has(k) ? { [k]: store.get(k) } : {})),
        set: async (o) => { for (const [k, v] of Object.entries(o)) store.set(k, v); },
        remove: async (k) => { for (const x of [].concat(k)) store.delete(x); },
      } },
    },
  };
  const clock = { now: 1000 };
  const names = ['_mailtoRoute', '_mailtoWindowOpen', '_openMailto', '_openMailtoInTurn', '_sweepMailtoJobs', '_takeMailto', '_releaseMailtoWindow'];
  const api = new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + 'let _mailtoTurn = Promise.resolve();\n'
    + names.map((n) => lift(BACKGROUND, n)).join('\n') + '\nreturn { ' + names.join(', ') + ' };')(env);
  return { ...api, store, windows, open, clock };
}

describe('the background hands the link to one compose window, once', () => {
  const LINK = 'mailto:a@example.org?subject=Hi&body=Hello';
  const tokenOf = (w) => /[?&]mailto=([0-9a-f]+)/.exec(w.url)[1];
  const jobs = (b) => [...b.store.keys()].filter((k) => k.startsWith('mailtoJob:')).length;

  it('opens the compose window with a one-time token, and parks the fields in memory only', async () => {
    const b = background();
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
    expect(b.windows).toHaveLength(1);
    expect(b.windows[0]).toMatchObject({ type: 'popup', width: 696, height: 760 });
    expect(b.windows[0].url).toMatch(/^moz-extension:\/\/id\/popup\/popup\.html\?standalone=1&mailto=[0-9a-f]{32}$/);
    // The link is not in the window address, only its token.
    expect(b.windows[0].url).not.toMatch(/example\.org|Hello/);
    const job = await b._takeMailto(tokenOf(b.windows[0]));
    expect(job).toEqual({ mail: ProtonMailto.parse(LINK), accountId: 'a' });
    // Once.
    expect(await b._takeMailto(tokenOf(b.windows[0]))).toBeNull();
  });

  it('one window at a time: while it is open, a further link opens on the web; once closed, a new window', async () => {
    const b = background();
    await b._openMailto(LINK);
    expect(await b._openMailto(LINK)).toEqual({ route: 'web', url: 'https://mail.proton.me/u/a/inbox#mailto=' + encodeURIComponent(LINK) });
    expect(b.windows).toHaveLength(1);
    expect(jobs(b)).toBe(1);
    b.open.clear();
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
    expect(b.windows).toHaveLength(2);
  });

  it('links arriving together take turns: one window, the other on the web', async () => {
    const b = background();
    const replies = await Promise.all([b._openMailtoInTurn(LINK), b._openMailtoInTurn(LINK), b._openMailtoInTurn(LINK)]);
    expect(replies.map((r) => r.route).sort()).toEqual(['compose', 'web', 'web']);
    expect(b.windows).toHaveLength(1);
    expect(jobs(b)).toBe(1);
  });

  it('a window whose link expired lets go of the guard, and only that window can', async () => {
    const b = background();
    await b._openMailto(LINK);
    const token = tokenOf(b.windows[0]);
    b.clock.now += constant('MAILTO_JOB_TTL_MS') + 1;
    // Another window, or the toolbar popup (no tab), cannot.
    expect(await b._takeMailto('0'.repeat(32), { tab: { windowId: 7 } })).toBeNull();
    await b._releaseMailtoWindow({});
    await b._releaseMailtoWindow(undefined);
    await b._releaseMailtoWindow({ tab: { windowId: '100' } });
    expect(b.store.get('mailtoWindow')).toBe(100);
    // The window the guard names takes its own job, stored but expired: that
    // failed pick-up lets go, so the next link opens a compose window
    // although that window stays open.
    expect(jobs(b)).toBe(1);
    expect(await b._takeMailto(token, { tab: { windowId: 100 } })).toBeNull();
    expect(b.store.has('mailtoWindow')).toBe(false);
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
  });

  it('a malformed token from the guard window lets go too, and a window done with its mail lets go by itself', async () => {
    const b = background();
    await b._openMailto(LINK);
    expect(await b._takeMailto('x', { tab: { windowId: 100 } })).toBeNull();
    expect(b.store.has('mailtoWindow')).toBe(false);
    await b._openMailto(LINK);
    expect(b.store.get('mailtoWindow')).toBe(101);
    // A good pick-up keeps it.
    expect(await b._takeMailto(tokenOf(b.windows[1]), { tab: { windowId: 101 } })).not.toBeNull();
    expect(b.store.get('mailtoWindow')).toBe(101);
    await b._releaseMailtoWindow({ tab: { windowId: 101 } });
    expect(b.store.has('mailtoWindow')).toBe(false);
  });

  it('a closed link window lets the next link open one again, and its record goes', async () => {
    const b = background();
    await b._openMailto(LINK);
    expect(b.store.get('mailtoWindow')).toBe(100);
    b.open.clear();
    expect(await b._mailtoWindowOpen()).toBe(false);
    expect(b.store.has('mailtoWindow')).toBe(false);
  });

  it('a link from a private window stays private: Proton Mail on the web in that tab, no window, nothing parked', async () => {
    const b = background();
    expect(await b._openMailtoInTurn(LINK, true)).toEqual({ route: 'web', url: 'https://mail.proton.me/u/a/inbox#mailto=' + encodeURIComponent(LINK) });
    expect(b.windows).toEqual([]);
    expect(jobs(b)).toBe(0);
  });

  it('a token is good for ten minutes, and the sweep drops only stale ones', async () => {
    const ttl = constant('MAILTO_JOB_TTL_MS');
    expect(ttl).toBe(10 * 60 * 1000);
    const b = background();
    await b._openMailto(LINK);
    const first = tokenOf(b.windows[0]);
    b.clock.now += ttl;
    expect(await b._takeMailto(first)).not.toBeNull();
    b.open.clear();
    await b._openMailto(LINK);
    b.open.clear();
    b.clock.now += ttl - 1;
    await b._openMailto(LINK);
    expect(jobs(b)).toBe(2);
    b.open.clear();
    b.clock.now += 2;
    await b._openMailto(LINK);
    expect(jobs(b)).toBe(2);
    b.clock.now += ttl + 1;
    expect(await b._takeMailto(tokenOf(b.windows[b.windows.length - 1]))).toBeNull();
  });

  it('refuses a token that is not one of ours', async () => {
    const b = background();
    for (const t of ['', 'x', '../../etc', 'G'.repeat(32), null, undefined]) expect(await b._takeMailto(t)).toBeNull();
  });

  it('sends free users, a waiting sign-in, and a link that is no mailto:, to Proton Mail on the web; no window, nothing parked', async () => {
    const free = background({ premium: false });
    expect(await free._openMailto(LINK)).toEqual({ route: 'web', url: 'https://mail.proton.me/u/a/inbox#mailto=' + encodeURIComponent(LINK) });
    const signing = background({ signingIn: true });
    expect((await signing._openMailto(LINK)).route).toBe('web');
    const bad = background();
    expect(await bad._openMailto('javascript:alert(1)')).toEqual({ route: 'web', url: 'https://mail.proton.me/u/a/inbox#mailto=mailto:' });
    for (const b of [free, signing, bad]) { expect(b.windows).toEqual([]); expect(jobs(b)).toBe(0); }
  });

  it('the handlers answer through these functions, and a link does not wait for the first fetch', () => {
    expect(BACKGROUND).toMatch(/case 'OPEN_MAILTO':\s*_openMailtoInTurn\(message\.uri, !!\(sender && sender\.tab && sender\.tab\.incognito\)\)\.then\(sendResponse,/);
    expect(BACKGROUND).toMatch(/case 'TAKE_MAILTO':\s*_takeMailto\(message\.token, sender\)\.then\(sendResponse,/);
    expect(BACKGROUND).toMatch(/case 'RELEASE_MAILTO_WINDOW':\s*_releaseMailtoWindow\(sender\)\.then\(/);
    expect(BACKGROUND).toMatch(/if \(message && message\.type === 'OPEN_MAILTO'\) \{\s*ensureInitialized\(\);\s*_loaded\.then\(\(\) => _handleMessage\(message, sender, sendResponse\)\);\s*return true;\s*\}/);
  });
});

describe('the web compose address carries the link', () => {
  it('an empty mail as before, or the clicked link encoded once', () => {
    const src = lift(read('background/url-detection.js'), 'getComposeUrl');
    const getComposeUrl = new Function('_getAccountIndex', src + '\nreturn getComposeUrl;')(() => 2);
    expect(getComposeUrl('x')).toBe('https://mail.proton.me/u/2/inbox#mailto=mailto:');
    expect(getComposeUrl('x', 'mailto:a@example.org?subject=A%20B'))
      .toBe('https://mail.proton.me/u/2/inbox#mailto=' + encodeURIComponent('mailto:a@example.org?subject=A%20B'));
    expect(getComposeUrl('x', 'javascript:alert(1)')).toBe('https://mail.proton.me/u/2/inbox#mailto=mailto:');
  });
});

// --- the handler page ------------------------------------------------------------

describe('the handler page', () => {
  const page = new Function(PAGE + '\nreturn PopupMailtoHandler;')();

  it('reads the link Firefox put in the fragment, encoded once', () => {
    expect(page.linkFrom('#' + encodeURIComponent('mailto:a@example.org?subject=A%20B')))
      .toBe('mailto:a@example.org?subject=A%20B');
    expect(page.linkFrom('#%E0%A4%A')).toBe('');
    expect(page.linkFrom('')).toBe('');
  });

  it('goes back to the page the link was on, or closes a tab opened for it', () => {
    expect(page.leave({ route: 'compose' }, 'mailto:a@example.org', 3)).toEqual({ action: 'back' });
    expect(page.leave({ route: 'compose' }, 'mailto:a@example.org', 1)).toEqual({ action: 'close' });
  });

  it('loads Proton Mail\'s web compose the background named, and nothing but Proton Mail', () => {
    const url = 'https://mail.proton.me/u/1/inbox#mailto=mailto%3Aa%40example.org';
    expect(page.leave({ route: 'web', url }, 'mailto:a@example.org', 1)).toEqual({ action: 'go', url });
    expect(page.leave({ route: 'web', url: 'https://evil.example.net/' }, 'mailto:a@example.org', 1))
      .toEqual({ action: 'go', url: 'https://mail.proton.me/u/0/inbox#mailto=' + encodeURIComponent('mailto:a@example.org') });
  });

  it('without an answer, falls back to Proton Mail\'s web compose as the handler did before', () => {
    expect(page.leave(null, 'mailto:a@example.org', 2))
      .toEqual({ action: 'go', url: 'https://mail.proton.me/u/0/inbox#mailto=' + encodeURIComponent('mailto:a@example.org') });
    expect(page.leave(null, 'javascript:x', 2)).toEqual({ action: 'go', url: 'https://mail.proton.me/u/0/inbox#mailto=mailto%3A' });
  });

  it('on the page itself: asks the background, then closes the tab it was opened in', async () => {
    const link = 'mailto:a@example.org?subject=Hi';
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>',
      { url: 'https://ext.example/popup/mailto.html#' + encodeURIComponent(link), runScripts: 'outside-only' });
    const sent = [];
    const removed = [];
    dom.window.browser = {
      runtime: { sendMessage: async (m) => { sent.push(m); return { route: 'compose' }; } },
      tabs: { getCurrent: async () => ({ id: 7 }), remove: async (id) => { removed.push(id); } },
    };
    dom.window.eval(PAGE);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([{ type: 'OPEN_MAILTO', uri: link }]);
    expect(removed).toEqual([7]);
    dom.window.close();
  });

  it('is an external script with the Chrome alias, and no text of its own', () => {
    const html = read('popup/mailto.html');
    expect(html).toMatch(/<script src="\.\.\/lib\/browser-polyfill\.js"><\/script>\s*<script src="mailto\.js"><\/script>/);
    expect(html).not.toMatch(/<script>|\son[a-z]+=/i);
    expect(html.replace(/<[^>]+>/g, '').trim()).toBe('Mail Checker for Proton Mail');
  });
});

// --- the compose window ------------------------------------------------------------

describe('the compose window opened for a link', () => {
  let dom;
  const TOKEN = 'a'.repeat(32);
  const at = (search) => { dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://ext.example/popup/popup.html' + search }); };
  beforeEach(() => at('?standalone=1&mailto=' + TOKEN));

  function chips() {
    const list = [];
    return {
      addChip: (address, name) => list.push(name ? address + ' (' + name + ')' : address),
      getChips: () => list.slice(), clearChips: () => { list.length = 0; }, setPending() {},
    };
  }
  /** The `let _linkWindow = ...;` initializer of popup.js, as written there. */
  const LINK_WINDOW_INIT = /let _linkWindow = (\(\(\) => \{[\s\S]*?\}\)\(\));/.exec(POPUP)[1];

  /**
   * The window's own functions as they are: the link pick-up, openCompose,
   * the draft restore (and its message fetch), closeCompose and the end of a
   * link window, over a fake draft slot. Stubbed: DOM helpers, the sender
   * picker, _saveDraft and _clearDraft (as the slot sees them), and
   * openPreview for a kept reply.
   * `slot`: what the draft slot holds at the start (an Error: GET_DRAFT fails).
   * `take`: answers TAKE_MAILTO instead of `job`. `message`: answers GET_MESSAGE.
   * `release`: what RELEASE_MAILTO_WINDOW does. `onClose`: what window.close() does.
   */
  function popup({ job, slot = null, confirm = true, standalone = true, take = null, message = () => ({ error: 'offline' }),
    release = () => {}, onClose = () => {}, accounts = [{ id: 'a', email: 'me@example.org' }] } = {}) {
    const doc = dom.window.document;
    const el = (tag, cls) => { const e = doc.createElement(tag); if (cls) e.className = cls; return e; };
    const store = { slot, opened: [] };
    const asked = [];
    const sent = [];
    const toasts = [];
    const closes = [];
    const pending = [];
    const env = {
      location: dom.window.location, document: doc, IS_STANDALONE: standalone, crypto: globalThis.crypto, __store: store,
      window: { history: dom.window.history, close: () => { closes.push('closed'); onClose(); } },
      // The restore's wait for the accounts list runs at once; any other timer
      // waits for fire(), with its delay noted.
      setTimeout: (f, ms) => { if (ms === 150) { f(); return 0; } closes.push('after ' + ms + ' ms'); pending.push(f); return 0; },
      browser: { runtime: { sendMessage: async (m) => {
        sent.push(m.type);
        if (m.type === 'TAKE_MAILTO') return take ? take(m.token) : job;
        if (m.type === 'GET_DRAFT') { if (store.slot instanceof Error) throw store.slot; return store.slot; }
        if (m.type === 'GET_ACCOUNTS') return accounts;
        if (m.type === 'GET_MESSAGE') return message(m);
        if (m.type === 'RELEASE_MAILTO_WINDOW') { await release(); return { ok: true }; }
        return null;
      } } },
      ProtonDialog: { confirm: async (text, opts) => { asked.push([text, opts.confirmLabel, opts.cancelLabel]); return confirm; } },
      ProtonI18n: { t: (k) => k },
      showToast: (t) => toasts.push(t),
      _toastDurationMs: (t) => 1000 + t.length,
      chipTo: chips(), chipCc: chips(), chipBcc: chips(), chipForwardTo: chips(), chipReplyCc: chips(), chipReplyBcc: chips(),
      composePanel: el('div', 'hidden'), stateAccounts: el('div', 'hidden'),
      composeCcBccRows: el('div', 'hidden'), replyCcBccRows: el('div', 'hidden'),
      composeSubject: el('input'), composeBody: el('div'), composeTo: el('input'), composeFrom: el('select'),
      replyText: el('textarea'), replyBody: el('div'),
      composeSendOpts: null, composeDriveShare: null, replySendOpts: null, replyDriveShare: null,
      _setHTML: (target, html) => { target.innerHTML = html; },
      _fillComposeSender: async () => {}, _refreshComposeScribe: () => {}, _showSavedAt: () => {}, _historyFor: () => null, _forgetEditorUndo: () => {},
      _renderComposeAttachments: () => {}, _renderReplyAttachments: () => {}, _updateReplyModeUI: () => {},
      _resolveDraftCidImages: () => {}, _wantReplyFrom: () => {}, console,
    };
    const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + 'let _linkWindow = ' + LINK_WINDOW_INIT + ';\n'
      + "let _composeAccountId = null, _composeAttachments = [], _draftId = '', _composeSenderWant = '', _composeSenderReady = null,"
      + " _composeAccountCount = 0, _restoringDraft = false, _selectedMsg = null, _replyMode = 'reply', _replyEditorOpen = false,"
      + ' _replyAttachments = [], _undoCallback = null, _openSeq = 0;\n'
      + 'let _savedState = { accounts: ' + JSON.stringify(accounts) + ', messages: [] };\n'
      // The slot as SAVE_DRAFT and the clear leave it.
      + "function _saveDraft() { if (!composePanel.classList.contains('hidden')) __store.slot = { type: 'compose', id: _ensureDraftId(),"
      + ' composeAccountId: _composeAccountId, composeSubject: composeSubject.value, composeTo: chipTo.getChips().map((address) => ({ address })) }; }\n'
      + "function _clearDraft() { _draftId = ''; __store.slot = null; }\n"
      + "async function openPreview(msg, opts) { ++_openSeq; _selectedMsg = msg; _draftId = ''; _replyEditorOpen = false; __store.opened.push([msg.ID, opts]);"
      + ' if (__store.onOpen) __store.onOpen(); }\n'
      + ['_plainToHtml', '_ensureDraftId', '_openMailtoCompose', 'openCompose', '_restoreDraft', '_fetchMessage', 'closeCompose',
        '_linkWindowDone', '_windowInUse', '_draftStillStored', '_keptDraftNotShown'].map((n) => lift(POPUP, n)).join('\n')
      + '\nreturn { run: _openMailtoCompose, closeCompose, openCompose, open: (m) => openPreview(m), linkWindowDone: _linkWindowDone, linkWindow: () => _linkWindow,'
      + ' draftId: () => _draftId, show: (m) => { _selectedMsg = m; }, undo: (on) => { _undoCallback = on ? () => {} : null; } };';
    const api = new Function('__env', src)(env);
    /** Runs the timers that are due, also those they set (an Undo re-check). */
    const fire = () => { for (let i = 0; i < 50 && pending.length; i++) pending.shift()(); };
    return { ...api, env, store, asked, sent, toasts, closes, fire };
  }
  const MAIL = { to: ['a@example.org'], cc: ['c@example.org'], bcc: [], subject: 'Hi', body: 'Line 1\nLine 2\n\n<b>not markup</b>' };
  const KEPT = { type: 'compose', id: 'D1', composeAccountId: 'a', composeSubject: 'Kept', composeTo: [{ address: 'k@example.org' }] };
  const REPLY = { type: 'reply', id: 'R1', selectedMsgId: 'M', selectedMsgAccountId: 'a', replyBody: '<p>kept reply</p>' };

  it('fills compose with the link once, stores it at once, and swaps the token in the window address for a mark', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' } });
    expect(await p.run()).toBe('link');
    expect(p.env.composePanel.classList.contains('hidden')).toBe(false);
    // Bare addresses: no name from the link on the chips.
    expect(p.env.chipTo.getChips()).toEqual(['a@example.org']);
    expect(p.env.chipCc.getChips()).toEqual(['c@example.org']);
    expect(p.env.composeCcBccRows.classList.contains('hidden')).toBe(false);
    expect(p.env.composeSubject.value).toBe('Hi');
    // Plain text, escaped: the link cannot put markup into the editor.
    expect(p.env.composeBody.innerHTML).toBe('<p>Line 1<br>Line 2</p><p>&lt;b&gt;not markup&lt;/b&gt;</p>');
    // Stored at once, as a mail of its own.
    expect(p.store.slot).toMatchObject({ type: 'compose', id: p.draftId(), composeSubject: 'Hi', composeTo: [{ address: 'a@example.org' }] });
    expect(p.draftId()).toMatch(/^[0-9a-f]{32}$/);
    // The token is gone; link=1 tells a reloaded window what it is for.
    expect(dom.window.location.search).toBe('?standalone=1&link=1');
    expect(p.sent.filter((t) => t !== 'GET_ACCOUNTS')).toEqual(['TAKE_MAILTO', 'GET_DRAFT']);
    // A link window, the real openCompose leaves it one: it closes once this mail is done.
    expect(p.linkWindow()).toBe(true);
    expect(p.closes).toEqual([]);
  });

  it('keeps the CC/BCC rows hidden when the link has neither', async () => {
    const p = popup({ job: { mail: { ...MAIL, cc: [] }, accountId: 'a' } });
    await p.run();
    expect(p.env.composeCcBccRows.classList.contains('hidden')).toBe(true);
  });

  it.each([['compose', KEPT], ['reply', REPLY]])('asks before an unsent %s draft is replaced; replaced, compose takes the link', async (_type, draft) => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: draft, confirm: true });
    expect(await p.run()).toBe('link');
    expect(p.asked).toEqual([['mailtoReplaceDraft', 'mailtoReplaceDraftOk', 'mailtoKeepDraft']]);
    expect(p.store.slot).toMatchObject({ type: 'compose', composeSubject: 'Hi' });
  });

  it('kept, the compose draft is restored here as it was; the window now holds it', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: KEPT, confirm: false });
    expect(await p.run()).toBe('draft');
    expect(p.env.composePanel.classList.contains('hidden')).toBe(false);
    expect(p.env.composeSubject.value).toBe('Kept');
    expect(p.env.chipTo.getChips()).toEqual(['k@example.org']);
    expect(p.draftId()).toBe('D1');
    expect(p.linkWindow()).toBe(true);
    expect(p.toasts).toEqual([]);
    expect(p.closes).toEqual([]);
  });

  it('kept, a reply whose message can be fetched is shown on it', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: (m) => ({ message: { ID: m.messageId, Subject: 'x' } }) });
    expect(await p.run()).toBe('draft');
    expect(p.store.opened).toEqual([['M', { force: true, readWhileOpen: true }]]);
    expect(p.env.replyBody.innerHTML).toBe('<p>kept reply</p>');
    expect(p.draftId()).toBe('R1');
    expect(p.linkWindow()).toBe(true);
  });

  it('kept, and left while its message loads (Escape, the X): no "kept for later" toast, the window closes as after any exit', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: (m) => ({ message: { ID: m.messageId, Subject: 'x' } }) });
    // What closePreview does mid-load in a link window: nothing shown, let go.
    p.store.onOpen = () => { p.show(null); p.linkWindowDone(); };
    expect(await p.run()).toBe('draft');
    expect(p.store.slot).toBe(REPLY);
    expect(p.toasts).toEqual([]);
    expect(p.closes).toEqual(['after 1500 ms']);
  });

  it('kept, and another message opened while it loads: no toast, and the window stays on it as a mail window', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: (m) => ({ message: { ID: m.messageId, Subject: 'x' } }) });
    p.store.onOpen = () => { p.show({ ID: 'N' }); p.linkWindowDone(); };
    expect(await p.run()).toBe('draft');
    expect(p.toasts).toEqual([]);
    p.fire();
    expect(p.closes).not.toContain('closed');
  });

  /** The Keep path with the kept reply's message fetch held until `release()`. */
  async function keptWhileFetched(during) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: async (m) => { await gate; return { message: { ID: m.messageId, Subject: 'x' } }; } });
    const running = p.run();
    for (let i = 0; i < 20 && !p.sent.includes('GET_MESSAGE'); i++) await new Promise((r) => setTimeout(r, 0));
    expect(p.sent).toContain('GET_MESSAGE');
    during(p);
    release();
    return { p, result: await running };
  }

  it('kept, and another message opened while its message is still fetched: no forced open, no toast, the guard let go, the window stays on it', async () => {
    // Opened while nothing was shown, the window did not let go then (it was
    // still taking its mail); the restore gives way, and the Keep path lets go.
    const { p, result } = await keptWhileFetched((x) => { x.show({ ID: 'N' }); });
    expect(result).toBe('draft');
    expect(p.store.opened).toEqual([]);
    expect(p.store.slot).toBe(REPLY);
    expect(p.toasts).toEqual([]);
    expect(p.sent).toContain('RELEASE_MAILTO_WINDOW');
    expect(p.linkWindow()).toBe(false);
    expect(dom.window.location.search).toBe('?standalone=1');
    p.fire();
    expect(p.closes).not.toContain('closed');
  });

  it('kept, and a compose opened while its message is still fetched: the compose is the window\'s mail now', async () => {
    const { p, result } = await keptWhileFetched((x) => { x.openCompose('a'); });
    expect(result).toBe('draft');
    // No reply under the compose, no id handed to it, the kept reply stays.
    expect(p.store.opened).toEqual([]);
    expect(p.draftId()).toBe('');
    expect(p.store.slot).toBe(REPLY);
    expect(p.toasts).toEqual([]);
    expect(p.sent).not.toContain('RELEASE_MAILTO_WINDOW');
    expect(p.linkWindow()).toBe(true);
    // Sent or discarded, it ends the window as the link's own mail would.
    p.closeCompose();
    expect(p.sent).toContain('RELEASE_MAILTO_WINDOW');
    p.fire();
    expect(p.closes).toContain('closed');
  });

  it('kept, left while its message loads and then shown again (Escape and a click on it, Previous and Next): the reply stays stored', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: (m) => ({ message: { ID: m.messageId, Subject: 'x' } }) });
    // The window lets go while the same message stays, or is again, the one shown.
    p.store.onOpen = () => { p.linkWindowDone(); };
    expect(await p.run()).toBe('draft');
    expect(p.env.replyBody.innerHTML).toBe('');
    expect(p.draftId()).toBe('');
    expect(p.store.slot).toBe(REPLY);
    expect(p.toasts).toEqual([]);
  });

  it('kept, a compose written while its message is fetched, and that message turns out gone: the user\'s compose stays', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: async () => { await gate; return { error: 'Message does not exist', gone: true }; } });
    const running = p.run();
    for (let i = 0; i < 20 && !p.sent.includes('GET_MESSAGE'); i++) await new Promise((r) => setTimeout(r, 0));
    expect(p.sent).toContain('GET_MESSAGE');
    p.openCompose('a');
    p.env.chipTo.addChip('friend@example.org');
    p.env.composeSubject.value = 'My own mail';
    p.env.composeBody.innerHTML = '<p>mine</p>';
    release();
    expect(await running).toBe('draft');
    // Not overwritten by the link's mail.
    expect(p.env.chipTo.getChips()).toEqual(['friend@example.org']);
    expect(p.env.composeSubject.value).toBe('My own mail');
    expect(p.env.composeBody.innerHTML).toBe('<p>mine</p>');
    expect(p.store.slot).toBeNull();
    expect(p.toasts).toEqual([]);
    expect(p.linkWindow()).toBe(true);
    // That compose is the window's mail: sent or discarded, it ends the window.
    p.closeCompose();
    expect(p.sent).toContain('RELEASE_MAILTO_WINDOW');
    p.fire();
    expect(p.closes).toContain('closed');
  });

  it('kept but gone, found out after another message was opened meanwhile: the link still fills compose', async () => {
    let p = null;
    p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: () => { p.show({ ID: 'N' }); p.linkWindowDone(); return { error: 'Message does not exist', gone: true }; } });
    expect(await p.run()).toBe('link');
    expect(p.store.slot).toMatchObject({ type: 'compose', composeSubject: 'Hi' });
  });

  it('kept and still stored though it cannot be shown now (a reply offline): it stays, and the window says so and closes', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false });
    expect(await p.run()).toBe('draft');
    expect(p.store.slot).toBe(REPLY);
    expect(p.toasts).toEqual(['mailtoDraftKeptLater']);
    expect(p.sent).toContain('RELEASE_MAILTO_WINDOW');
    // After the toast's reading time, not the short delay of a sent mail.
    expect(p.closes).toEqual(['after ' + (1000 + 'mailtoDraftKeptLater'.length) + ' ms']);
    p.fire();
    expect(p.closes).toContain('closed');
    expect(p.linkWindow()).toBe(false);
  });

  it('kept, and whether it is still stored cannot be told: kept too, and the window closes the same way', async () => {
    let store = null;
    // The restore reads the slot and asks for the message; the check after it
    // then finds no background.
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: () => { store.slot = new Error('no background'); return { error: 'offline' }; } });
    store = p.store;
    expect(await p.run()).toBe('draft');
    expect(p.sent.filter((t) => t === 'GET_DRAFT')).toHaveLength(3);
    expect(p.toasts).toEqual(['mailtoDraftKeptLater']);
    p.fire();
    expect(p.closes).toContain('closed');
  });

  it('kept but gone (its message deleted, so the restore dropped it): the link fills compose rather than lose both', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, slot: REPLY, confirm: false,
      message: () => ({ error: 'Message does not exist', gone: true }) });
    expect(await p.run()).toBe('link');
    expect(p.store.slot).toMatchObject({ type: 'compose', composeSubject: 'Hi' });
    expect(p.toasts).toEqual([]);
  });

  it('does nothing without a token, and opens nothing for a token that was already used or expired', async () => {
    at('?standalone=1');
    const none = popup({ job: { mail: MAIL, accountId: 'a' } });
    expect(await none.run()).toBe('');
    expect(none.sent).toEqual([]);
    at('?standalone=1&mailto=' + 'b'.repeat(32));
    const used = popup({ job: null });
    expect(await used.run()).toBe('');
    expect(used.env.composePanel.classList.contains('hidden')).toBe(true);
    // No mark: this window holds no link's mail (the background let go of the guard).
    expect(dom.window.location.search).toBe('?standalone=1');
    expect(used.linkWindow()).toBe(false);
  });

  it('only a window of its own is a link window', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' }, standalone: false });
    expect(await p.run()).toBe('link');
    expect(p.linkWindow()).toBe(false);
    expect(dom.window.location.search).toBe('?standalone=1');
  });

  it('a reloaded link window still knows it is one (link=1), and no other window thinks so', () => {
    const isLink = (search) => new Function('location', 'return ' + LINK_WINDOW_INIT)({ search });
    expect(isLink('?standalone=1&link=1')).toBe(true);
    expect(isLink('?standalone=1')).toBe(false);
    expect(isLink('?link=1')).toBe(false);
    expect(isLink('')).toBe(false);
  });

  it('nothing but the link pick-up and the end of the window sets the mark', () => {
    // Round 3 cleared the window's flag in openCompose, which every compose
    // goes through, so no link window ever closed.
    expect(POPUP.match(/\b_linkWindow = /g)).toHaveLength(3);
    expect(lift(POPUP, 'openCompose')).not.toMatch(/_linkWindow/);
    expect(lift(POPUP, '_restoreDraft')).not.toMatch(/\b_linkWindow = /);
  });

  it('sent or discarded, the link\'s mail lets go of the guard at once and closes the window (after the toast), once', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' } });
    await p.run();
    p.closeCompose();
    expect(p.sent.filter((t) => t === 'RELEASE_MAILTO_WINDOW')).toHaveLength(1);
    expect(p.closes).toEqual(['after 1500 ms']);
    p.fire();
    expect(p.closes).toEqual(['after 1500 ms', 'closed']);
    p.closeCompose();
    expect(p.closes).toEqual(['after 1500 ms', 'closed']);
    expect(p.sent.filter((t) => t === 'RELEASE_MAILTO_WINDOW')).toHaveLength(1);
  });

  it('another window stays, and sends nothing', async () => {
    at('?standalone=1');
    const plain = popup({});
    await plain.run();
    plain.closeCompose();
    plain.fire();
    expect(plain.closes).toEqual([]);
    expect(plain.sent).not.toContain('RELEASE_MAILTO_WINDOW');
  });

  it('done but showing something else by then (another message, a compose, the accounts): stays open, as a mail window', async () => {
    for (const shown of ['message', 'compose', 'accounts']) {
      at('?standalone=1&mailto=' + TOKEN);
      const p = popup({ job: { mail: MAIL, accountId: 'a' } });
      expect(await p.run()).toBe('link');
      p.closeCompose();
      if (shown === 'message') p.show({ ID: 'N' });
      if (shown === 'compose') p.env.composePanel.classList.remove('hidden');
      if (shown === 'accounts') p.env.stateAccounts.classList.remove('hidden');
      p.fire();
      expect(p.closes, shown).not.toContain('closed');
      expect(p.sent, shown).toContain('RELEASE_MAILTO_WINDOW');
    }
  });

  it('not while an Undo is on offer; `always` closes with a message still open (a reply sent there)', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' } });
    await p.run();
    p.undo(true);
    p.closeCompose();
    for (let i = 0; i < 3; i++) p.fire();
    expect(p.closes).not.toContain('closed');
    p.undo(false);
    p.fire();
    expect(p.closes).toContain('closed');
    at('?standalone=1&mailto=' + TOKEN);
    const q = popup({ job: { mail: MAIL, accountId: 'a' } });
    expect(await q.run()).toBe('link');
    q.show({ ID: 'M' });
    q.linkWindowDone(1500, true);
    q.fire();
    expect(q.closes).toEqual(['after 1500 ms', 'closed']);
  });

  it('let go, it is an ordinary window from then on, also after a reload: the link mark leaves its address', async () => {
    const p = popup({ job: { mail: MAIL, accountId: 'a' } });
    expect(await p.run()).toBe('link');
    expect(dom.window.location.search).toBe('?standalone=1&link=1');
    p.closeCompose();
    p.show({ ID: 'N' });
    p.fire();
    expect(p.closes).not.toContain('closed');
    expect(dom.window.location.search).toBe('?standalone=1');
    expect(new Function('location', 'return ' + LINK_WINDOW_INIT)({ search: dom.window.location.search })).toBe(false);
  });

  it('a pick-up that gives nothing (expired, or refused since the Pro plan ended after the click) lets go of the guard', async () => {
    const b = background();
    const LINK = 'mailto:a@example.org?subject=Hi';
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
    const WIN = { tab: { windowId: 100 } };
    at('?standalone=1&mailto=' + /[?&]mailto=([0-9a-f]+)/.exec(b.windows[0].url)[1]);
    const p = popup({ take: () => ({ error: 'PREMIUM_REQUIRED', feature: 'TAKE_MAILTO' }), release: () => b._releaseMailtoWindow(WIN) });
    expect(await p.run()).toBe('');
    expect(p.linkWindow()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.store.has('mailtoWindow')).toBe(false);
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
  });

  it('the exits that end a link window\'s mail: a compose closed, a reply sent, a reply or preview left', () => {
    expect(lift(POPUP, 'closeCompose')).toMatch(/_clearDraft\(_draftId\);\s*_linkWindowDone\(\);\s*\}$/);
    // A sent reply: the editor ends first, so no later save stores it again.
    expect(lift(POPUP, 'handleSendReply')).toMatch(/if \(result\.error\) \{[\s\S]*?return;\s*\}[\s\S]*?_clearDraft\(_draftId\);[\s\S]*?_replyEditorOpen = false;[\s\S]*?_updateReplyModeUI\(\);[\s\S]*?_linkWindowDone\(1500, true\);/);
    expect(lift(POPUP, '_leftReply')).toMatch(/_linkWindowDone\(\);/);
    // The preview's X and Escape, also with no reply open.
    expect(POPUP.match(/if \(await closePreview\(\)\) _linkWindowDone\(\);/g)).toHaveLength(2);
  });

  it('kept, then sent there: the guard is let go at once, the window closes, and the next link opens a compose window', async () => {
    const b = background();
    const LINK = 'mailto:a@example.org?subject=Hi';
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
    const WIN = { tab: { windowId: 100 } };
    at('?standalone=1&mailto=' + /[?&]mailto=([0-9a-f]+)/.exec(b.windows[0].url)[1]);
    // The background's own pick-up and release; closing the window is what Firefox does.
    const p = popup({ slot: KEPT, confirm: false, take: (t) => b._takeMailto(t, WIN),
      release: () => b._releaseMailtoWindow(WIN), onClose: () => b.open.delete(100) });
    expect(await p.run()).toBe('draft');
    // While it holds the kept draft, a further link opens on the web.
    expect((await b._openMailto(LINK)).route).toBe('web');
    // The kept draft is sent (handleSendCompose closes compose on success).
    p.closeCompose();
    await new Promise((r) => setTimeout(r, 0));
    // Let go before the window has even closed.
    expect(b.store.has('mailtoWindow')).toBe(false);
    expect(await b._openMailto(LINK)).toEqual({ route: 'compose' });
    p.fire();
    expect(p.closes).toContain('closed');
    expect(b.windows).toHaveLength(2);
  });
});

describe('loading a window opened for a link', () => {
  /**
   * loadState as it is, with the steps it calls stubbed and recorded.
   * `link`: what _openMailtoCompose ends with ('link', 'draft', '' or
   * 'draft-unshown', a kept draft that closed the window). `mark`: the
   * window's link=1 mark at load (a reload). `shown`: what _restoreDraft
   * answers. `stored`: whether a draft is still in the slot.
   */
  function load({ link = '', mark = false, shown = true, stored = true, standalone = true, composeOpen = false, selected = false } = {}) {
    const calls = [];
    const ui = { composeOpen: false };
    const rec = (name) => (...a) => { calls.push(a.length ? name + ':' + a.join(',') : name); };
    const env = {
      __ui: ui,
      IS_STANDALONE: standalone, console, ProtonI18n: { t: (k) => k },
      browser: { runtime: { sendMessage: async () => ({ accounts: [], messages: [] }) } },
      _reconcile: () => {}, showState: rec('showState'), _showErrorState: rec('error'),
      _draftStillStored: async () => { calls.push('stillStored'); return stored; },
      _keptDraftNotShown: rec('keptDraftNotShown'),
      _pickUpPendingAttachments: async (s) => { calls.push('files:' + (s ? 'strict' : 'any')); },
      _pickUpPendingDriveLinks: async (s) => { calls.push('links:' + (s ? 'strict' : 'any')); },
      _maybeOpenDeepLinkedMessage: async () => {},
      _restoreAccountDraft: async () => { calls.push('accountDraft'); },
      _clearAccountDraft: () => {}, _clearDraft: rec('clearDraft'), closeCompose: rec('closeCompose'),
      composePanel: { classList: { contains: () => !ui.composeOpen } },
      __restoreDoes: { shown, composeOpen, selected },
    };
    const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + 'let _linkWindow = ' + mark + ', _selectedMsg = null;\n'
      // The user opens a message or a compose while the restore waits, so
      // loadState sees it only after the restore, as in the real window.
      + 'async function _restoreDraft() {\n'
      + '  __calls.push("restoreDraft");\n'
      + '  if (__restoreDoes.selected) _selectedMsg = { ID: "N" };\n'
      + '  if (__restoreDoes.composeOpen) __ui.composeOpen = true;\n'
      + '  return __restoreDoes.shown;\n}\n'
      + 'function _linkWindowDone() { __calls.push("linkWindowDone"); _linkWindow = false; }\n'
      + 'async function _openMailtoCompose() {\n'
      + '  const r = ' + JSON.stringify(link) + ';\n'
      + "  if (r && IS_STANDALONE) _linkWindow = true;\n"
      + "  if (r === 'draft-unshown') { _linkWindowDone(); return 'draft'; }\n"
      + '  return r;\n}\n'
      + lift(POPUP, 'loadState') + '\nreturn loadState;';
    const loadState = new Function('__env', '__calls', src)(env, calls);
    return loadState().then(() => calls);
  }

  it('the toolbar popup or an ordinary window: the draft, any parked items, the add-account form', async () => {
    expect(await load()).toEqual(['restoreDraft', 'files:any', 'links:any', 'accountDraft']);
  });

  it('the link\'s own mail: no restore, only items picked for it, no add-account form over it', async () => {
    expect(await load({ link: 'link' })).toEqual(['files:strict', 'links:strict']);
  });

  it('a draft kept at the link picks up as in the toolbar popup, also when it could not be shown', async () => {
    expect(await load({ link: 'draft' })).toEqual(['files:any', 'links:any']);
    expect(await load({ link: 'draft-unshown' })).toEqual(['linkWindowDone', 'files:any', 'links:any']);
  });

  it('reloaded (link=1): its draft back, strictly, still without the add-account form', async () => {
    expect(await load({ mark: true })).toEqual(['restoreDraft', 'files:strict', 'links:strict']);
  });

  it('reloaded with a kept draft that cannot be shown now: says so and closes', async () => {
    expect(await load({ mark: true, shown: false, stored: true }))
      .toEqual(['restoreDraft', 'stillStored', 'keptDraftNotShown', 'files:strict', 'links:strict']);
  });

  it('reloaded after its mail was sent or discarded: nothing to show, it closes', async () => {
    expect(await load({ mark: true, shown: false, stored: false }))
      .toEqual(['restoreDraft', 'stillStored', 'linkWindowDone', 'files:strict', 'links:strict']);
  });

  it('reloaded, and a message opened while its kept reply was fetched: lets go without the toast, stays on it', async () => {
    expect(await load({ mark: true, shown: false, stored: true, selected: true }))
      .toEqual(['restoreDraft', 'linkWindowDone', 'files:strict', 'links:strict']);
  });

  it('reloaded, and a compose opened while its kept reply was fetched: that compose holds the window, nothing said', async () => {
    for (const stored of [true, false]) {
      expect(await load({ mark: true, shown: false, stored, composeOpen: true }), 'stored ' + stored)
        .toEqual(['restoreDraft', 'files:strict', 'links:strict']);
    }
  });

  it('an ordinary window (or one whose link expired) with nothing to show: no toast, no close, the add-account form', async () => {
    for (const stored of [true, false]) {
      for (const standalone of [true, false]) {
        expect(await load({ shown: false, stored, standalone }), 'stored ' + stored + ', standalone ' + standalone)
          .toEqual(['restoreDraft', 'files:any', 'links:any', 'accountDraft']);
      }
    }
  });
});

// --- the manifest ------------------------------------------------------------------

describe('Firefox lists Mail Checker for mailto: links, Chrome does not', () => {
  it('names the handler after the extension and opens its own page', () => {
    expect(MANIFEST.protocol_handlers).toEqual([
      { protocol: 'mailto', name: 'Mail Checker for Proton Mail', uriTemplate: '/popup/mailto.html#%s' },
    ]);
  });

  it('loads the link reader before the background that uses it, and lints it', () => {
    const s = MANIFEST.background.scripts;
    expect(s.indexOf('lib/mailto.js')).toBeGreaterThan(-1);
    expect(s.indexOf('lib/mailto.js')).toBeLessThan(s.indexOf('background/background.js'));
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.lint).toContain('lib/mailto.js');
    expect(pkg.scripts['lint:fix']).toContain('lib/mailto.js');
  });

  it('the Chrome build leaves the handler out', () => {
    const BUILD = read('scripts/build-chrome.js');
    const transformManifest = new Function('POLYFILL_REL',
      lift(BUILD, 'transformManifest') + '\nreturn transformManifest;')('lib/browser-polyfill.js');
    expect(transformManifest(MANIFEST).protocol_handlers).toBeUndefined();
  });
});
