/**
 * ProtonLogSafe: text that is safe to keep in the diagnostic log.
 *
 * Proton's API error text (the `Error` field of a failed request) is display
 * text written for Proton's own apps. It can be HTML, and a link in it can
 * carry a token: the session-limit error (Code 10406) ends in a link to sign
 * out on all devices. The diagnostic log is kept on disk, and users export it
 * and send it to us, so text from outside is cleaned on the way in
 * (background/diag.js) and once more on the way out (the options page's
 * export, which also covers entries written before this module existed).
 *
 * text(value, options) returns a string and never throws. In order:
 *  1. An Error gives its message; an object gives its JSON, with the value of
 *     every key that names a secret (token, password, session, ...) replaced.
 *  2. Invisible characters are removed, so none can split a token and hide it
 *     from the rules below; control characters become spaces.
 *  3. Markup goes: comments and tags are removed whole (a link's address with
 *     them, also when a quoted attribute holds a '>'), character entities are
 *     decoded, and markup is removed again. Only a '<' that starts a tag counts
 *     as markup, so "Unexpected token '<'", Firefox's "outer/<@" stack frames
 *     and our own "name+<4>@domain" alias marker stay.
 *  4. Web addresses go ([link]): with or without a scheme, with a port, an IP
 *     host, JSON-escaped slashes or a percent-encoded scheme. In 'line' mode an
 *     extension address (a stack frame) stays, and a scheme's address keeps its
 *     scheme and host.
 *  5. A value written after a secret's name (token=..., "password": "...",
 *     Authorization: Bearer ..., Proton's AUTH- and REFRESH- cookies) becomes
 *     [redacted], also when its closing quote was cut off, and so does anything
 *     shaped like a JSON Web Token.
 *  6. 'strict' mode only: a run of 32 or more letters and digits that mixes
 *     both becomes [redacted], and email addresses become [email].
 *  7. Whitespace is collapsed, and the text is cut to `max` characters.
 *
 * Modes: 'strict' (the default, max 200) is for error text in structured
 * records. 'line' (max 1500) is for captured console lines: they keep
 * addresses and IDs, which the debug-logging setting says they may contain.
 *
 * Cleaning is pattern-based, not proof: a short token written as bare prose,
 * outside a link and after no secret's name, survives. Error codes and HTTP
 * statuses, which callers record beside the text, are what identify a failure.
 *
 * Repeats are bounded, and where a match could start inside a long run, a
 * lookbehind makes it start only where the run starts. The comment pattern has
 * no such anchor, so its scan is kept short (300 characters; a longer comment
 * stays as text, and the URL and secret rules still apply to it). The slowest
 * 8000-character hostile input stays in the low milliseconds.
 *
 * A word in a log line right after "passphrase:", "signature:" and similar
 * names is redacted as a value. Our own log lines avoid that shape; an outside
 * message ("Incorrect key passphrase: Authentication tag mismatch") loses one
 * word, which is the price of catching "password: hunter2".
 */
