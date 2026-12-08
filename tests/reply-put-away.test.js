/**
 * r back into a reply, and Reply clicked again to put one away.
 *
 * r (Reply) presses the Reply button, so it waits as the button does: greyed
 * out until the message, its body and the account's own addresses are in.
 * Calling the reply's opening code itself, r pressed while a message loaded
 * answered the sender instead of the Reply-To and quoted nothing, and pressed
 * while a stored reply came back at popup open, its pre-fill joined the
 * stored recipients.
 *
 * Reply clicked again puts the reply away. With nothing written it leaves no
 * draft: kept, it came back at every popup open, and closing it asked "Discard
 * draft?". With work in it, it is stored at once, the last edit included. A
 * stored draft says whether it was untouched, so a reply the popup brought
 * back untouched is put away, or left, the same way.
 *
 * The real popup.js functions, its keydown handler and the Reply button's own
 * listener run in jsdom; the rest are stand-ins (the house style of
 * tests/reply-all-own-addresses.test.js). Made-up people, example.* addresses.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const SRC = read('popup/popup.js');
const NL = String.fromCharCode(10);

/** `function name(...) { ... }` out of popup.js, skipping strings and comments. */
function lift(name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(SRC);
  if (!m) throw new Error('function not found: ' + name);
  let depth = 0;
  for (let i = SRC.indexOf('{', SRC.indexOf(') {', m.index)); i < SRC.length; i++) {
    const c = SRC[i];
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < SRC.length && SRC[j] !== c) j += SRC[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (c === '/' && SRC[i + 1] === '/') { i = SRC.indexOf('\n', i); continue; }
    if (c === '/' && SRC[i + 1] === '*') { i = SRC.indexOf('*/', i + 2) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return SRC.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}
/** A listener registration of popup.js, from its first line to its closing "  });". */
function registration(firstLine) {
  const start = SRC.indexOf(firstLine);
  const end = SRC.indexOf(NL + '  });' + NL, start);
  if (start === -1 || end === -1) throw new Error('not found: ' + firstLine);
  return SRC.slice(start, end + 6);
}
const HANDLER = registration("  document.addEventListener('keydown', async (e) => {" + NL + '    // Don');
const REPLY_BUTTON = registration("  btnReplyMode.addEventListener('click', () => {");
const FORWARD_BUTTON = registration("  btnForwardMode.addEventListener('click', () => {");

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; const p = new Promise((a) => { resolve = a; }); return { p, resolve }; };
function chips() {
  const list = [];
  let pending = '';
  return {
    clearChips() { list.length = 0; pending = ''; },
    addChip(a, n) { const x = String(a).trim().toLowerCase(); if (!x || list.some((c) => c.address === x)) return; list.push({ address: x, name: n || '' }); },
    getChips() { return list.slice(); },
    getPending() { return pending; },
    setPending(v) { pending = v || ''; },
  };
}

const ProtonSenderAlias = new Function(read('lib/sender-alias.js') + '\nreturn ProtonSenderAlias;')();
const NOREPLY = { Name: 'Shop', Address: 'noreply@shop.example' };
const SUPPORT = { Name: 'Shop support', Address: 'support@shop.example' };
const M1 = { ID: 'm1', _accountId: 'acc-a', _accountEmail: 'robin@example.com', Subject: 'Order', Time: 1, Unread: 0,
  Sender: NOREPLY, ToList: [{ Name: '', Address: 'robin@example.com' }], CCList: [], BCCList: [], AddressID: 'a1' };
// The full message has the Reply-To, which the list's metadata lacks.
const FULL = { ...M1, ReplyTo: SUPPORT, Body: '-----BEGIN PGP MESSAGE-----', DecryptedBody: '<p>Your order shipped.</p>' };
const ADDR = [{ ID: 'a1', Email: 'robin@example.com', DisplayName: 'Robin', Order: 1, CanAlias: true }];

/** The popup with one message listed. `message`: GET_MESSAGE's answer; `draft`: the stored draft; `discard`: the
 *  answer to "Discard draft?"; `format`: the reply format; `drive`: DRIVE_START_UPLOAD's answer. Timers are kept and
 *  run by runTimers(), the draft saves debounce included. */
function build({ message = async () => ({ message: FULL }), draft = null, discard = true, format = 'plaintext',
  drive = { uploadId: 'up-1' } } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const { document } = dom.window;
  const tabs = [];
  dom.window.close = () => tabs.push('window.close'); // the popup closing: here it stays, for what follows
  const el = (tag = 'div') => document.createElement(tag);
  const OTHER_ALIAS = /const OTHER_ALIAS = '([^']+)';/.exec(SRC)[1];
  const pickerEnv = { document, ProtonI18n: { t: (k) => k }, ProtonSenderAlias, OTHER_ALIAS, isPremium: () => true, requirePremium: () => true };
  const replyPicker = new Function('__env', 'const { ' + Object.keys(pickerEnv).join(', ') + ' } = __env;\n'
    + lift('_makeSenderPicker') + '\nreturn _makeSenderPicker;')(pickerEnv)(el('select'), el(), el('input'), el('p'));
  const noop = () => {};
  const slot = []; // what reached the draft slot: each stored draft, or { cleared: id }
  const asked = [];
  const timers = [];
  const env = {
    document, window: dom.window, DOMParser: dom.window.DOMParser, console,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { if (id) timers[id - 1] = null; },
    ProtonI18n: { t: (k) => k }, ProtonSenderAlias,
    ProtonDialog: { confirm: async (text) => { asked.push(text); return discard; } },
    externalContentBanner: el(), _updateReplyModeUI: noop, formatFullTime: () => '', _renderReplyState: noop,
    previewSender: el(), previewTime: el(), previewReplyState: el(), previewAvatar: el(),
    createAvatarEl: () => { const w = el(); w.appendChild(el()).className = 'msg-avatar'; return w; },
    _senderIconsAllowed: () => false, previewSubject: el(), previewTo: el(), previewLabels: el(), previewActionsEl: el(),
    _updateCanvasButton: noop, calendarInviteEl: el(), isPremium: () => true, _previewModeFor: () => 'html',
    _settings: { replyFormat: format }, btnToggleFormat: el(), _getFormatTitle: () => '', _updatePreviewModeIndicator: noop,
    _sanitizeQuoteHtml: (h) => h, showToast: noop,
    showPremiumUI: () => true, _setHTML: (t, html) => { t.innerHTML = html || ''; }, _forgetEditorUndo: noop, previewBody: el(),
    replyText: el('textarea'), replyBody: el(), previewReply: el(),
    chipForwardTo: chips(), chipReplyCc: chips(), chipReplyBcc: chips(),
    replyCcBccRows: Object.assign(el(), { className: 'hidden' }), replyFromRow: el(), previewPanel: el(), _updateNavButtons: noop,
    doAction: noop, _syncPreviewReadButton: noop,
    _renderRecipients: noop, _renderLabelsAndFolders: noop, _renderPreviewActions: noop, _renderAttachmentList: noop,
    _detectCalendarInvite: noop, _renderPreviewBody: noop, _resolveInlineImages: noop,
    replyPicker,
    composePanel: Object.assign(el(), { className: 'hidden' }), _linkWindowDone: noop, _keptDraftNotShown: noop,
    btnReplyMode: el('button'), btnReplyAllMode: el('button'), btnForwardMode: el('button'),
    requirePremium: () => true, getFlatMessageItems: () => [], getFocusedMessage: () => null,
    _savedState: { messages: [{ ...M1 }], accounts: [] }, _fetchMessage: async () => ({ message: null, gone: false }),
    openCompose: noop, _showSavedAt: noop, _historyFor: () => null, _resolveDraftCidImages: noop,
    replySendOpts: null, replyDriveShare: null, _renderReplyAttachments: noop, _clearSavedAt: noop, _noteDraftSave: noop,
    browser: { runtime: { sendMessage: (m) => {
      if (m.type === 'GET_DRAFT') return Promise.resolve(draft);
      if (m.type === 'SAVE_DRAFT') {
        slot.push(m.draft ? JSON.parse(JSON.stringify(m.draft)) : { cleared: m.onlyId });
        return Promise.resolve({ success: true });
      }
      if (m.type === 'GET_MESSAGE') return message();
      if (m.type === 'GET_ADDRESSES') return Promise.resolve(ADDR);
      if (m.type === 'DRIVE_START_UPLOAD') return typeof drive === 'function' ? drive() : Promise.resolve(drive);
      if (m.type === 'DRIVE_UPLOAD_CANCEL') { tabs.push('cancel:' + m.uploadId); return Promise.resolve(true); }
      return Promise.resolve(undefined);
    }, getURL: (p) => 'ext:/' + p }, tabs: { create: (o) => tabs.push(o.url) } },
  };
  const names = ['openPreview', 'fetchAndShowBody', '_populateReplyFrom', '_isOwnAddress', '_prefillReplyRecipients',
    '_prefillReplyBody', '_htmlToPlainText', '_escapeHtmlText', '_wantReplyFrom', '_applyReplyFromWant', 'displayDecryptedBody',
    '_setReplyActionsEnabled', '_handleReplyModeClick', '_replyRecipientsNow', '_replyHasUnsentContent', '_restoreDraft',
    '_saveDraft', '_draftReplyBody', '_scheduleDraftSave', '_clearDraft', '_leftReply', '_confirmLeavingReply', 'closePreview',
    '_openFilePicker', '_startDriveShare'];
  const src = "let _selectedMsg = null, _readWhileOpenId = null, _externalContentLoaded = false, _replyMode = 'reply', "
    + "_replyEditorOpen = false, _replyBaseline = '', _replyRecipientsBaseline = '', _rawPreviewBody = null, _previewMode = 'html', "
    + "_replyAddresses = [], _replyDeliveredTo = '', _replyFromWant = '', _inlineImages = new Map(), _openSeq = 0, "
    + "_draftId = '', _handedOffId = '', _restoringDraft = false, _linkWindow = false, _replyAttachments = [], "
    + '_draftDebounce = null, __ids = 0;\n'
    + "function _ensureDraftId() { if (!_draftId) _draftId = 'draft-' + (++__ids); return _draftId; }\n"
    + 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + names.map(lift).join('\n\n') + '\n' + HANDLER + '\n' + REPLY_BUTTON + '\n' + FORWARD_BUTTON + '\n'
    + 'return { openPreview, _restoreDraft, _saveDraft, _openFilePicker, _startDriveShare,'
    + ' state: () => ({ open: _replyEditorOpen, mode: _replyMode, draftId: _draftId }) };';
  const api = new Function('__env', src)(env);
  const press = (key) => document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const runTimers = () => { for (let i = 0; i < timers.length; i++) { const f = timers[i]; timers[i] = null; if (f) f(); } };
  const html = format === 'html';
  return {
    ...api, env, slot, asked, press, runTimers, tabs,
    to: () => env.chipForwardTo.getChips().map((c) => c.address),
    clickReply: () => env.btnReplyMode.click(),
    clickForward: () => env.btnForwardMode.click(),
    /** A line written at the top of the reply, as the user types it, in the editor of the format. */
    write: (line) => {
      if (html) env.replyBody.innerHTML = '<div>' + line + '</div>' + env.replyBody.innerHTML;
      else env.replyText.value = line + env.replyText.value;
    },
    /** The reply's text in a stored draft, in the field of the format. */
    textOf: (d) => (html ? d.replyBody : d.replyText),
  };
}

