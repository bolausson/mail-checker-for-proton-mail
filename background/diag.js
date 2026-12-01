/**
 * Persistent diagnostic ring buffer for auth/session + general troubleshooting.
 *
 * Unlike debugLog (console-only, wiped on every service-worker / event-page
 * suspension and on a browser restart), ProtonDiag appends structured events to
 * storage.local so they survive SW death AND a full browser close. The log is
 * therefore still there when the user opens the extension hours after a problem
 * and can be exported from the options page.
 *
 * Two entry kinds share one ring buffer:
 *  - record(event, fields): low-volume STRUCTURED events (auth/session/RSVP),
 *    always on. These are the load-bearing session-expiry diagnostics.
 *  - capture(level, msg, ctx): free-form CONSOLE lines (debugLog output, real
 *    console.warn/error, uncaught errors/rejections), mirrored only when debug
 *    logging is enabled. The caller (constants.js / popup) does the gating; this
 *    module just appends. Gives the exported log a full console trace on demand.
 *
 * NEVER pass secrets: structured callers log token *fingerprints* (ProtonDiag.fp),
 * never the raw tokens, and never keyPassword. In debug mode the captured console
 * may include emails/UIDs (the same sensitive context debugLog already prints).
 * That is the documented trade-off of turning debug logging on.
 *
 * Text from outside is cleaned on the way in (lib/log-safe.js), because Proton's
 * error text (body.Error) is display text that can be HTML whose link carries a
 * token (the session-limit error, Code 10406, ends in such a link). Put error
 * text under one of ERROR_FIELDS: those lose markup, links, secrets, token-shaped
 * runs and addresses, and keep at most their listed length. Captured console
 * lines lose markup, links and secrets but keep addresses and IDs. Record codes
 * and HTTP statuses beside the text: they are what identify a failure.
 */