const ProtonLogSafe = (() => {
  const SECRET_KEY = /token|secret|passw|passphrase|selector|signature|cookie|session|salt|authoriz|bearer|credential/i;
  const SECRET_PAIR = /(?<![A-Za-z_])([A-Za-z_]{0,40}(?:token|secret|passw(?:or)?d|passphrase|selector|signature|cookie|session|salt|authorization)[A-Za-z_]{0,40})((?:\\?")?[ \t]{0,5}(?:=>|[=:])[ \t]{0,5})(\\?"(?:[^"\\]|\\[^"]){0,8000}(?:\\?"|$)|'[^']{0,8000}(?:'|$)|[^\s&#"'<>,;\\]{1,500})/gi;
  const BEARER = /\bBearer[ \t]{1,5}[A-Za-z0-9._~+/=-]{1,500}/gi;
  // An Authorization header with any scheme (Basic, Token, ...): the scheme
  // word and the credential after it go together.
  const AUTH_HEADER = /\b((?:Proxy-)?Authorization)([ \t]{0,5}[:=][ \t]{0,5})[A-Za-z][A-Za-z0-9-]{0,19}[ \t]{1,5}[^\s,;]{1,8000}/gi;
  const COOKIE = /(?<![A-Za-z0-9_-])((?:AUTH|REFRESH)-[A-Za-z0-9_-]{1,64}|Session-Id)=[^\s;,]{1,500}/gi;
  const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g;
  const LONG_RUN = /[A-Za-z0-9_\-+/=.%]{32,}/g;
  const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,10}/g;
  const URL_WITH_SCHEME = /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s<>"'`]*/gi;
  const URL_ENCODED_SCHEME = /\b[a-z][a-z0-9+.-]{1,30}%3A%2F%2F[^\s<>"'`]*/gi;
  const URL_BARE_HOST = /(?<![A-Za-z0-9.-])(?:[a-z0-9-]{1,63}\.){1,10}[a-z]{2,24}(?::[0-9]{1,5})?[/?#][^\s<>"'`]*/gi;
  const URL_IPV4 = /(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]{1,5})?[/?#][^\s<>"'`]*/g;
  const JSON_ESCAPED_SLASH = /\\\//g;
  const EXTENSION_URL = /^(?:moz|chrome|safari-web)-extension:\/\//i;
  // Characters with no width (soft hyphen, zero-width space and joiners,
  // direction marks, variation selectors, BOM, ...). The property escape keeps
  // the source free of such characters.
  const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
  // Control characters other than tab, line feed and carriage return, plus the
  // Unicode line and paragraph separators. Built from their codes: written into
  // a regex literal, U+2028 would end the line.
  const _one = (c) => String.fromCharCode(c);
  const _range = (a, b) => _one(a) + '-' + _one(b);
  const CONTROL = new RegExp('[' + _range(0x00, 0x08) + _one(0x0b) + _one(0x0c) + _range(0x0e, 0x1f) +
    _range(0x7f, 0x9f) + _one(0x2028) + _one(0x2029) + ']', 'g');
  const COMMENT = /<!--[\s\S]{0,300}?-->/g;
  // Chrome's stack frames name anonymous functions "<anonymous>"; that marker
  // is not markup and is kept (as "anonymous") before tags are removed.
  const ANONYMOUS_FRAME = /<anonymous>/g;
  // A tag starts with a letter, optionally after '/', '!' or '?'; quoted
  // attribute values may hold '<' or '>'.
  const TAG = /<[/!?]?[A-Za-z](?:[^<>"']|"[^"]{0,2000}"|'[^']{0,2000}'){0,4000}>/g;
  const TAG_UNCLOSED_AT_END = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?$/;
  const ENTITY = /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,8});/g;
  const NAMED = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', hellip: '...',
    colon: ':', sol: '/', bsol: '\\', equals: '=', quest: '?', num: '#', period: '.',
    percnt: '%', commat: '@', lowbar: '_', plus: '+', comma: ',', semi: ';', excl: '!',
    ast: '*', dollar: '$', lpar: '(', rpar: ')', tilde: '~',
  };
  const INPUT_LIMIT = 8000;
  const DEFAULT_MAX = { strict: 200, line: 1500 };

  function _replacer(key, v) {
    return key && SECRET_KEY.test(key) && v !== null && v !== undefined ? '[redacted]' : v;
  }

  /** JSON of a value, with the value of every secret-named key replaced. Never throws. */
  function json(value) {
    try {
      const out = JSON.stringify(value, _replacer);
      return out === undefined ? String(value) : out;
    } catch (_) {
      return '[unloggable]';
    }
  }

  function _coerce(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (value instanceof Error) return String(value.message || '');
    if (typeof value === 'object') return json(value);
    return String(value);
  }

  function _decodeEntities(s) {
    return s.replace(ENTITY, (m, name) => {
      if (name[0] === '#') {
        const code = (name[1] === 'x' || name[1] === 'X')
          ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        if (!Number.isFinite(code) || code < 32 || code > 0x10ffff) return ' ';
        try { return String.fromCodePoint(code); } catch (_) { return ' '; }
      }
      const lower = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED, lower) ? NAMED[lower] : ' ';
    });
  }

  function _normalize(s) {
    return s.replace(INVISIBLE, '').replace(CONTROL, ' ');
  }

  function _stripTags(s) {
    return s.replace(COMMENT, ' ').replace(TAG, ' ').replace(TAG_UNCLOSED_AT_END, ' ');
  }

  /** Remove markup, decoding entities between passes so encoded markup goes too. */
  function _stripMarkup(s) {
    let out = _stripTags(s);
    for (let i = 0; i < 3; i++) {
      const next = _stripTags(_normalize(_decodeEntities(out)));
      if (next === out) break;
      out = next;
    }
    return out;
  }

  function _lineUrl(url) {
    if (EXTENSION_URL.test(url)) return url.replace(/[?#].*$/, '');
    const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]*)/i.exec(url);
    if (!m) return '[link]';
    // User info ends at the LAST '@' (a password may hold one), as browsers parse it.
    const host = m[2].replace(/^.*@/, '');
    const kept = m[1] + host;
    return url.length > m[0].length ? kept + '/[...]' : kept;
  }

  function _lineBareHost(url) {
    const end = url.search(/[/?#]/);
    return (end < 0 ? url : url.slice(0, end)) + '/[...]';
  }

  function _cut(s, max) {
    if (s.length <= max) return s;
    let cut = s.slice(0, Math.max(0, max - 3));
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut + '...';
  }

  /**
   * @param {*} value - text, an Error, an object, or anything else
   * @param {{mode?: 'strict'|'line', max?: number}} [options]
   * @returns {string}
   */
  function text(value, options) {
    try {
      const mode = options && options.mode === 'line' ? 'line' : 'strict';
      const requested = options && options.max;
      const max = Number.isInteger(requested) && requested >= 8 ? requested : DEFAULT_MAX[mode];

      let s = _coerce(value);
      if (s.length > INPUT_LIMIT) s = s.slice(0, INPUT_LIMIT);
      s = _normalize(s).replace(ANONYMOUS_FRAME, 'anonymous');
      s = _stripMarkup(s);
      s = s.replace(JSON_ESCAPED_SLASH, '/');

      s = s.replace(URL_ENCODED_SCHEME, '[link]');
      if (mode === 'line') {
        s = s.replace(URL_WITH_SCHEME, _lineUrl).replace(URL_BARE_HOST, _lineBareHost);
      } else {
        s = s.replace(URL_WITH_SCHEME, '[link]').replace(URL_BARE_HOST, '[link]');
      }
      s = s.replace(URL_IPV4, '[link]');

      s = s.replace(BEARER, 'Bearer [redacted]');
      s = s.replace(AUTH_HEADER, (m, name, sep) => name + sep + '[redacted]');
      s = s.replace(COOKIE, (m, name) => name + '=[redacted]');
      s = s.replace(SECRET_PAIR, (m, name, sep) => name + sep + '[redacted]');
      s = s.replace(JWT, '[redacted]');

      if (mode === 'strict') {
        s = s.replace(LONG_RUN, (run) => (/[0-9]/.test(run) && /[A-Za-z]/.test(run) ? '[redacted]' : run));
        s = s.replace(EMAIL, '[email]');
      }

      s = s.replace(/\s+/g, ' ').trim();
      return _cut(s, max);
    } catch (_) {
      return '[unloggable]';
    }
  }

  /** A thrown error as one safe log line: its cleaned message, its code and its HTTP status. */
  function errorLine(err) {
    const message = text(err && err.message);
    const code = err && err.code !== undefined && err.code !== null ? ' code=' + text(String(err.code), { max: 40 }) : '';
    const status = err && err.status !== undefined && err.status !== null ? ' status=' + text(String(err.status), { max: 20 }) : '';
    return (message + code + status).trim();
  }

  // Diagnostic-log fields that hold error text, with the most each may keep.
  // background/diag.js cleans them strictly on the way in, and the options
  // page's export once more on the way out. The `msg` of a captured console
  // line (event 'log.*') is a whole line, cleaned in 'line' mode instead.
  const ERROR_FIELDS = Object.freeze({
    apiError: 200, apiDetails: 300, error: 200, message: 200, msg: 200, reason: 200,
  });
  const LINE_MAX = 1500;

  /**
   * One field of a diagnostic-log entry, cleaned. For storage (`forExport`
   * false) only error fields and console lines change. For the export
   * (`forExport` true) every string or object value is cleaned at least in
   * 'line' mode, so an entry written before this module existed loses its
   * links too, and no value can start a line of its own. Numbers, booleans,
   * null and undefined are returned as they are.
   */
  function field(key, value, event, forExport) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'string' && typeof value !== 'object') return value;
    const consoleLine = key === 'msg' && typeof event === 'string' && event.indexOf('log.') === 0;
    if (consoleLine) return text(value, { mode: 'line', max: LINE_MAX });
    if (Object.prototype.hasOwnProperty.call(ERROR_FIELDS, key)) {
      return text(value, { mode: 'strict', max: ERROR_FIELDS[key] });
    }
    return forExport ? text(value, { mode: 'line', max: LINE_MAX }) : value;
  }

  return { text, json, errorLine, field, ERROR_FIELDS, LINE_MAX };
})();
