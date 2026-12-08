/**
 * Leaving a reply in progress.
 *
 * The first version of this guard was wired to the preview's X button alone.
 * There are a dozen other ways out of the preview (Escape, clicking another
 * message, prev/next, archive, trash, spam, phishing, the bulk menu, the
 * accounts view), every one of which wiped the editor silently. Worse, the
 * `else` branch of _saveDraft posted `draft: null` whenever neither editor was
 * open, and closePreview/openPreview both create exactly that state, so the
 * pagehide flush then deleted the saved draft too: the text was gone with no
 * prompt and nothing to restore.
 *
 * The guard now sits inside closePreview and openPreview, so a new exit route
 * is protected by default rather than by remembering to add a call.
 *
 * Two later corrections are pinned here as well:
 *
 *  - The guard asked with window.confirm(), which Chrome ignores inside
 *    extension pages, returning a hard false. That did not merely skip the
 *    question, it made closePreview always answer "the user declined", so a
 *    reply with anything typed in it could not be closed at all. It is now an
 *    in-page modal, and therefore asynchronous.
 *  - Five destructive handlers called closePreview() and carried on regardless
 *    of the answer, so declining the prompt kept the reply open but still
 *    archived, trashed or deleted the message underneath it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const SRC = readFileSync(join(__dirname, '..', 'popup', 'popup.js'), 'utf-8');

function lift(name) {
  const start = SRC.search(new RegExp('(async )?function ' + name + '\\('));
  if (start === -1) throw new Error('function not found in popup.js: ' + name);
  let i = SRC.indexOf('{', start);
  let depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) return SRC.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

/** Build _confirmLeavingReply with its three dependencies injected. */
function build({ dirty, answer }) {
  const asked = { count: 0 };
  const body = lift('_confirmLeavingReply').replace(/^async /, '');
  const fn = new Function(
    '_replyHasUnsentContent', 'ProtonDialog', 'ProtonI18n',
    'return async ' + body + '\n;return _confirmLeavingReply;'
  )(
    () => dirty,
    { confirm: () => { asked.count++; return Promise.resolve(answer); } },
    { t: (k) => k }
  );
  return { fn, asked };
}

describe('when the reply has unsent work', () => {
  it('asks, and lets the caller proceed when the user agrees', async () => {
    const { fn, asked } = build({ dirty: true, answer: true });
    expect(await fn(false)).toBe(true);
    expect(asked.count).toBe(1);
  });

  it('asks, and aborts the caller when the user declines', async () => {
    const { fn, asked } = build({ dirty: true, answer: false });
    expect(await fn(false)).toBe(false);
    expect(asked.count).toBe(1);
  });
});

describe('when there is nothing to lose', () => {
  it('does not ask', async () => {
    const { fn, asked } = build({ dirty: false, answer: false });
    expect(await fn(false)).toBe(true);
    expect(asked.count).toBe(0);
  });
});

describe('force skips the question entirely', () => {
  it('never prompts on a forced exit, even with unsent work', async () => {
    // A completed send, a draft being restored, a dead session, or a poll
    // finding the message gone: there is nothing to abandon, or no way to stay.
    const { fn, asked } = build({ dirty: true, answer: false });
    expect(await fn(true)).toBe(true);
    expect(asked.count).toBe(0);
  });
});

