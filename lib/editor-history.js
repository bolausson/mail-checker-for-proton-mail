/**
 * Undo history that survives the popup being closed.
 *
 * An extension popup is destroyed the moment it loses focus, and it comes back
 * as a BRAND NEW document. The browser's own undo stack belongs to that
 * document, so it starts empty every time: after reopening, Ctrl+Z did nothing
 * at all, for typing as much as for an image resize. Nothing can keep the
 * native stack alive across that, so the only way to offer undo afterwards is
 * to have saved the states ourselves.
 *
 * This is deliberately a FALLBACK, not a replacement. Native undo is better
 * than anything reimplemented here: it knows about word boundaries, IME
 * composition and caret placement. So undo() asks the browser first and only
 * steps through saved states when the browser says it has nothing left. In
 * practice that means the native stack covers edits made since the popup
 * opened, and this covers everything before it.
 *
 * States are whole snapshots of the editor markup, which is the only form that
 * survives serialisation into the draft. That is affordable because a saved
 * draft references its images as `cid:` parts rather than inline data: URIs,
 * so a snapshot is normally a few kilobytes. Right after a paste it can be
 * megabytes, which is what the size budget is for: an oversized state is
 * skipped rather than stored, and undo simply has one fewer step.
 */
const ProtonEditorHistory = (() => {
  'use strict';

  // Deep enough to be useful, shallow enough that the draft stays small.
  // Raised once it was clear how coarse the first version felt: recording only
  // on the draft-save debounce meant several lines typed without a pause
  // collapsed into ONE step, and a single Ctrl+Z threw all of them away.
  const MAX_STATES = 80;
  // Idle gap after the last keystroke before a state is recorded. Short enough
  // to break a paragraph into several steps, long enough not to store one per
  // character. Deliberately NOT tied to the draft-save debounce: they answer
  // different questions.
  const IDLE_MS = 400;
  // A single snapshot bigger than this is not recorded. Hit when an image has
  // just been pasted and is still an inline data: URI.
  const MAX_STATE_BYTES = 512 * 1024;
  // Total across all states, so a long editing session cannot grow the draft
  // without bound.
  const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

  /**
   * @param {object} opts
   *   getHtml  - read the editor's current markup
   *   setHtml  - write markup back (the caller's own sanitising setter)
   *   exec     - run a native editing command, returning whether it changed
   *              anything. Injected so it can be tested without a browser.
   */
  function create(opts) {
    const o = opts || {};
    const getHtml = o.getHtml || (() => '');
    const setHtml = o.setHtml || (() => {});
    const exec = o.exec || (() => false);

    let states = [];
    let cursor = -1; // index of the state the editor is currently showing
    // The browser's own undo or redo has changed the editor since the history last knew which state
    // it shows. The states are snapshots in the order they were saved; the browser's steps are not
    // among them, so after one the editor may show a state from anywhere, or none of them.
    let drift = false;

    const size = (s) => (s ? s.length : 0);

    function trim() {
      if (states.length > MAX_STATES) {
        const drop = states.length - MAX_STATES;
        states.splice(0, drop);
        cursor -= drop;
      }
      let total = states.reduce((n, s) => n + size(s), 0);
      // Oldest first: the far end of the history is the least valuable.
      while (states.length > 1 && total > MAX_TOTAL_BYTES) {
        total -= size(states[0]);
        states.shift();
        cursor -= 1;
      }
      if (cursor < 0) cursor = states.length ? 0 : -1;
    }

    /** The saved state at or before the cursor that the editor shows, or -1. */
    const _shownAtOrBefore = (html) => (cursor >= 0 ? states.lastIndexOf(html, cursor) : -1);

    /** Record the current markup, if it is new and not too big. */
    function record() {
      const html = getHtml();
      if (html === null || html === undefined) return false;
      if (size(html) > MAX_STATE_BYTES) return false;
      // Saved or not, the history knows from here on which state the editor shows.
      drift = false;
      if (states.length && states[cursor] === html) return false;
      // A new edit invalidates anything that was ahead of the cursor, exactly
      // as a normal undo stack does.
      if (cursor < states.length - 1) states = states.slice(0, cursor + 1);
      states.push(html);
      cursor = states.length - 1;
      trim();
      return true;
    }

    /**
     * Step back one saved state from what the editor shows. Markup not saved yet (an edit, a
     * change made by script) is saved first, so a step forward comes back to it; too big to save,
     * it is not stepped away from at all. After the browser's own undo, the step goes from the
     * saved state the editor shows, and not at all from one never saved: that is the start of
     * what the browser undid, and a saved state ahead of it would bring back undone text.
     * @returns {boolean} whether it moved.
     */
    function stepBack() {
      const html = getHtml();
      if (cursor < 0 || states[cursor] !== html) {
        if (drift) {
          const i = _shownAtOrBefore(html);
          if (i === -1) return false;
          cursor = i;
        } else if (!record()) {
          return false;
        }
      }
      if (cursor <= 0) return false;
      cursor -= 1;
      drift = false;
      setHtml(states[cursor]);
      return true;
    }

    /**
     * Step forward one saved state: only from the very state the history last put or found in
     * the editor. After the browser's own undo or redo the history cannot tell what lies ahead
     * of the editor, and from an edit not saved yet nothing does (it is saved now, which drops
     * what was ahead). @returns {boolean} whether it moved.
     */
    function stepForward() {
      if (drift) return false;
      if (cursor < 0 || states[cursor] !== getHtml()) {
        record();
        return false;
      }
      if (cursor >= states.length - 1) return false;
      cursor += 1;
      setHtml(states[cursor]);
      return true;
    }

    /**
     * Undo one step.
     * @returns {'native'|'history'|'none'}
     */
    function undo() {
      // The browser first: it is the better implementation, and while the
      // popup is open its stack holds everything typed this session.
      if (exec('undo')) return 'native';
      return stepBack() ? 'history' : 'none';
    }

    /** @returns {'native'|'history'|'none'} */
    function redo() {
      if (exec('redo')) return 'native';
      return stepForward() ? 'history' : 'none';
    }

    /**
     * The editor went back or forward to the state next to the current one by other means (a
     * colour reset's own undo or redo): the cursor follows, so the next record drops the state
     * undone, as an undo stack does, instead of keeping it in the line of states. Anywhere else,
     * the history no longer knows where the editor is. @returns {boolean} whether it moved.
     */
    function follow() {
      const html = getHtml();
      if (cursor < 0 || states[cursor] === html) return false;
      if (cursor > 0 && states[cursor - 1] === html) {
        cursor -= 1;
        drift = false;
        return true;
      }
      if (cursor < states.length - 1 && states[cursor + 1] === html) {
        cursor += 1;
        drift = false;
        return true;
      }
      drift = true;
      return false;
    }

    return {
      record,
      stepBack,
      stepForward,
      follow,
      undo,
      redo,
      /**
       * The browser's own undo or redo changed the editor. Not for one that changed nothing (its
       * steps on nodes a script has replaced since): the history still knows where the editor is.
       */
      moved() {
        drift = true;
      },
      /**
       * An edit of the user's own: whatever lay ahead of the cursor is gone at once, as in any
       * undo stack, before a quick Ctrl+Y could step to it. Cheap: nothing is read from the editor.
       */
      dropAhead() {
        if (cursor >= 0 && cursor < states.length - 1) states.length = cursor + 1;
      },
      /** The states, for storing alongside the draft. */
      serialize: () => states.slice(),
      /**
       * Adopt states saved with a draft, the editor already showing the draft. The cursor goes
       * to the newest state equal to what it shows (a draft saved after an undo shows an earlier
       * one than the newest), so Ctrl+Z walks back from there and Ctrl+Y forward.
       */
      restore(saved) {
        states = Array.isArray(saved) ? saved.filter((s) => typeof s === 'string') : [];
        trim();
        const shown = states.lastIndexOf(getHtml());
        cursor = shown !== -1 ? shown : states.length - 1;
        drift = false;
      },
      get length() { return states.length; },
      get index() { return cursor; },
    };
  }

  return { create, MAX_STATES, MAX_STATE_BYTES, MAX_TOTAL_BYTES, IDLE_MS };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ProtonEditorHistory;
