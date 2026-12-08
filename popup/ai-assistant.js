/**
 * AI writing assistant (Scribe) UI for the reply/compose editor.
 *
 * Renders the ✨ toolbar trigger, the action menu (Write for me, Proofread,
 * Expand, Shorten, Make formal, Make friendly), and the result preview panel
 * (Replace / Insert / Discard). All generation runs server-side via the
 * background `AI_RUN_ACTION` message (Proton's own endpoint); this file is
 * pure UI + orchestration.
 *
 * Visual language: refined-minimal, brand purple as a sharp accent, every
 * surface driven by the popup's theme vars so dark mode comes for free.
 * Menus/panels are portaled to <body> and share PopupEditorToolbar's
 * activePopups registry (Escape + outside-click + closeAllPopups).
 */

const PopupScribe = (() => {
  let _deps = null; // { sendMessage, connect, showToast, t, isPremium, setHTML }
  let _deviceNoteShown = false;

  // action key → { i18n label key, inline SVG icon }
  const ACTIONS = [
    { action: 'writeFullEmail', label: 'scribeWriteForMe', icon: 'M5 3l1.2 2.6L9 6.8 6.2 8 5 10.6 3.8 8 1 6.8l2.8-1.2L5 3zm7 5l.8 1.7 1.7.8-1.7.8L12 13l-.8-1.9L9.5 10.3l1.7-.8L12 8z', write: true },
    { action: 'proofread', label: 'scribeProofread', icon: 'M6.5 11.6L3 8.1l1.1-1.1 2.4 2.4 5.4-5.4L13 5.1l-6.5 6.5z' },
    { action: 'expand', label: 'scribeExpand', icon: 'M2 4h12v1.5H2V4zm0 3.25h12v1.5H2v-1.5zM2 10.5h8V12H2v-1.5zm10.5-.4l2.4 2.4-2.4 2.4V13H11v-1.5h1.5v-1.4z' },
    { action: 'shorten', label: 'scribeShorten', icon: 'M2 4h12v1.5H2V4zm0 3.25h8v1.5H2v-1.5zM2 10.5h12V12H2v-1.5zm10-3.9V5.1l2.4 2.4-2.4 2.4V8.4h-1.5v-1.8H12z' },
    { action: 'formal', label: 'scribeFormal', icon: 'M8 1.5l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.3l-3.8 2 .7-4.3-3.1-3 4.3-.6L8 1.5z' },
    { action: 'friendly', label: 'scribeFriendly', icon: 'M8 1.5A6.5 6.5 0 1 0 8 14.5 6.5 6.5 0 0 0 8 1.5zM5.5 6.5a1 1 0 1 1 2 0 1 1 0 0 1-2 0zm3 0a1 1 0 1 1 2 0 1 1 0 0 1-2 0zM5 9.2a.6.6 0 0 1 .85.18A2.6 2.6 0 0 0 8 10.6a2.6 2.6 0 0 0 2.15-1.22.6.6 0 1 1 1 .66A3.8 3.8 0 0 1 8 11.8a3.8 3.8 0 0 1-3.15-1.76A.6.6 0 0 1 5 9.2z' },
  ];

  const SPARKLE_SVG =
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">' +
    '<path d="M8 1l1.4 3.3L13 5.7 9.4 7.1 8 10.6 6.6 7.1 3 5.7l3.6-1.4L8 1z"/>' +
    '<path d="M12.6 9.2l.7 1.6 1.7.7-1.7.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7.7-1.6z"/></svg>';

  function _icon(path, size) {
    size = size || 14;
    return `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
  }

  /** Escape text for safe interpolation into the panel/menu markup. */
  function _esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Render trusted markup (our own SVG icons + _esc'd text) into `el` WITHOUT
  // innerHTML. DOMParser documents are inert (no script execution, no resource
  // loads), so this is safe, and it avoids addons-linter's innerHTML warning.
  function _setHtml(el, html) {
    el.textContent = '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    while (doc.body.firstChild) el.appendChild(doc.body.firstChild);
  }

  // ── Portaled popup lifecycle (shares PopupEditorToolbar's registry) ──
  let _openEl = null;     // currently open menu/panel element
  let _openEntry = null;  // its activePopups entry
  let _reposition = null;
  let _outsideHandler = null;
  let _anchorBtn = null;
  let _openRun = null;    // the request the open result panel waits for

  function closeOpen() {
    // Every way out of the panel comes through here, so a request still
    // running for it is cancelled here.
    if (_openRun) { const run = _openRun; _openRun = null; run.close(); }
    if (_reposition) {
      window.removeEventListener('resize', _reposition);
      window.removeEventListener('scroll', _reposition, true);
      _reposition = null;
    }
    if (_outsideHandler) { document.removeEventListener('click', _outsideHandler, true); _outsideHandler = null; }
    if (_openEntry) { PopupEditorToolbar.unregisterPopup(_openEntry); _openEntry = null; }
    if (_openEl) { _openEl.remove(); _openEl = null; }
    _anchorBtn = null;
  }

  function _portal(el, anchorBtn) {
    closeOpen();
    PopupEditorToolbar.closeAllPopups(); // dismiss any emoji/colour picker too
    document.body.appendChild(el);
    _openEl = el;
    _anchorBtn = anchorBtn;
    PopupEditorToolbar.positionPopup(el, anchorBtn);
    _reposition = () => { if (_openEl) PopupEditorToolbar.positionPopup(_openEl, anchorBtn); };
    window.addEventListener('resize', _reposition);
    window.addEventListener('scroll', _reposition, true);
    _openEntry = { close: closeOpen };
    PopupEditorToolbar.registerPopup(_openEntry);
    // Outside-click closes (defer so the opening click doesn't immediately close it).
    setTimeout(() => {
      _outsideHandler = (e) => {
        if (_openEl && !_openEl.contains(e.target) && (!anchorBtn || !anchorBtn.contains(e.target))) closeOpen();
      };
      document.addEventListener('click', _outsideHandler, true);
    }, 0);
  }

  // ── Action menu ──
  function _buildMenu(ctx, anchorBtn) {
    const t = _deps.t;
    const menu = document.createElement('div');
    menu.className = 'scribe-menu';

    const list = document.createElement('div');
    list.className = 'scribe-menu-list';

    for (const a of ACTIONS) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'scribe-menu-item' + (a.write ? ' scribe-menu-item--write' : '');
      _setHtml(row, '<span class="scribe-menu-ico">' + _icon(a.icon) + '</span>' +
        '<span class="scribe-menu-label">' + _esc(t(a.label)) + '</span>');
      row.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (a.write) { _openWritePanel(ctx, anchorBtn); }
        else { _runAndPreview(ctx, anchorBtn, a, null); }
      });
      list.appendChild(row);
    }

    menu.appendChild(list);
    const foot = document.createElement('div');
    foot.className = 'scribe-menu-foot';
    foot.textContent = t('scribePoweredBy');
    menu.appendChild(foot);
    return menu;
  }

  // ── "Write for me" topic panel ──
  function _openWritePanel(ctx, anchorBtn) {
    const t = _deps.t;
    const panel = document.createElement('div');
    panel.className = 'scribe-panel scribe-panel--write';
    _setHtml(panel,
      '<div class="scribe-panel-head"><span class="scribe-panel-title">' + SPARKLE_SVG +
      '<span>' + _esc(t('scribeWriteForMe')) + '</span></span>' +
      '<button type="button" class="scribe-x" aria-label="' + _esc(t('scribeDiscard')) + '">' + _icon('M4.3 3.3L8 7l3.7-3.7 1 1L9 8l3.7 3.7-1 1L8 9l-3.7 3.7-1-1L7 8 3.3 4.3z', 12) + '</button></div>' +
      '<div class="scribe-write-body">' +
      '<textarea class="scribe-topic" rows="3" placeholder="' + _esc(t('scribeTopicPlaceholder')) + '"></textarea>' +
      '</div>' +
      '<div class="scribe-panel-foot">' +
      '<button type="button" class="scribe-btn-primary scribe-generate">' + SPARKLE_SVG + '<span>' + _esc(t('scribeGenerate')) + '</span></button>' +
      '</div>');
    panel.querySelector('.scribe-x').addEventListener('click', (e) => { e.preventDefault(); closeOpen(); });
    const topic = panel.querySelector('.scribe-topic');
    const gen = panel.querySelector('.scribe-generate');
    const submit = () => {
      const v = topic.value.trim();
      if (!v) { topic.focus(); return; }
      _runAndPreview(ctx, anchorBtn, ACTIONS[0], v);
    };
    gen.addEventListener('click', (e) => { e.preventDefault(); submit(); });
    topic.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });
    _portal(panel, anchorBtn);
    setTimeout(() => topic.focus(), 0);
  }

  // ── Cancelling a running request ──
  // While a panel waits for its answer it holds a port named after the
  // request's token. Closing the port, here or by the browser when the popup
  // or popout goes away, makes the background abort that request. The PING
  // keeps Firefox's event page awake through a long generation, as the Drive
  // picker's does. Without a port (no connect dep, or Chrome refusing after
  // an extension update) the request simply runs to its end.
  const RUN_PORT = 'mcpm-ai-run:';
  const RUN_PING_MS = 20 * 1000;

  function _startRun(token) {
    let port = null;
    try { port = _deps.connect ? _deps.connect({ name: RUN_PORT + token }) : null; } catch (_) { port = null; }
    let closed = !port;
    let pingTimer = null;
    const stop = () => { closed = true; clearInterval(pingTimer); };
    if (port) {
      port.onDisconnect.addListener(() => {
        // Read it, or Chrome reports a disconnect with an error as unchecked.
        if (typeof browser !== 'undefined') void browser.runtime.lastError;
        stop();
      });
      pingTimer = setInterval(() => {
        try { port.postMessage({ type: 'PING' }); } catch (_) { stop(); }
      }, RUN_PING_MS);
    }
    return {
      close() {
        if (closed) return;
        stop();
        try { port.disconnect(); } catch (_) {}
      },
    };
  }

  // ── Run an action and show the result preview panel ──
  // The failures the error panel offers Retry for (see _runAndPreview).
  const RETRYABLE = new Set(['GENERATION_FAIL', 'TIMEOUT', 'ANSWER_TOO_LONG', 'RATE_LIMITED']);

  async function _runAndPreview(ctx, anchorBtn, actionDef, prompt) {
    const t = _deps.t;

    // Refine actions need draft text.
    const draft = ctx.getText();
    if (!actionDef.write && !draft.trim()) {
      _deps.showToast(t('scribeEmptyDraft'));
      return;
    }

    const panel = document.createElement('div');
    panel.className = 'scribe-panel';
    _setHtml(panel,
      '<div class="scribe-panel-head"><span class="scribe-panel-title">' + SPARKLE_SVG +
      '<span>' + _esc(t(actionDef.label)) + '</span></span>' +
      '<button type="button" class="scribe-x" aria-label="' + _esc(t('scribeDiscard')) + '">' + _icon('M4.3 3.3L8 7l3.7-3.7 1 1L9 8l3.7 3.7-1 1L8 9l-3.7 3.7-1-1L7 8 3.3 4.3z', 12) + '</button></div>' +
      '<div class="scribe-result" aria-live="polite">' +
      '<div class="scribe-writing"><span class="scribe-dot"></span><span class="scribe-dot"></span><span class="scribe-dot"></span>' +
      '<span class="scribe-writing-label">' + _esc(t('scribeWriting')) + '</span></div></div>' +
      '<div class="scribe-panel-foot scribe-foot-actions hidden">' +
      '<button type="button" class="scribe-btn-ghost scribe-discard">' + _esc(t('scribeDiscard')) + '</button>' +
      '<button type="button" class="scribe-btn-ghost scribe-insert">' + _esc(t('scribeInsert')) + '</button>' +
      '<button type="button" class="scribe-btn-primary scribe-replace">' + _esc(t('scribeReplace')) + '</button>' +
      '</div>');
    panel.querySelector('.scribe-x').addEventListener('click', (e) => { e.preventDefault(); closeOpen(); });
    _portal(panel, anchorBtn);
    // Only after _portal: it closes the previous panel, and so cancels that
    // panel's request, not this one.
    const token = crypto.randomUUID();
    const run = _startRun(token);
    _openRun = run;

    const resultEl = panel.querySelector('.scribe-result');
    const footEl = panel.querySelector('.scribe-foot-actions');

    let res;
    try {
      res = await _deps.sendMessage({
        type: 'AI_RUN_ACTION',
        accountId: ctx.accountId,
        action: actionDef.action,
        text: draft,
        prompt: prompt || '',
        recipient: ctx.recipient || '',
        sender: ctx.sender || '',
        locale: ctx.locale || '',
        token,
      });
    } catch (e) {
      res = { ok: false, error: 'GENERATION_FAIL' };
    } finally {
      // Answered or failed: nothing is left to cancel.
      run.close();
      if (_openRun === run) _openRun = null;
    }
    if (_openEl !== panel) return; // user closed/changed while waiting

    if (!res || !res.ok) {
      if (res && res.error === 'ABORTED') { closeOpen(); return; } // user cancelled, no error UI
      _renderError(resultEl, res || {}, t, ctx.locale);
      // A failure another try can mend: Retry runs the same action with the
      // same topic, which the user would otherwise have to type again (owner,
      // 2026-12-05), a rate limit included, once its wait is over. Not for a
      // refusal or a setting, which a retry cannot change.
      if (RETRYABLE.has((res && res.error) || 'GENERATION_FAIL')) {
        _setHtml(footEl, '<button type="button" class="scribe-btn-primary scribe-retry">' + _esc(t('retry')) + '</button>');
        footEl.classList.remove('hidden');
        footEl.querySelector('.scribe-retry').addEventListener('click', (e) => {
          e.preventDefault();
          _runAndPreview(ctx, anchorBtn, actionDef, prompt);
        });
      }
      // The panel grew (a message of two or three lines, the Retry footer)
      // since it was placed for "Writing": placed again, or near the bottom
      // of the popup its footer would end below the edge, out of reach.
      PopupEditorToolbar.positionPopup(panel, anchorBtn);
      return;
    }

    const text = res.result || '';
    resultEl.textContent = '';
    const pre = document.createElement('div');
    pre.className = 'scribe-result-text';
    pre.textContent = text;
    resultEl.appendChild(pre);
    footEl.classList.remove('hidden');
    PopupEditorToolbar.positionPopup(panel, anchorBtn); // grew: re-anchor, footer included
    panel.querySelector('.scribe-discard').addEventListener('click', (e) => { e.preventDefault(); closeOpen(); });
    panel.querySelector('.scribe-insert').addEventListener('click', (e) => {
      e.preventDefault();
      ctx.insert(text);
      closeOpen();
      _deps.showToast(t('scribeInserted'));
    });
    panel.querySelector('.scribe-replace').addEventListener('click', (e) => {
      e.preventDefault();
      const prior = ctx.snapshot();
      ctx.replace(text);
      closeOpen();
      _deps.showToast(t('scribeReplaced'), () => ctx.restore(prior));
    });
  }

  // The longest wait a rate-limit message names: 31 days, enough for a
  // monthly allowance. A longer Retry-After is no wait anyone can plan around
  // (more likely a "never" sentinel or a broken value), so it gets the
  // message without a number, as a missing one does.
  const MAX_NAMED_WAIT_SEC = 31 * 24 * 3600;

  /**
   * The server's wait as a phrase in the UI language ("in 5 minutes"), or
   * null when none should be named. Each unit takes over from one and a half
   * of it, so the count stays small: seconds up to 90, then minutes up to 90,
   * hours up to 36, then days. The count is rounded up, so a retry at the
   * named time is never early, and it names at most half again the real
   * wait. The words come from the browser's Intl.RelativeTimeFormat, which
   * puts count and unit in the form the language needs ("in 5 Minuten",
   * "5 minuutin päästä"); a language it cannot format names no wait.
   */
  function _waitPhrase(sec, locale) {
    if (typeof sec !== 'number' || !(sec > 0) || sec > MAX_NAMED_WAIT_SEC) return null;
    let value;
    let unit;
    if (sec <= 90) { value = Math.ceil(sec); unit = 'second'; }
    else if (sec <= 90 * 60) { value = Math.ceil(sec / 60); unit = 'minute'; }
    else if (sec <= 36 * 3600) { value = Math.ceil(sec / 3600); unit = 'hour'; }
    else { value = Math.ceil(sec / (24 * 3600)); unit = 'day'; }
    // Serbian is shown in Latin script; Intl's default for "sr" is Cyrillic.
    const tag = locale === 'sr' ? 'sr-Latn' : (locale || 'en');
    try {
      if (typeof Intl === 'undefined' || typeof Intl.RelativeTimeFormat !== 'function') return null;
      if (!Intl.RelativeTimeFormat.supportedLocalesOf([tag]).length) return null;
      return new Intl.RelativeTimeFormat(tag, { numeric: 'always', style: 'long' }).format(value, unit);
    } catch (_) {
      return null;
    }
  }

  function _renderError(resultEl, res, t, locale) {
    let msg;
    switch (res.error) {
      case 'NO_ENTITLEMENT': msg = t('scribeNeedsScribe'); break;
      case 'SETUP_REQUIRED': msg = t('scribeSetupFirst'); break;
      case 'DEVICE_MODE': msg = t('scribeDeviceMode'); break;
      case 'APP_VERSION':
      case 'OFF':
      case 'TIMEOUT': msg = t('scribeUnavailable'); break;
      case 'RATE_LIMITED': {
        const wait = _waitPhrase(res.retryAfterSec, locale);
        msg = wait ? t('scribeRateLimitedIn', wait) : t('scribeRateLimited');
        break;
      }
      case 'HARMFUL':
      case 'REJECTED': msg = t('scribeHarmful'); break;
      case 'TOO_LONG': msg = t('scribeTooLong'); break;
      case 'ANSWER_TOO_LONG': msg = t('scribeAnswerTooLong'); break;
      case 'PREMIUM_REQUIRED': msg = t('premiumRequired'); break;
      default: msg = t('scribeFailed');
    }
    _setHtml(resultEl, '<div class="scribe-error">' +
      _icon('M8 1.5A6.5 6.5 0 1 0 8 14.5 6.5 6.5 0 0 0 8 1.5zM7.25 4.5h1.5v5h-1.5v-5zM8 12a1 1 0 1 1 0-2 1 1 0 0 1 0 2z', 18) +
      '<span>' + _esc(msg) + '</span></div>');
  }

  // ── Public API ──

  /** One-time global wiring. deps: { sendMessage, connect, showToast, t, isPremium, setHTML } */
  function init(deps) { _deps = deps; _rechecks.clear(); }

  // A trigger that is shown but locked, by the capability reason: what its
  // click says. Proton Mail answers both with a step of its own before any
  // generation (the upsell, and the one-time setup choice).
  const LOCKED_MESSAGE = new Map([
    ['no-entitlement', 'scribeNeedsScribe'],
    ['unset', 'scribeSetupFirst'],
  ]);
  // A click on a locked trigger asks the background again, past its cache, at
  // most this often per account; clicks in between only repeat the message.
  const LOCKED_RECHECK_MS = 10 * 1000;
  // How long that check may take before the click shows the message anyway;
  // an answer after that only updates the trigger.
  const LOCKED_GRACE_MS = 1500;
  const _rechecks = new Map(); // accountId -> { at, pending }

  /**
   * Refresh a Scribe trigger button for the given editor context.
   * Decides visibility from capability and stores the ctx for click handling.
   * ctx: { accountId, recipient, sender, locale, isHtml,
   *        getText, replace, insert, snapshot, restore }
   * The ctx object is kept as given, never copied: its sender is a getter
   * read when a request goes out.
   */
  async function update(buttonEl, ctx) {
    if (!buttonEl) return;
    // Premium gate first (cheap, local).
    if (!_deps.isPremium()) { buttonEl.classList.add('hidden'); return; }
    if (!ctx || !ctx.accountId) { buttonEl.classList.add('hidden'); return; }

    // Wire the click once.
    if (!buttonEl._scribeWired) {
      buttonEl._scribeWired = true;
      _setHtml(buttonEl, SPARKLE_SVG);
      buttonEl.classList.add('scribe-trigger');
      buttonEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cur = buttonEl._scribeCtx;
        if (!cur) return;
        const wasOpen = !!_openEl;
        closeOpen();
        if (wasOpen) return;
        if (buttonEl._scribeLock) { _lockedClick(buttonEl, cur); return; }
        _portal(_buildMenu(cur, buttonEl), buttonEl);
      });
    }
    // Another account's lock does not apply to this ctx. The same account's
    // lock stays until this answer, which may be sharing a check still out.
    if (!buttonEl._scribeCtx || buttonEl._scribeCtx.accountId !== ctx.accountId) buttonEl._scribeLock = undefined;
    buttonEl._scribeCtx = ctx;
    _syncChecking(buttonEl);

    let cap;
    try { cap = await _deps.sendMessage({ type: 'AI_CAPABILITY', accountId: ctx.accountId }); }
    catch (e) { cap = { available: false, reason: 'error' }; }
    // A newer update for this button (another account or editor) wins.
    if (buttonEl._scribeCtx !== ctx) return;
    _apply(buttonEl, ctx, cap, false);
  }

  /** Show, lock or hide the trigger for a capability answer; quiet: no note. */
  function _apply(buttonEl, ctx, cap, quiet) {
    const locked = cap && !cap.available ? LOCKED_MESSAGE.get(cap.reason) : undefined;
    buttonEl._scribeCtx = ctx;
    buttonEl._scribeLock = locked;
    if (cap && cap.available) {
      buttonEl.classList.remove('hidden');
      buttonEl.title = _deps.t('scribe');
    } else if (locked) {
      // Discoverable: shown, but clicking says what is missing.
      buttonEl.classList.remove('hidden');
      buttonEl.title = _deps.t(locked);
    } else {
      // device-mode / off / app-version / error → hide (respect the user's
      // "Run on device" or "Off" choice, and the organisation's).
      buttonEl.classList.add('hidden');
      if (!quiet && cap && cap.reason === 'device-mode' && !_deviceNoteShown) {
        _deviceNoteShown = true;
        _deps.showToast(_deps.t('scribeDeviceMode'));
      }
    }
  }

  // A locked trigger was clicked. The answer it shows may be minutes old and
  // the user may just have fixed it in Proton Mail, so the background is
  // asked again past its cache: if the answer is now yes, the menu opens as
  // for any click. Meanwhile the trigger shows it is checking; an answer that
  // takes longer than LOCKED_GRACE_MS gets the message shown anyway, and then
  // only updates the trigger. Escape, or another editor popup opening,
  // cancels it the same way (the answer then only updates the trigger, and
  // Escape still reaches popup.js); leaving the editor (another message, the
  // preview or compose closing) drops the answer. A failed check changes
  // nothing.
  async function _lockedClick(buttonEl, cur) {
    const lock = buttonEl._scribeLock;
    let state = _rechecks.get(cur.accountId);
    if (!state) { state = { at: 0, pending: false, button: null }; _rechecks.set(cur.accountId, state); }
    if (state.pending) return; // the trigger already shows that its check is out
    const now = Date.now();
    if (now - state.at < LOCKED_RECHECK_MS) { _deps.showToast(_deps.t(lock)); return; }
    state.pending = true;
    state.at = now;
    state.button = buttonEl;
    _syncChecking(buttonEl);

    let left = false;
    let late = false;
    // Nothing on screen to close: passive, so Escape cancels it but still
    // reaches popup.js.
    const entry = { passive: true, close: () => { left = true; } };
    PopupEditorToolbar.registerPopup(entry);
    // The editor moved on, or its trigger is gone: nothing to show at all.
    const gone = () => buttonEl._scribeCtx !== cur || !buttonEl.isConnected || !!buttonEl.closest('.hidden');
    const grace = setTimeout(() => {
      late = true;
      if (!left && !gone()) _deps.showToast(_deps.t(lock));
    }, LOCKED_GRACE_MS);

    let cap;
    try { cap = await _deps.sendMessage({ type: 'AI_CAPABILITY', accountId: cur.accountId, force: true }); }
    catch (e) { cap = null; }
    finally {
      clearTimeout(grace);
      state.pending = false;
      PopupEditorToolbar.unregisterPopup(entry);
      _syncChecking(buttonEl);
    }
    if (gone()) return;
    // Cancelled or late: a definite answer still updates the trigger, but
    // opens nothing and says nothing.
    const quiet = left || late;
    if (!cap || (!cap.available && cap.reason === 'error')) {
      if (!quiet) _deps.showToast(_deps.t(lock));
      return;
    }
    _apply(buttonEl, cur, cap, quiet);
    if (quiet) return;
    if (cap.available) _portal(_buildMenu(cur, buttonEl), buttonEl);
    else if (buttonEl._scribeLock) _deps.showToast(_deps.t(buttonEl._scribeLock));
  }

  /** The trigger looks busy while a check it started for the account it now shows is out. */
  function _syncChecking(buttonEl) {
    const ctx = buttonEl._scribeCtx;
    const st = ctx && _rechecks.get(ctx.accountId);
    const on = !!(st && st.pending && st.button === buttonEl);
    buttonEl.classList.toggle('scribe-checking', on);
    if (on) buttonEl.setAttribute('aria-busy', 'true');
    else buttonEl.removeAttribute('aria-busy');
  }

  return { init, update, close: closeOpen };
})();