describe('the guard is wired where it has to be, not on one button', () => {
  it('runs inside closePreview and openPreview', () => {
    expect(lift('closePreview')).toMatch(/await _confirmLeavingReply\(/);
    expect(lift('openPreview')).toMatch(/await _confirmLeavingReply\(/);
  });

  it('closePreview clears the in-progress flags, so it cannot prompt twice', () => {
    const close = lift('closePreview');
    expect(close).toMatch(/_replyEditorOpen\s*=\s*false/);
    expect(close).toMatch(/_replyBaseline\s*=\s*''/);
  });

  it('every forced call site is one of the six intended ones', () => {
    // Other options may ride along ({ force: true, readWhileOpen }).
    const forced = SRC.match(/\{\s*force:\s*true\b[^}]*\}/g) || [];
    expect(forced.length).toBe(6);
  });

  it('asks exactly once: the guard lives in closePreview, not also on the button', () => {
    // Moving the guard into closePreview while leaving the original on the X
    // button made it prompt twice for the same reply.
    const calls = SRC.match(/(?<!function )_replyHasUnsentContent\(\)/g) || [];
    // Inside _confirmLeavingReply, which asks; in _handleReplyModeClick, where
    // it only decides what happens to a reply its button hides; and in
    // _saveDraft, which notes it in the stored draft. Only the first asks.
    expect(calls.length).toBe(3);
    for (const name of ['_confirmLeavingReply', '_handleReplyModeClick', '_saveDraft']) {
      expect(lift(name), name).toMatch(/_replyHasUnsentContent\(\)/);
    }
    for (const name of ['_handleReplyModeClick', '_saveDraft']) {
      expect(lift(name), name).not.toMatch(/ProtonDialog|_confirmLeavingReply/);
    }
    // The X and Escape: the stored reply goes inside closePreview (_leftReply),
    // so neither drops a draft that is not the open reply's.
    expect(SRC.match(/if \(await closePreview\(\)\) _linkWindowDone\(\);/g)).toHaveLength(2);
  });

  it('the stored draft is dropped only when the close actually happened', () => {
    // closePreview resolves false when the user declines, so a cancelled close
    // must not fall through to _clearDraft.
    expect(SRC).not.toMatch(/_clearDraft\(\);\s*\n\s*await closePreview\(\);/);
  });
});

describe('a reply the user left drops its stored draft, on every way out', () => {
  // Only the X used to drop it. Archive, Trash, Spam, Phishing, Escape, the
  // accounts view or another message left it stored, and with replies to
  // messages no longer listed fetched back, the abandoned reply came back at
  // every popup open, and a mail link asked about it as an unsent draft.
  /**
   * The real exits over one reply. `recipients`: what the reply's address
   * fields hold now, against `baseRecipients`, what the editor filled in.
   * `linkWindow`: the window was opened for a mail link.
   */
  function exits({ dirty = true, answer = true, draftId = 'R1', composeOpen = false, replyOpen = true,
    recipients = [], baseRecipients = [], linkWindow = false, cc = [], bcc = [], pending = ['', '', ''], shown = true, restoring = false } = {}) {
    const dom = new JSDOM('<!DOCTYPE html><body></body>');
    const doc = dom.window.document;
    const calls = [];
    const el = (tag, hidden) => { const e = doc.createElement(tag); if (hidden) e.className = 'hidden'; return e; };
    const chips = (list, p = '') => ({ getChips: () => list.map((address) => ({ address })), getPending: () => p });
    const env = {
      document: doc,
      ProtonDialog: { confirm: async () => { calls.push('asked'); return answer; } },
      ProtonI18n: { t: (k) => k },
      composePanel: el('div', !composeOpen), previewPanel: el('div'), previewBody: el('div'),
      replyBody: Object.assign(el('div'), { innerHTML: dirty ? '<p>typed</p>' : '<p></p>' }),
      replyText: { value: '' }, replySendOpts: null, replyDriveShare: null,
      chipForwardTo: chips(recipients, pending[0]), chipReplyCc: chips(cc, pending[1]), chipReplyBcc: chips(bcc, pending[2]),
      _settings: { replyFormat: 'html' },
      _renderReplyAttachments: () => {},
      _clearDraft: (onlyId) => calls.push('clearDraft:' + onlyId),
      _linkWindowDone: () => calls.push('linkWindowDone'),
      _keptDraftNotShown: () => calls.push('keptDraftNotShown'),
      _getNextMsgForAdvance: () => null,
      doAction: (type) => calls.push(type),
      showToast: () => {},
      setTimeout: () => 0,
    };
    const base = JSON.stringify([[baseRecipients, ''], [[], ''], [[], '']]);
    const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + 'let _selectedMsg = ' + (shown ? "{ ID: 'M', _accountId: 'a' }" : 'null') + ', _readWhileOpenId = null, _replyAttachments = [], _restoringDraft = ' + restoring + ','
      + ' _replyEditorOpen = ' + replyOpen + ", _replyBaseline = '<p></p>', _handedOffId = '', _draftId = " + JSON.stringify(draftId) + ','
      + ' _replyRecipientsBaseline = ' + JSON.stringify(base) + ', _linkWindow = ' + linkWindow + ';\n'
      + ['_replyRecipientsNow', '_confirmLeavingReply', '_replyHasUnsentContent', '_leftReply', 'closePreview', 'handleArchive'].map(lift).join('\n')
      + '\nreturn { closePreview, handleArchive };';
    return { ...new Function('__env', src)(env), calls };
  }
  const click = { stopPropagation() {} };

  it('Archive with "Discard": the reply\'s own draft goes, a link window\'s mail ends, the message is filed', async () => {
    const x = exits();
    await x.handleArchive(click, 'M', 'a');
    expect(x.calls).toEqual(['asked', 'clearDraft:R1', 'linkWindowDone', 'ARCHIVE']);
  });

  it('declined: the reply, its draft and the message all stay', async () => {
    const x = exits({ answer: false });
    await x.handleArchive(click, 'M', 'a');
    expect(x.calls).toEqual(['asked']);
  });

  it('nothing typed: no question, and its draft goes with it', async () => {
    const x = exits({ dirty: false });
    expect(await x.closePreview()).toBe(true);
    expect(x.calls).toEqual(['clearDraft:R1', 'linkWindowDone']);
  });

  it('recipients typed or taken out are work too: asked first, kept on Keep, dropped on Discard', async () => {
    // A forward starts with no recipients and an empty body: addresses typed
    // into it were dropped without a question.
    const keep = exits({ dirty: false, recipients: ['alice@example.org'], answer: false });
    expect(await keep.closePreview()).toBe(false);
    expect(keep.calls).toEqual(['asked']);
    const discard = exits({ dirty: false, recipients: ['alice@example.org'], answer: true });
    expect(await discard.closePreview()).toBe(true);
    expect(discard.calls).toEqual(['asked', 'clearDraft:R1', 'linkWindowDone']);
    // Reply all with one prefilled address taken out.
    const trimmed = exits({ dirty: false, recipients: ['a@example.org'], baseRecipients: ['a@example.org', 'b@example.org'], answer: false });
    expect(await trimmed.closePreview()).toBe(false);
    // As filled in, and nothing typed: no question.
    const untouched = exits({ dirty: false, recipients: ['a@example.org'], baseRecipients: ['a@example.org'] });
    expect(await untouched.closePreview()).toBe(true);
    expect(untouched.calls).not.toContain('asked');
  });

  it('a reply left before its first save leaves the slot to the older draft in it', async () => {
    const x = exits({ dirty: false, draftId: '' });
    expect(await x.closePreview()).toBe(true);
    expect(x.calls).toEqual(['linkWindowDone']);
  });

  it('with a compose open on top, the slot holds the compose: it stays', async () => {
    const x = exits({ dirty: false, composeOpen: true });
    await x.closePreview();
    expect(x.calls).not.toContain('clearDraft:R1');
  });

  it('forced exits keep it: a restore, a poll finding the message gone, a dead session, a send that cleared it', async () => {
    const x = exits();
    expect(await x.closePreview({ force: true })).toBe(true);
    expect(x.calls).toEqual([]);
  });

  it('no reply open: nothing to drop; a link window lets go all the same (its reply was hidden first)', async () => {
    const plain = exits({ replyOpen: false });
    await plain.closePreview();
    expect(plain.calls).toEqual([]);
    const linked = exits({ replyOpen: false, linkWindow: true });
    await linked.closePreview();
    expect(linked.calls).toEqual(['linkWindowDone']);
  });

  it('a CC or BCC chip added, or an address still being typed in any field, asks first', async () => {
    for (const extra of [{ cc: ['cc@example.org'] }, { bcc: ['bcc@example.org'] }, { pending: ['bob@example.org', '', ''] },
      { pending: ['', 'carol@ex', ''] }, { pending: ['', '', 'dave'] }]) {
      const x = exits({ dirty: false, answer: false, ...extra });
      expect(await x.closePreview(), JSON.stringify(extra)).toBe(false);
      expect(x.calls, JSON.stringify(extra)).toEqual(['asked']);
    }
    // Spaces alone are no address.
    const blank = exits({ dirty: false, pending: ['   ', '', ''] });
    expect(await blank.closePreview()).toBe(true);
    expect(blank.calls).not.toContain('asked');
  });

  it('a link window closed by force with its reply hidden (Reply clicked off, then the message left the list) lets go', async () => {
    const x = exits({ replyOpen: false, linkWindow: true });
    expect(await x.closePreview({ force: true })).toBe(true);
    expect(x.calls).toEqual(['linkWindowDone']);
  });

  it('a link window still writing its compose keeps the guard, forced or not', async () => {
    const c = exits({ replyOpen: false, linkWindow: true, composeOpen: true });
    await c.closePreview();
    await c.closePreview({ force: true });
    expect(c.calls).toEqual([]);
  });

  it('a link window closed by force while its kept reply is still being restored (its body loading): kept, and it says so', async () => {
    const x = exits({ replyOpen: false, linkWindow: true, restoring: true });
    expect(await x.closePreview({ force: true })).toBe(true);
    expect(x.calls).toEqual(['keptDraftNotShown']);
    // Not forced (Escape, the X): it lets go, and the restore then shows nothing.
    const y = exits({ replyOpen: false, linkWindow: true, restoring: true });
    await y.closePreview();
    expect(y.calls).toEqual(['linkWindowDone']);
  });

  it('a link window showing nothing yet (its kept reply still being fetched) keeps the guard when the user acts in its inbox', async () => {
    // The Accounts button, or Archive or Trash on a list row, all run closePreview.
    // During the message fetch the restore is running (_restoringDraft set);
    // during the short wait for the draft itself (GET_DRAFT) it is not yet.
    for (const restoring of [false, true]) {
      const x = exits({ replyOpen: false, linkWindow: true, shown: false, restoring });
      await x.closePreview();
      await x.closePreview({ force: true });
      expect(x.calls, 'restoring ' + restoring).toEqual([]);
    }
  });

  it('a link window closed by force on its kept reply (the message gone from the list, a sign-in): kept, and it says so', async () => {
    const x = exits({ linkWindow: true });
    expect(await x.closePreview({ force: true })).toBe(true);
    expect(x.calls).toEqual(['keptDraftNotShown']);
  });

  it('opening another message is a way out too, and so is any caller of closePreview', () => {
    // The release sits inside the block for an open that is not forced.
    expect(lift('openPreview')).toMatch(/if \(!await _confirmLeavingReply\(opts && opts\.force\)\) return;\s*if \(!\(opts && opts\.force\)\) \{\s*if \(_replyEditorOpen\) _leftReply\(\);\s*(?:\/\/[^\n]*\n\s*)*else if \(_selectedMsg && composePanel\.classList\.contains\('hidden'\)\) _linkWindowDone\(\);\s*\}/);
    expect(lift('closePreview')).toMatch(/if \(!await _confirmLeavingReply\(forced\)\) return false;[\s\S]*?if \(!forced && _replyEditorOpen\) _leftReply\(\);/);
  });

  it('recipients the editor filled in are no work: Reply, Reply all and Forward, and switching between them, ask nothing', () => {
    const chips = (list) => ({ getChips: () => list.map((address) => ({ address })), getPending: () => '' });
    const lists = { to: [], cc: [] };
    const env = {
      previewReply: { classList: { contains: () => false } }, replyBody: { innerHTML: '' }, replyText: { value: '' },
      chipForwardTo: chips(lists.to), chipReplyCc: chips(lists.cc), chipReplyBcc: chips([]),
      replySendOpts: null, _settings: { replyFormat: 'html' }, setTimeout: () => 0,
      _scheduleDraftSave: () => {}, _updateReplyModeUI: () => {}, _prefillReplyBody: () => {}, __lists: lists,
    };
    const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + "let _replyMode = 'reply', _replyEditorOpen = false, _replyBaseline = '', _replyRecipientsBaseline = '', _replyAttachments = [], _handedOffId = '';\n"
      // As the real one fills them: the sender, everyone else too for reply all, nobody for a forward.
      + 'function _prefillReplyRecipients() {\n'
      + "  __lists.to.length = 0; __lists.cc.length = 0;\n"
      + "  if (_replyMode !== 'forward') __lists.to.push('sender@example.org');\n"
      + "  if (_replyMode === 'replyAll') __lists.cc.push('other@example.org');\n"
      + '}\n'
      + ['_replyRecipientsNow', '_replyHasUnsentContent', '_handleReplyModeClick'].map(lift).join('\n')
      + '\nreturn { click: _handleReplyModeClick, dirty: _replyHasUnsentContent };';
    const r = new Function('__env', src)(env);
    for (const mode of ['reply', 'replyAll', 'forward', 'reply']) {
      r.click(mode);
      expect(r.dirty(), mode).toBe(false);
    }
    // One typed: work.
    lists.to.push('typed@example.org');
    expect(r.dirty()).toBe(true);
  });

  describe('Reply clicked again, which hides the editor', () => {
    // A reply hidden with nothing written stayed stored: the next popup open
    // brought it back, and closing it there asked "Discard draft?". One with
    // work in it lost what was typed in the last half second: the debounced
    // save found the editor closed. (A run with the real save and restore:
    // tests/reply-put-away.test.js.)
    function editor({ composeOpen = false } = {}) {
      const calls = [];
      const chips = () => ({ getChips: () => [], getPending: () => '' });
      const env = {
        previewReply: { classList: { contains: () => false } }, replyBody: { innerHTML: '' }, replyText: { value: '' },
        chipForwardTo: chips(), chipReplyCc: chips(), chipReplyBcc: chips(),
        replySendOpts: null, _settings: { replyFormat: 'html' }, setTimeout: () => 0,
        clearTimeout: (t) => calls.push('clearTimeout:' + t),
        _scheduleDraftSave: () => {}, _updateReplyModeUI: () => {}, _prefillReplyBody: () => {}, _prefillReplyRecipients: () => {},
        composePanel: { classList: { contains: (c) => (c === 'hidden' ? !composeOpen : false) } },
        _clearDraft: (id) => calls.push('clearDraft:' + id), __calls: calls,
      };
      const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
        + "let _replyMode = 'reply', _replyEditorOpen = false, _replyBaseline = '', _replyRecipientsBaseline = '', _replyAttachments = [], _draftId = '', _handedOffId = '', _draftDebounce = 'timer';\n"
        // The save reads the live editor: it must run while the editor is still open.
        + "function _saveDraft() { __calls.push('saveDraft:' + (_replyEditorOpen ? 'open' : 'closed') + ':' + replyBody.innerHTML); }\n"
        + ['_replyRecipientsNow', '_replyHasUnsentContent', '_handleReplyModeClick'].map(lift).join('\n')
        + '\nreturn { click: _handleReplyModeClick, saved: (id) => { _draftId = id; }, open: () => _replyEditorOpen };';
      return { r: new Function('__env', src)(env), env, calls };
    }

    it('with nothing written drops its stored draft', () => {
      const e = editor();
      e.r.click('reply');
      e.r.saved('d1'); // the first save, half a second after the editor opened
      e.r.click('reply');
      expect(e.r.open()).toBe(false);
      expect(e.calls).toEqual(['clearDraft:d1']);
    });

    it('with work in it keeps it, stored at once as it stands, the last edit included', () => {
      const e = editor();
      e.r.click('reply');
      e.r.saved('d1');
      e.env.replyBody.innerHTML = 'Thanks, see you then.';
      e.r.click('reply');
      expect(e.r.open()).toBe(false);
      expect(e.calls).toEqual(['clearTimeout:timer', 'saveDraft:open:Thanks, see you then.']);
    });

    it('before its first save has nothing stored to drop', () => {
      const e = editor();
      e.r.click('reply');
      e.r.click('reply');
      expect(e.calls).toEqual([]);
    });

    it('leaves the one draft slot alone while a new message is being written', () => {
      const e = editor({ composeOpen: true });
      e.r.click('reply');
      e.r.saved('d1');
      e.r.click('reply');
      expect(e.calls).toEqual([]);
    });

    it('switching to another mode drops nothing', () => {
      const e = editor();
      e.r.click('reply');
      e.r.saved('d1');
      e.r.click('forward');
      expect(e.r.open()).toBe(true);
      expect(e.calls).toEqual([]);
    });
  });

  it('every message opened or closed starts its reply from no recipients baseline', () => {
    // So a restored reply's recipients, which the user chose, count as work
    // (unless the draft says it was stored untouched: tests/reply-put-away.test.js).
    expect(lift('openPreview')).toMatch(/_replyBaseline = '';\s*_replyRecipientsBaseline = '';/);
    expect(lift('closePreview')).toMatch(/_replyBaseline = '';\s*_replyRecipientsBaseline = '';/);
  });

  describe('openPreview, run as it is', () => {
    function opener({ replyOpen = false, composeOpen = false, shown = true } = {}) {
      const doc = new JSDOM('<!DOCTYPE html><body></body>').window.document;
      const calls = [];
      const noop = () => {};
      const el = (cls) => { const e = doc.createElement('div'); if (cls) e.className = cls; return e; };
      const env = {
        document: doc, ProtonI18n: { t: (k) => k }, _confirmLeavingReply: async () => true,
        previewSender: el(), previewTime: el(), previewReplyState: el(), externalContentBanner: el(),
        previewAvatar: el(), previewSubject: el(), previewTo: el(), previewLabels: el(), previewActionsEl: el(),
        previewBody: el(), previewPanel: el(), calendarInviteEl: el(), btnToggleFormat: el(),
        replyText: doc.createElement('textarea'), replyBody: el(), replyCcBccRows: el(), replyFromRow: el(),
        createAvatarEl: () => { const w = el(); w.appendChild(el('msg-avatar')); return w; },
        _renderReplyState: noop, _updateReplyModeUI: noop, formatFullTime: () => '', _senderIconsAllowed: () => false,
        _updateCanvasButton: noop, _getFormatTitle: () => '', _previewModeFor: () => 'html', _updatePreviewModeIndicator: noop,
        showPremiumUI: () => true, isPremium: () => true, _settings: {}, _setHTML: noop, _forgetEditorUndo: noop,
        chipForwardTo: { clearChips: noop }, chipReplyCc: { clearChips: noop }, chipReplyBcc: { clearChips: noop },
        replyPicker: { clear: noop }, _wantReplyFrom: noop, _updateNavButtons: noop, fetchAndShowBody: async () => {},
        doAction: noop, _setReplyActionsEnabled: noop, composePanel: el(composeOpen ? '' : 'hidden'),
        _leftReply: () => calls.push('leftReply'), _linkWindowDone: () => calls.push('linkWindowDone'),
      };
      const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
        + 'let _selectedMsg = ' + (shown ? "{ ID: 'M' }" : 'null') + ", _readWhileOpenId = null, _externalContentLoaded = false, _replyMode = 'reply',"
        + ' _replyEditorOpen = ' + replyOpen + ", _replyBaseline = '', _replyRecipientsBaseline = '', _rawPreviewBody = null,"
        + " _previewMode = 'html', _replyAddresses = [], _openSeq = 0, _draftId = 'D1';\n"
        + lift('openPreview') + '\nreturn { openPreview, draftId: () => _draftId };';
      const api = new Function('__env', src)(env);
      const msg = { ID: 'N', Subject: 's', Time: 1, Sender: { Name: 'A', Address: 'a@example.org' } };
      return { open: (opts) => api.openPreview(msg, opts), calls, draftId: api.draftId };
    }

    it('another message lets a link window go; a forced open (a restore, a pop-out) does not', async () => {
      const next = opener();
      await next.open();
      expect(next.calls).toEqual(['linkWindowDone']);
      const forced = opener();
      await forced.open({ force: true });
      await forced.open({ force: true, readWhileOpen: true });
      expect(forced.calls).toEqual([]);
      const reply = opener({ replyOpen: true });
      await reply.open();
      expect(reply.calls).toEqual(['leftReply']);
      const compose = opener({ composeOpen: true });
      await compose.open();
      expect(compose.calls).toEqual([]);
    });

    it('a window that showed nothing yet (still taking its mail) does not let go on the first message it opens', async () => {
      const first = opener({ shown: false });
      await first.open();
      expect(first.calls).toEqual([]);
    });

    it('a message opened under an open compose keeps the compose\'s id; otherwise the reply starts with none', async () => {
      // A pop-out's deep link under a restored compose: sending it must still
      // clear the slot by its id.
      const under = opener({ composeOpen: true });
      await under.open({ force: true });
      expect(under.draftId()).toBe('D1');
      const plain = opener();
      await plain.open();
      expect(plain.draftId()).toBe('');
    });
  });

  it('Move to folder and Snooze on the open message ask first, as Archive does, and stop on Keep', () => {
    expect(SRC).toMatch(/item\.addEventListener\('click', async \(ev\) => \{\s*ev\.stopPropagation\(\);[\s\S]{0,300}?if \(_selectedMsg && _selectedMsg\.ID === msg\.ID && !await closePreview\(\)\) return;\s*if \(_settings\.autoMarkReadOnMoveToFolder\)/);
    expect(SRC).toMatch(/if \(_selectedMsg && conversationIds\.includes\(_selectedMsg\.ConversationID\) && !await closePreview\(\)\) return;\s*const snoozeUntil/);
    // The targets are read before the question: a click on it clears them.
    expect(SRC).toMatch(/const conversationIds = _snoozeTargetConversationIds;\s*const accountId = _snoozeTargetAccountId;/);
  });
});

describe('the answer is asynchronous now, and every caller waits for it', () => {
  it('closePreview and the guard are async', () => {
    expect(SRC).toMatch(/async function closePreview\(/);
    expect(SRC).toMatch(/async function _confirmLeavingReply\(/);
  });

  it('no call site reads closePreview() as if it answered immediately', () => {
    // `if (closePreview())` on a promise is always truthy: the reply would be
    // discarded no matter what the user chose.
    const unawaited = [];
    SRC.split('\n').forEach((line, i) => {
      if (!/closePreview\(/.test(line)) return;
      if (/^\s*(\/\/|\*)/.test(line)) return;          // comment
      if (/async function closePreview\(/.test(line)) return; // the definition
      if (/await closePreview\(/.test(line)) return;
      // Bare `closePreview({ force: true });` as a statement is fine: forced
      // exits cannot prompt, so there is no answer worth waiting for.
      if (/^\s*(if \([^)]*\) )?closePreview\(\{ force: true \}\);\s*$/.test(line)) return;
      unawaited.push(`${i + 1}: ${line.trim()}`);
    });
    expect(unawaited).toEqual([]);
  });

  it('the guard asks through the in-page dialog, never window.confirm', () => {
    const guard = lift('_confirmLeavingReply');
    expect(guard).toMatch(/ProtonDialog\.confirm\(/);
    expect(guard).not.toMatch(/[^.\w]confirm\(/);
  });
});

describe('declining the prompt cancels the action, not just the close', () => {
  // Archiving the message while its reply stays open lost the draft anyway and
  // filed away mail the user had not finished answering.
  const HANDLERS = [
    'handleArchive',
    'handleTrash',
    'handleMoveToSpam',
    'handleDeletePermanently',
    'handleReportPhishing',
  ];

  for (const name of HANDLERS) {
    it(`${name} aborts when the user keeps the reply`, () => {
      const fn = lift(name);
      expect(fn, name).toMatch(/if \(!await closePreview\(\)\) return;/);
      // and it does so before touching the message
      const guardAt = fn.indexOf('if (!await closePreview()) return;');
      const actionAt = fn.indexOf('doAction(');
      expect(guardAt, name).toBeGreaterThan(-1);
      expect(actionAt, name).toBeGreaterThan(guardAt);
    });
  }

  it('every bulk action, and the accounts button, does the same', () => {
    // Five single-message handlers, six callbacks behind the bulk menu
    // (archive, trash, delete permanently, move to folder, spam, phishing),
    // and the header button that leaves the inbox for the accounts screen.
    const guarded = SRC.match(/if \(!await closePreview\(\)\) return;/g) || [];
    expect(guarded.length).toBe(HANDLERS.length + 6 + 1);
  });

  it('showAccountsView itself stays synchronous and forced', () => {
    // Making it async broke its two programmatic callers: both set
    // loginUsername.value straight after calling it, and the deferred body
    // clears that field, so the pre-filled address was wiped on re-auth. The
    // asking belongs on the button the user actually clicked.
    const fn = lift('showAccountsView');
    expect(SRC).toMatch(/\n {2}function showAccountsView\(/);
    expect(fn).toMatch(/closePreview\(\{ force: true \}\)/);
    expect(fn).not.toMatch(/await closePreview\(\)/);
  });

  it('no destructive path still calls closePreview and ignores it', () => {
    expect(SRC).not.toMatch(/^\s*closePreview\(\);\s*$/m);
  });
});

describe('a draft is never erased just because nothing is open', () => {
  it('_saveDraft returns instead of posting draft:null', () => {
    // closePreview nulls _selectedMsg and openPreview clears _replyEditorOpen,
    // so this branch is on every exit path; posting null here deleted the draft
    // that exists precisely to survive the popup closing.
    const save = lift('_saveDraft');
    expect(save).not.toMatch(/draft:\s*null/);
  });

  it('only _clearDraft drops a stored draft', () => {
    expect(lift('_clearDraft')).toMatch(/draft:\s*null/);
  });
});

describe('a failed draft save is no longer silent', () => {
  // Both ends swallowed their errors, so a rejected storage write looked
  // exactly like a successful one. The extension's own comment records this
  // eating an entire reply when an embedded photo blew the 10 MB quota.
  const BG = readFileSync(join(__dirname, '..', 'background', 'background.js'), 'utf-8');

  it('the popup reads the answer instead of discarding it', () => {
    const save = lift('_saveDraft');
    expect(save).toMatch(/_noteDraftSave\(/);
    expect(save).not.toMatch(/SAVE_DRAFT', draft \}\)\.catch\(\(\) => \{\}\)/);
  });

  it('a rejected send counts as a failure, not a shrug', () => {
    const save = lift('_saveDraft');
    expect(save).toMatch(/\.catch\(\(err\) => _noteDraftSave\(false/);
  });

  it('the user is told, once, rather than on every keystroke', () => {
    const note = lift('_noteDraftSave');
    expect(note).toMatch(/showToast\(ProtonI18n\.t\('draftSaveFailed'\)\)/);
    expect(note).toMatch(/if \(!_draftSaveHealthy\) return;/);
  });

  it('recovery is noticed, so a later failure warns again', () => {
    // Matched on the two things that carry the behaviour rather than the exact
    // one-line form, which stopped holding when the success branch grew to
    // also update the "Saved at HH:MM" label.
    const fn = lift('_noteDraftSave');
    expect(fn).toMatch(/if \(ok\) \{/);
    expect(fn).toMatch(/_draftSaveHealthy = true;/);
    expect(fn).toMatch(/return;/);
  });

  it('the background records why it failed and passes the reason back', () => {
    const at = BG.indexOf("case 'SAVE_DRAFT':");
    expect(at).toBeGreaterThan(-1);
    const block = BG.slice(at, at + 1400);
    expect(block).toMatch(/ProtonDiag\.record\('draft\.save\.fail'/);
    expect(block).toMatch(/sendResponse\(\{ success: false, error: reason \}\)/);
    expect(block).not.toMatch(/catch\(\(\) => sendResponse\(\{ success: false \}\)\)/);
  });

  it('the diagnostic record carries no message content', () => {
    // The log is exportable, so it must never carry the draft itself.
    const at = BG.indexOf("ProtonDiag.record('draft.save.fail'");
    // Only the FIELDS object, not the event name, which legitimately says
    // "draft".
    const open = BG.indexOf('{', at);
    const fields = BG.slice(open, BG.indexOf('}', open) + 1);
    expect(fields).toMatch(/reason:/);
    expect(fields).not.toMatch(/body|subject|message\.draft|\bdraft\b/);
  });

  it('logging failure cannot itself break the save path', () => {
    const at = BG.indexOf("case 'SAVE_DRAFT':");
    expect(BG.slice(at, at + 1400)).toMatch(/try \{ ProtonDiag\.record[\s\S]*?\} catch/);
  });

  it('the warning string exists in English', () => {
    const I18N = readFileSync(join(__dirname, '..', 'lib', 'i18n.js'), 'utf-8');
    expect(I18N).toMatch(/draftSaveFailed: '[^']+'/);
  });
});

describe('the draft survives the popup going away', () => {
  it('flushes on visibilitychange as well as pagehide', () => {
    // pagehide was the only flush point in the entire popup. One missed event
    // and everything since the last debounce tick was gone.
    expect(SRC).toMatch(/addEventListener\('pagehide', _flushDrafts\)/);
    expect(SRC).toMatch(/addEventListener\('visibilitychange'/);
  });

  it('only flushes when the page is actually being hidden', () => {
    const at = SRC.indexOf("addEventListener('visibilitychange'");
    expect(SRC.slice(at, at + 200)).toMatch(/visibilityState === 'hidden'/);
  });

  it('both signals run the same save, message and account draft alike', () => {
    const fn = lift('_flushDrafts');
    expect(fn).toMatch(/_saveDraft\(\)/);
    expect(fn).toMatch(/_saveAccountDraft\(\)/);
  });
});

describe('the restore guard cannot leak', () => {
  // _saveDraft returns early while _restoringDraft is set. It used to be
  // cleared at eight separate exit points; any future early return added
  // inside that try, or a throw in the catch, would have left it set for the
  // life of the popup, silently disabling every later save.
  const restore = lift('_restoreDraft');

  it('is set exactly once and cleared exactly once', () => {
    expect((SRC.match(/_restoringDraft = true/g) || [])).toHaveLength(1);
    // Excluding the `let` declaration, which is not a reset.
    expect((SRC.match(/(?<!let )_restoringDraft = false/g) || [])).toHaveLength(1);
  });

  it('is cleared in a finally, not on each exit path', () => {
    expect(restore).toMatch(/\} finally \{[\s\S]*?_restoringDraft = false;[\s\S]*?\}/);
  });

  it('the clear comes after the catch, so a failed restore still releases it', () => {
    expect(restore.indexOf('catch')).toBeLessThan(restore.indexOf('finally'));
  });

  it('every early return inside the restore is now bare', () => {
    // A `return` that also had to remember the flag was the fragile part.
    expect(restore).not.toMatch(/_restoringDraft = false; return/);
  });
});

describe('a half-typed address survives the popup closing', () => {
  // Only chips were persisted, so an address still being typed was dropped:
  // the blur handler that would commit it runs on a 150ms timer that never
  // fires once the document is torn down.
  //
  // The first attempt committed pending input inside _saveDraft. That runs on
  // a 500ms debounce, so pausing mid-word turned the partial text into an
  // invalid chip and the field went red while you were still typing in it.
  // The text is now saved AS TEXT and put back in the box on restore.
  const save = lift('_saveDraft');
  const restore = lift('_restoreDraft');

  it('_saveDraft never commits pending input', () => {
    expect(save).not.toMatch(/commitPending/);
  });

  it('it stores the raw text of every recipient field', () => {
    for (const f of ['composeToPending', 'composeCcPending', 'composeBccPending',
      'forwardToPending', 'replyCcPending', 'replyBccPending']) {
      expect(save, f).toContain(f);
    }
  });

  it('restore puts that text back in the input, not into a chip', () => {
    for (const c of ['chipTo', 'chipCc', 'chipBcc', 'chipForwardTo', 'chipReplyCc', 'chipReplyBcc']) {
      expect(restore, c).toContain(c + '.setPending(');
    }
    // The pending text goes back as text; only real chips go through addChip.
    expect(restore).toContain('.addChip(');
  });

  it('the chip input exposes the pending text without altering it', () => {
    const api = SRC.slice(SRC.indexOf('return {\n      addChip, getChips'), SRC.indexOf('return {\n      addChip, getChips') + 400);
    expect(api).toMatch(/getPending: \(\) => inputEl\.value/);
    expect(api).toMatch(/setPending: \(v\) => \{ inputEl\.value = v \|\| ''; \}/);
  });

  it('committing on a debounced save is not reintroduced', () => {
    // The regression that made the recipient field unusable.
    expect(lift('_scheduleDraftSave')).not.toMatch(/commitPending/);
  });
});