/** A reply opened on M1 and stored once by its debounced save: what the slot holds. */
async function storedUntouched(format = 'plaintext') {
  const s = build({ format });
  await s.openPreview({ ...M1 });
  await flush();
  s.press('r');
  s.runTimers();
  return s.slot[s.slot.length - 1];
}

describe('r waits for the message, as the Reply button does', () => {
  it('pressed while the message loads, it opens nothing; pressed once it is in, it answers the Reply-To with the quote', async () => {
    const msg = deferred();
    const s = build({ message: () => msg.p });
    const opening = s.openPreview({ ...M1 });
    await flush();
    expect(s.env.btnReplyMode.disabled).toBe(true);
    s.press('r');
    expect(s.state().open).toBe(false);
    expect(s.to()).toEqual([]);
    msg.resolve({ message: FULL });
    await opening;
    await flush();
    expect(s.env.btnReplyMode.disabled).toBe(false);
    expect(s.state().open).toBe(false); // the early r did not wait to run later
    s.press('r');
    expect(s.state()).toMatchObject({ open: true, mode: 'reply' });
    expect(s.to()).toEqual(['support@shop.example']);
    expect(s.env.replyText.value).toContain('Your order shipped.');
  });

  it('on a message that failed to load (Reply stays greyed out) it opens nothing', async () => {
    const s = build({ message: async () => ({ message: null }) });
    await s.openPreview({ ...M1 });
    await flush();
    expect(s.env.btnReplyMode.disabled).toBe(true);
    s.press('r');
    expect(s.state().open).toBe(false);
  });

  it('pressed while a stored forward comes back, it leaves the forward\'s recipients as they were', async () => {
    const msg = deferred();
    const draft = { type: 'reply', id: 'd0', selectedMsgId: 'm1', selectedMsgAccountId: 'acc-a', replyMode: 'forward',
      replyText: 'FYI, see below.', replyBody: '', forwardTo: [{ address: 'colleague@example.org', name: '' }], replyCc: [], replyBcc: [] };
    const s = build({ message: () => msg.p, draft });
    const restoring = s._restoreDraft();
    await flush();
    s.press('r');
    msg.resolve({ message: FULL });
    expect(await restoring).toBe(true);
    await flush();
    expect(s.state().mode).toBe('forward');
    expect(s.to()).toEqual(['colleague@example.org']);
  });
});