const ProtonDiag = (() => {
  const KEY = '_authDiag';
  const MAX = 5000; // ring-buffer cap (oldest entries dropped), sized for
                    // multi-day diagnostic captures.

  // Serialize the read-modify-write so concurrent events (e.g. a 401 burst)
  // can't clobber each other's appends.
  let _tail = Promise.resolve();

  /** Short fingerprint of a token: last 6 chars + length. Enough to SEE a
   *  rotation (the value changes) without ever storing the secret itself. */
  function fp(token) {
    if (!token) return 'none';
    return String(token).slice(-6) + '/' + String(token).length;
  }

  // Set in storage once the entries stored before lib/log-safe.js existed have
  // been cleaned. Until then they can hold Proton's raw error text, so the first
  // append of a worker that has the cleaner rewrites the whole buffer once.
  const CLEANED_KEY = '_authDiagCleaned';
  let _cleanedChecked = false;

  /** The stored entries, cleaned once if they predate the cleaner. Never throws. */
  async function _cleanOldEntriesOnce(log) {
    if (_cleanedChecked || typeof ProtonLogSafe === 'undefined') return { log, extra: {} };
    _cleanedChecked = true;
    try {
      const flag = await browser.storage.local.get(CLEANED_KEY);
      if (flag && flag[CLEANED_KEY]) return { log, extra: {} };
      const cleaned = log.map((e) => {
        if (!e || typeof e !== 'object') return e;
        const out = {};
        for (const k of Object.keys(e)) out[k] = (k === 't' || k === 'event') ? e[k] : _field(k, e[k], e.event);
        return out;
      });
      return { log: cleaned, extra: { [CLEANED_KEY]: 1 } };
    } catch (_) {
      return { log, extra: {} };
    }
  }

  /** Append one entry to the persisted ring buffer. Never throws. */
  function _append(entry) {
    _tail = _tail.then(async () => {
      try {
        const stored = await browser.storage.local.get(KEY);
        const { log, extra } = await _cleanOldEntriesOnce(stored[KEY] || []);
        log.push(entry);
        if (log.length > MAX) log.splice(0, log.length - MAX);
        await browser.storage.local.set({ [KEY]: log, ...extra });
      } catch (_) {
        /* best effort: diagnostics must never break the app */
      }
    });
    return _tail;
  }

  /** Whether a value is text or an object, the kinds the cleaner rewrites. */
  function _isText(value) {
    return typeof value === 'string' || (value !== null && typeof value === 'object');
  }

  // The error fields of lib/log-safe.js (ProtonLogSafe.ERROR_FIELDS), repeated
  // for the one case where that file is missing or fails: then these are
  // dropped and every other field, which the cleaner would have stored
  // unchanged, is kept. tests/diag.test.js checks the two lists match.
  const FALLBACK_ERROR_FIELDS = ['apiError', 'apiDetails', 'error', 'message', 'msg', 'reason'];

  function _fallback(key, value, event) {
    const consoleLine = key === 'msg' && typeof event === 'string' && event.indexOf('log.') === 0;
    return (consoleLine || FALLBACK_ERROR_FIELDS.includes(key)) && _isText(value) ? '' : value;
  }

  /** One field as stored: error fields cleaned (lib/log-safe.js), the rest as
   *  given. Fails closed: without the cleaner, or if it fails, error text is
   *  dropped rather than stored as it came. */
  function _field(key, value, event) {
    if (typeof ProtonLogSafe === 'undefined') return _fallback(key, value, event);
    try {
      return ProtonLogSafe.field(key, value, event, false);
    } catch (_) {
      return _fallback(key, value, event);
    }
  }

  /** Record a structured diagnostic event. Fire-and-forget, or await it to
   *  maximise the chance it is persisted before a teardown. Never throws. */
  function record(event, fields) {
    const entry = { t: new Date().toISOString(), event };
    if (fields) {
      try {
        for (const key of Object.keys(fields)) entry[key] = _field(key, fields[key], event);
      } catch (_) {
        entry.fieldsDropped = true; // diagnostics must never break the caller
      }
    }
    return _append(entry);
  }

  /** Mirror a console line into the log (debug-mode only; gated by the caller).
   *  `level` is debug|warn|error|uncaught|rejection; `ctx` marks a non-background
   *  origin (e.g. 'popup'). `msg` is kept LAST so spaces in it don't break the
   *  key=value export rendering. */
  // Signatures for once(), kept out of the ring buffer itself.
  const SIG_KEY = '_diagSigs';

  function capture(level, msg, ctx) {
    const entry = { t: new Date().toISOString(), event: 'log.' + level };
    if (ctx) entry.ctx = ctx;
    // A console line can hold anything an error message held, Proton's text
    // included (the sign-in handlers print err.message), so it is cleaned too.
    entry.msg = _field('msg', String(msg === undefined || msg === null ? '' : msg), entry.event);
    return _append(entry);
  }

  /**
   * True the first time a fact is seen, and again only when it CHANGES.
   *
   * For facts that are true on every poll rather than events that happen:
   * an account's plan, a quiet rule matching the same mail. Deduping them in
   * memory does not work, because the MV3 worker cold-starts constantly and
   * each generation starts with an empty set. A real log showed 360
   * `account.plan` records in one 5000-entry buffer, 7% of the space, crowding
   * out the auth history the buffer exists to hold. The signature is therefore
   * kept in storage, where it outlives the worker.
   *
   * @param {string} key - what is being tracked, e.g. 'plan:<accountId>'
   * @param {string} sig - the current value; any change re-reports
   */
  async function once(key, sig) {
    try {
      const stored = await browser.storage.local.get(SIG_KEY);
      const sigs = stored[SIG_KEY] || {};
      if (sigs[key] === sig) return false;
      sigs[key] = sig;
      await browser.storage.local.set({ [SIG_KEY]: sigs });
      return true;
    } catch (e) {
      // Storage unavailable: report rather than go silent. A duplicate line is
      // a smaller problem than a fact that never reaches the log at all.
      return true;
    }
  }

  /** All recorded events (oldest first). */
  async function getAll() {
    const stored = await browser.storage.local.get(KEY);
    return stored[KEY] || [];
  }

  /** Wipe the log. */
  async function clear() {
    // The once() signatures go too. Otherwise a user who clears the log,
    // reproduces the problem and exports gets a log with no plan line and no
    // quiet-rule line, because both were already "reported" against a buffer
    // that no longer exists.
    await browser.storage.local.set({ [KEY]: [], [SIG_KEY]: {} });
  }

  return { record, capture, once, getAll, clear, fp, FALLBACK_ERROR_FIELDS };
})();
