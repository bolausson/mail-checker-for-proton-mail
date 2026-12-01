/**
 * ProtonMailto: reads a clicked mailto: link (RFC 6068) into the fields a new
 * mail takes: To, CC, BCC, subject and body.
 *
 * Only those five are taken. Every other header a link can carry (From,
 * In-Reply-To, attachments, anything else) is ignored, so a link can fill in
 * a message but never decide who sends it or what it attaches. Nothing is
 * sent: the user reviews the message and sends it.
 *
 * Recipients are taken as bare addresses. A display name from a link
 * ("Your Bank" <someone@example.net>) would show a trusted name on a chip
 * for an address the user never sees, so it is dropped.
 *
 * The rules that differ from reading a web form: "+" is a plain character
 * (name+shop@ is an address, "1+1" stays "1+1"), so URLSearchParams is not
 * used; addresses are split at literal commas before decoding, so an encoded
 * comma inside a quoted name stays in that recipient; a broken %-escape keeps
 * its text instead of failing the link.
 *
 * Pure: no browser APIs. Used by the background, which routes the link.
 * This file is plain ASCII on purpose: the characters it removes are named by
 * their code points, never written out.
 */
const ProtonMailto = (() => {
  'use strict';

  const LIMITS = Object.freeze({ link: 1048576, part: 4096, recipients: 100, address: 320, subject: 998, body: 100000 });

  // Characters a link may not bring in: control characters (but tab and line
  // feed), DEL and the C1 controls, the Arabic letter mark, the zero-width
  // space, the direction marks, embeddings, overrides and isolates, the word
  // joiner and invisible operators, the byte-order mark and the tag
  // characters. They could hide or reorder what the user reads before
  // sending, or carry text nobody sees. Addresses also lose the zero-width
  // joiner and non-joiner, which text keeps for emoji and for scripts that
  // need them.
  const TEXT_RANGES = [[0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200b, 0x200b],
    [0x200e, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0xfeff, 0xfeff], [0xe0000, 0xe007f]];
  const JOINER_RANGES = [[0x200c, 0x200d]];
  const _class = (ranges) => new RegExp('[' + ranges.map(([a, b]) =>
    String.fromCodePoint(a) + '-' + String.fromCodePoint(b)).join('') + ']', 'gu');
  const UNSAFE_TEXT = _class(TEXT_RANGES);
  const UNSAFE_ADDRESS = _class(TEXT_RANGES.concat(JOINER_RANGES));

  /** %-decoding that never throws: every character whose escapes form one is
   *  decoded, a stray "%" or a broken byte is kept as written. No exception
   *  on any input, so a link made of broken escapes costs no more than any
   *  other link of its length. */
  function _decode(s) {
    return s.indexOf('%') < 0 ? s : s.replace(/(?:%[0-9A-Fa-f]{2})+/g, _decodeRun);
  }

  /** A run of %XX escapes, one UTF-8 character at a time. Each character's
   *  bytes are checked against the RFC 3629 table and its code point is
   *  worked out here, so nothing is left for decodeURIComponent to reject. */
  function _decodeRun(run) {
    const count = run.length / 3;
    const byte = (k) => parseInt(run.slice(3 * k + 1, 3 * k + 3), 16);
    let out = '';
    for (let i = 0; i < count;) {
      const b = byte(i);
      const n = b < 0x80 ? 1 : (b >= 0xc2 && b <= 0xdf) ? 2 : (b >= 0xe0 && b <= 0xef) ? 3 : (b >= 0xf0 && b <= 0xf4) ? 4 : 0;
      let ok = n > 0 && i + n <= count;
      let cp = b & (n === 1 ? 0x7f : n === 2 ? 0x1f : n === 3 ? 0x0f : 0x07);
      for (let k = 1; ok && k < n; k++) {
        const c = byte(i + k);
        ok = c >= 0x80 && c <= 0xbf;
        cp = (cp << 6) | (c & 0x3f);
      }
      // Overlong forms, surrogates and code points past U+10FFFF: not
      // characters.
      const c1 = n > 1 && ok ? byte(i + 1) : 0;
      if (ok && ((b === 0xe0 && c1 < 0xa0) || (b === 0xed && c1 > 0x9f) || (b === 0xf0 && c1 < 0x90) || (b === 0xf4 && c1 > 0x8f))) ok = false;
      if (ok) {
        out += String.fromCodePoint(cp);
        i += n;
      } else {
        out += run.slice(3 * i, 3 * i + 3);
        i += 1;
      }
    }
    return out;
  }

  /** The address of one recipient ("Name <address>" or a bare address), or null. */
  function _recipient(raw) {
    if (raw.length > LIMITS.part) return null;
    const s = _decode(raw).replace(UNSAFE_ADDRESS, '').trim();
    if (!s) return null;
    const lt = s.lastIndexOf('<');
    const address = (s.endsWith('>') && lt >= 0 ? s.slice(lt + 1, -1) : s).trim();
    if (!address || address.length > LIMITS.address || /[\s<>]/.test(address)) return null;
    return address;
  }

  /** Adds the addresses of `raw` to `list`, each once (`seen` holds them in
   *  lower case, so a link repeating one address costs no more per part). */
  function _recipients(list, seen, raw) {
    for (const part of String(raw).split(',')) {
      if (list.length >= LIMITS.recipients) return;
      const address = _recipient(part);
      if (address && !seen.has(address.toLowerCase())) {
        seen.add(address.toLowerCase());
        list.push(address);
      }
    }
  }

  /**
   * The fields of a mailto: link, or null when `uri` is not one.
   * @returns {{to: string[], cc: string[], bcc: string[], subject: string, body: string} | null}
   */
  function parse(uri) {
    let s = String(uri || '').trim();
    if (!/^mailto:/i.test(s)) return null;
    if (s.length > LIMITS.link) s = s.slice(0, LIMITS.link);
    let rest = s.slice(7);
    const hash = rest.indexOf('#');
    if (hash >= 0) rest = rest.slice(0, hash);
    const q = rest.indexOf('?');
    const out = { to: [], cc: [], bcc: [], subject: '', body: '' };
    const seen = { to: new Set(), cc: new Set(), bcc: new Set() };
    _recipients(out.to, seen.to, q < 0 ? rest : rest.slice(0, q));
    const bodies = [];
    let subject = null;
    for (const field of (q < 0 ? '' : rest.slice(q + 1)).split('&')) {
      if (!field) continue;
      const eq = field.indexOf('=');
      const name = _decode(eq < 0 ? field : field.slice(0, eq)).trim().toLowerCase();
      const value = eq < 0 ? '' : field.slice(eq + 1);
      if (name === 'to' || name === 'cc' || name === 'bcc') _recipients(out[name], seen[name], value);
      else if (name === 'subject' && subject === null) subject = _decode(value);
      else if (name === 'body') bodies.push(_decode(value));
    }
    out.subject = (subject || '').replace(/\r\n|\r|\n/g, ' ').replace(UNSAFE_TEXT, '').trim().slice(0, LIMITS.subject);
    out.body = bodies.join('\n').replace(/\r\n|\r/g, '\n').replace(UNSAFE_TEXT, '').slice(0, LIMITS.body);
    return out;
  }

  return { LIMITS, parse };
})();

if (typeof window !== 'undefined') window.ProtonMailto = ProtonMailto;