describe.each(['plaintext', 'html'])('a reply put away, %s', (format) => {
  it('with nothing written: the stored draft goes', async () => {
    const s = build({ format });
    await s.openPreview({ ...M1 });
    await flush();
    s.clickReply();
    s.runTimers(); // the first save, half a second after the reply opened
    expect(s.slot).toHaveLength(1);
    expect(s.slot[0]).toMatchObject({ type: 'reply', untouched: true });
    expect(s.textOf(s.slot[0])).toContain('Your order shipped.');
    s.clickReply();
    s.runTimers();
    expect(s.state().open).toBe(false);
    expect(s.slot).toEqual([s.slot[0], { cleared: s.slot[0].id }]);
  });

  it('with a line typed just before: stored at once with that line, as work', async () => {
    const s = build({ format });
    await s.openPreview({ ...M1 });
    await flush();
    s.clickReply();
    s.runTimers();
    s.write('Yes, Friday works.');
    s.clickReply(); // within the half second: the debounced save would find the editor closed
    s.runTimers();
    expect(s.state().open).toBe(false);
    expect(s.slot).toHaveLength(2);
    expect(s.slot[1]).toMatchObject({ type: 'reply', untouched: false, id: s.slot[0].id });
    expect(s.textOf(s.slot[1])).toContain('Yes, Friday works.');
  });
});

describe.each(['plaintext', 'html'])('a reply the popup brings back, %s', (format) => {
  it('stored untouched, it is still untouched: put away, it goes', async () => {
    const draft = await storedUntouched(format);
    expect(draft.untouched).toBe(true);
    const s = build({ draft, format });
    expect(await s._restoreDraft()).toBe(true);
    await flush();
    expect(s.state().open).toBe(true);
    s.clickReply();
    s.runTimers();
    expect(s.state().open).toBe(false);
    expect(s.slot).toEqual([{ cleared: draft.id }]);
  });

  it('stored untouched, it is still untouched: closed with Escape, it goes without asking', async () => {
    const draft = await storedUntouched(format);
    const s = build({ draft, format });
    await s._restoreDraft();
    await flush();
    s.press('Escape');
    await flush();
    expect(s.asked).toEqual([]);
    expect(s.slot).toEqual([{ cleared: draft.id }]);
  });

  it('stored untouched and then written in, it is work again', async () => {
    const draft = await storedUntouched(format);
    const s = build({ draft, format });
    await s._restoreDraft();
    await flush();
    s.write('One more thing.');
    s.press('Escape');
    await flush();
    expect(s.asked).toEqual(['discardDraftConfirm']);
  });

  it('stored with work in it, or by a version that did not note it, it stays work: kept when put away, asked about when closed', async () => {
    const untouched = await storedUntouched(format);
    const worked = format === 'html'
      ? { ...untouched, untouched: false, replyBody: '<div>Thanks!</div>' + untouched.replyBody }
      : { ...untouched, untouched: false, replyText: 'Thanks! ' + untouched.replyText };
    for (const draft of [worked, (({ untouched: _, ...older }) => older)(untouched)]) {
      const s = build({ draft, format });
      await s._restoreDraft();
      await flush();
      s.clickReply();
      s.runTimers();
      expect(s.slot).toHaveLength(1);
      expect(s.slot[0]).toMatchObject({ type: 'reply', untouched: false, id: draft.id });
      const t = build({ draft, format });
      await t._restoreDraft();
      await flush();
      t.press('Escape');
      await flush();
      expect(t.asked).toEqual(['discardDraftConfirm']);
    }
  });
});

describe('a reply handed off for files or links, with nothing typed', () => {
  // The paperclip and Share via Proton Drive store the reply and close the
  // popup; the picked files or the upload's links come back to that draft
  // later. Until then it is work: never dropped without asking.
  async function opened(opts) {
    const s = build(opts);
    await s.openPreview({ ...M1 });
    await flush();
    s.clickReply();
    s.runTimers();
    return s;
  }
  const last = (s) => s.slot[s.slot.length - 1];

  it('to the paperclip: stored as work and as handed off, by the hand-off and by the closing popup; restored it asks before it goes', async () => {
    const s = await opened();
    s._openFilePicker();
    s._saveDraft(); // the closing popup's pagehide flush
    expect(s.tabs).toEqual(['ext:/popup/filepicker.html?draft=' + s.slot[0].id, 'window.close']);
    expect(s.slot.slice(1).map((d) => [d.untouched, d.handedOff])).toEqual([[false, true], [false, true]]);
    const t = build({ draft: last(s) });
    await t._restoreDraft();
    await flush();
    t.press('Escape');
    await flush();
    expect(t.asked).toEqual(['discardDraftConfirm']);
  });

  it('refilled in a later popup (Reply off and on, or Forward), it is still handed off: a third popup asks too', async () => {
    const s = await opened();
    s._openFilePicker();
    for (const refill of [(p) => { p.clickReply(); p.clickReply(); }, (p) => p.clickForward()]) {
      const p2 = build({ draft: last(s) });
      await p2._restoreDraft();
      await flush();
      refill(p2);
      p2.runTimers();
      p2._saveDraft(); // that popup closing
      expect(last(p2)).toMatchObject({ type: 'reply', untouched: false, handedOff: true, id: s.slot[0].id });
      const p3 = build({ draft: last(p2) });
      await p3._restoreDraft();
      await flush();
      p3.press('Escape');
      await flush();
      expect(p3.asked).toEqual(['discardDraftConfirm']);
    }
  });

  it('to a Drive upload: stored as work and as handed off once the upload has started', async () => {
    const s = await opened();
    await s._startDriveShare('reply', {});
    expect(s.tabs).toEqual(['ext:/popup/filepicker.html?mode=drive&uploadId=up-1', 'window.close']);
    expect(last(s)).toMatchObject({ type: 'reply', untouched: false, handedOff: true });
  });

  it('a Drive upload that did not start hands nothing off: the reply stays untouched', async () => {
    const s = await opened({ drive: { error: 'DRIVE_START_FAILED' } });
    await s._startDriveShare('reply', {});
    expect(s.tabs).toEqual([]);
    s._saveDraft();
    expect(last(s)).toMatchObject({ type: 'reply', untouched: true });
    expect(last(s).handedOff).toBeUndefined();
  });

  it('a Drive upload whose answer comes after the reply was left: stopped, no picker, nothing marked', async () => {
    const upload = deferred();
    const s = await opened({ drive: () => upload.p });
    const starting = s._startDriveShare('reply', {});
    s.press('Escape'); // nothing typed: left without asking, its draft dropped
    await flush();
    upload.resolve({ uploadId: 'up-9' });
    await starting;
    expect(s.tabs).toEqual(['cancel:up-9']);
    expect(s.slot.some((d) => d.handedOff)).toBe(false);
  });

  it('a Drive upload whose answer comes after another reply was opened: stopped, and that reply stays untouched', async () => {
    const upload = deferred();
    const s = await opened({ drive: () => upload.p });
    const starting = s._startDriveShare('reply', {});
    s.press('Escape');
    await flush();
    await s.openPreview({ ...M1 });
    await flush();
    s.clickReply(); // a new reply, a new draft
    upload.resolve({ uploadId: 'up-9' });
    await starting;
    s.runTimers();
    expect(s.tabs).toEqual(['cancel:up-9']);
    expect(last(s)).toMatchObject({ type: 'reply', untouched: true });
    expect(last(s).id).not.toBe(s.slot[0].id);
  });

  it('a Drive upload whose answer comes after its reply was put away with work in it: stopped too, the reply kept unmarked', async () => {
    const upload = deferred();
    const s = await opened({ drive: () => upload.p });
    const starting = s._startDriveShare('reply', {});
    s.write('Draft for later.');
    s.clickReply(); // put away: work, so kept, its draft id unchanged
    upload.resolve({ uploadId: 'up-9' });
    await starting;
    expect(s.tabs).toEqual(['cancel:up-9']);
    expect(last(s)).toMatchObject({ type: 'reply', untouched: false, id: s.slot[0].id });
    expect(s.slot.some((d) => d.handedOff)).toBe(false);
  });

  it('the mark goes with its draft: left after asking, a reply opened again starts untouched', async () => {
    const s = await opened();
    s._openFilePicker(); // the popup stays here, as if it had not closed
    s.press('Escape');
    await flush();
    expect(s.asked).toEqual(['discardDraftConfirm']); // handed off: work
    expect(last(s)).toEqual({ cleared: s.slot[0].id });
    await s.openPreview({ ...M1 });
    await flush();
    s.clickReply();
    s.runTimers();
    expect(last(s)).toMatchObject({ type: 'reply', untouched: true });
  });
});

