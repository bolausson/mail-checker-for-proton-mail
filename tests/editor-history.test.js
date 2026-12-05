/**
 * Undo that survives the popup being closed.
 *
 * An extension popup is destroyed on focus loss and returns as a NEW document,
 * so the browser's undo stack starts empty every time. Ctrl+Z after reopening
 * did nothing at all: not for typing, not for an image resize. That is not a
 * regression from any one feature, it is what native undo is.
 *
 * The fix is deliberately a FALLBACK. Native undo knows about word boundaries,
 * IME composition and caret placement, and nothing reimplemented here would
 * match it, so the browser is always asked first. These tests pin that
 * ordering as much as the stepping itself.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const SRC = readFileSync(join(ROOT, 'lib', 'editor-history.js'), 'utf-8');
const POPUP = readFileSync(join(ROOT, 'popup', 'popup.js'), 'utf-8');
const H = new Function(SRC + '; return ProtonEditorHistory;')();

/** A fake editor whose native undo can be told what it supports. */
function harness(nativeSteps = 0) {
  const state = { html: '', native: nativeSteps, execCalls: [] };
  const hist = H.create({
    getHtml: () => state.html,
    setHtml: (h) => { state.html = h; },
    exec: (cmd) => {
      state.execCalls.push(cmd);
      if (cmd === 'undo' && state.native > 0) {
        state.native -= 1;
        state.html = state.html + '<native-undo>';
        return true;
      }
      return false;
    },
  });
  return { state, hist };
}

describe('the browser is always asked first', () => {
  it('defers to native undo when it has something to give', () => {
    const { state, hist } = harness(1);
    state.html = 'a';
    hist.record();
    state.html = 'b';
    hist.record();
    expect(hist.undo()).toBe('native');
    expect(state.execCalls).toContain('undo');
  });

  it('falls back to a saved state only once native is exhausted', () => {
    const { state, hist } = harness(0);
    state.html = 'one';
    hist.record();
    state.html = 'two';
    hist.record();
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('one');
  });

  it('reports none when neither has anything left', () => {
    const { state, hist } = harness(0);
    state.html = 'only';
    hist.record();
    expect(hist.undo()).toBe('none');
    expect(state.html).toBe('only');
  });

  it('judges native success by the markup, not the return value', () => {
    // execCommand can return true having changed nothing, which would strand
    // the user on a Ctrl+Z that does not move.
    const exec = POPUP.slice(POPUP.indexOf('exec: (cmd) =>'), POPUP.indexOf('exec: (cmd) =>') + 320);
    expect(exec).toContain('const before = el.innerHTML');
    expect(exec).toContain('return el.innerHTML !== before');
  });
});

describe('stepping through saved states', () => {
  it('walks back through several', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('ab');
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('a');
    expect(hist.undo()).toBe('none');
  });

  it('redoes back up again', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    hist.undo();
    hist.undo();
    expect(hist.redo()).toBe('history');
    expect(state.html).toBe('ab');
    expect(hist.redo()).toBe('history');
    expect(state.html).toBe('abc');
    expect(hist.redo()).toBe('none');
  });

  it('drops the redo branch once a new edit lands', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    hist.undo();            // back to 'ab'
    state.html = 'abZ';
    hist.record();          // a new branch
    expect(hist.redo()).toBe('none');
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('ab');
  });

  it('ignores a repeat of the state already showing', () => {
    const { state, hist } = harness(0);
    state.html = 'same';
    expect(hist.record()).toBe(true);
    expect(hist.record()).toBe(false);
    expect(hist.length).toBe(1);
  });
});

describe('surviving the reopen', () => {
  it('adopts saved states with the cursor at the newest', () => {
    // The editor is already showing the newest state, so the first Ctrl+Z has
    // to step BACK from it rather than reapply it.
    const { state, hist } = harness(0);
    hist.restore(['a', 'ab', 'abc']);
    state.html = 'abc';
    expect(hist.index).toBe(2);
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('ab');
  });

  it('round-trips through serialize', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab']) { state.html = h; hist.record(); }
    const saved = hist.serialize();
    const fresh = harness(0);
    fresh.hist.restore(saved);
    fresh.state.html = 'ab'; // the draft's text, restored with it
    expect(fresh.hist.undo()).toBe('history');
    expect(fresh.state.html).toBe('a');
  });

  it('shrugs off a missing or malformed history', () => {
    // An older draft has no history at all, and storage can return anything.
    const { hist } = harness(0);
    for (const bad of [undefined, null, 'nope', [1, 2], [{}]]) {
      hist.restore(bad);
      expect(hist.undo()).toBe('none');
    }
  });
});

describe('the draft cannot grow without bound', () => {
  it('skips a state too big to be worth storing', () => {
    // Hit right after a paste, while the image is still an inline data: URI.
    const { state, hist } = harness(0);
    state.html = 'small';
    hist.record();
    state.html = 'x'.repeat(H.MAX_STATE_BYTES + 1);
    expect(hist.record()).toBe(false);
    expect(hist.length).toBe(1);
  });

  it('caps the number of states, dropping the oldest', () => {
    const { state, hist } = harness(0);
    for (let i = 0; i < H.MAX_STATES + 10; i++) { state.html = 'v' + i; hist.record(); }
    expect(hist.length).toBe(H.MAX_STATES);
  });

  it('caps the total size, dropping the oldest', () => {
    const { state, hist } = harness(0);
    const chunk = 'y'.repeat(300 * 1024);
    for (let i = 0; i < 12; i++) { state.html = chunk + i; hist.record(); }
    const total = hist.serialize().reduce((n, s) => n + s.length, 0);
    expect(total).toBeLessThanOrEqual(H.MAX_TOTAL_BYTES);
    expect(hist.length).toBeGreaterThan(0);
  });

  it('keeps the cursor inside the list after trimming', () => {
    // An off-the-end cursor would make the next undo throw or no-op forever.
    const { state, hist } = harness(0);
    for (let i = 0; i < H.MAX_STATES + 5; i++) { state.html = 'v' + i; hist.record(); }
    expect(hist.index).toBeGreaterThanOrEqual(0);
    expect(hist.index).toBeLessThan(hist.length);
  });
});

describe('stepping without touching the browser', () => {
  it('stepBack and stepForward never consult native undo', () => {
    // The popup calls these only AFTER letting the browser have its turn, so
    // they must not take a second one.
    const { state, hist } = harness(5); // native has plenty, and must be unused
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    expect(hist.stepBack()).toBe(true);
    expect(state.html).toBe('ab');
    expect(hist.stepForward()).toBe(true);
    expect(state.html).toBe('abc');
    expect(state.execCalls).toEqual([]);
  });

  it('reports when there is nothing left to step to', () => {
    const { state, hist } = harness(0);
    state.html = 'only';
    hist.record();
    expect(hist.stepBack()).toBe(false);
    expect(hist.stepForward()).toBe(false);
  });
});

describe('a step starts from what the editor shows', () => {
  // The browser's own undo and redo move the editor without the history knowing. Stepping from
  // where the cursor was left jumped forward past the start, or over typing not recorded yet.
  it('back from the first state: nothing, never a jump forward', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    state.html = 'a'; // the browser undid its way back here
    hist.moved();
    expect(hist.stepBack()).toBe(false);
    expect(state.html).toBe('a');
  });

  it('back from an earlier state the browser reached: on from there', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc', 'abcd']) { state.html = h; hist.record(); }
    state.html = 'ab';
    hist.moved();
    expect(hist.stepBack()).toBe(true);
    expect(state.html).toBe('a');
  });

  it('back from markup not recorded yet: it is recorded first, so a step forward comes back to it', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab']) { state.html = h; hist.record(); }
    state.html = 'abX';
    expect(hist.stepBack()).toBe(true);
    expect(state.html).toBe('ab');
    expect(hist.stepForward()).toBe(true);
    expect(state.html).toBe('abX');
  });

  it('forward from an edit not recorded yet: nothing lies ahead of it any more', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    hist.stepBack(); // 'ab'
    state.html = 'abY'; // typed, within the idle pause
    expect(hist.stepForward()).toBe(false);
    expect(state.html).toBe('abY');
    expect(hist.serialize()).toEqual(['a', 'ab', 'abY']);
  });

  it('too big to record: no step away from it, rather than lose it', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab']) { state.html = h; hist.record(); }
    const big = 'x'.repeat(H.MAX_STATE_BYTES + 1);
    state.html = big;
    expect(hist.stepBack()).toBe(false);
    expect(state.html).toBe(big);
  });

  it('a draft restored on an earlier state than its newest: the first step goes back from that one', () => {
    const { state, hist } = harness(0);
    state.html = 'ab'; // the draft's text is put in first, then its history
    hist.restore(['a', 'ab', 'abc']);
    expect(hist.index).toBe(1);
    expect(hist.stepBack()).toBe(true);
    expect(state.html).toBe('a');
  });
});

describe("after the browser's own undo or redo", () => {
  it('back from a state the browser reached but nothing saved: no step (it would bring undone text back)', () => {
    const { state, hist } = harness(0);
    for (const h of ['one', 'one two', 'one two three']) { state.html = h; hist.record(); }
    state.html = ''; // the browser undid everything typed, back to a start never saved
    hist.moved();
    expect(hist.stepBack()).toBe(false);
    expect(state.html).toBe('');
    expect(hist.length).toBe(3);
  });

  it('forward: no step, the history cannot tell what lies ahead of where the browser put the editor', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    hist.stepBack(); // 'ab'
    state.html = 'abX'; // the browser redid something typed meanwhile
    hist.moved();
    expect(hist.stepForward()).toBe(false);
    expect(state.html).toBe('abX');
  });

  it('a record there saves what it shows as the newest, without guessing between equal states', () => {
    // The same markup can be saved twice (a typo and its deletion): which one the browser brought
    // back cannot be told, and guessing the older one redid the typo on the next Ctrl+Y.
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    state.html = 'a';
    hist.moved();
    expect(hist.record()).toBe(true);
    expect(hist.serialize()).toEqual(['a', 'ab', 'abc', 'a']);
    expect(hist.stepForward()).toBe(false); // the newest: nothing ahead
    expect(state.html).toBe('a');
  });

  it('an edit drops what lay ahead at once, without reading the editor', () => {
    let html = '';
    let reads = 0;
    const hist = H.create({ getHtml: () => { reads += 1; return html; }, setHtml: (h) => { html = h; } });
    for (const h of ['a', 'ab', 'abc']) { html = h; hist.record(); }
    hist.stepBack(); // 'ab'
    reads = 0;
    hist.dropAhead();
    expect(reads).toBe(0);
    expect(hist.serialize()).toEqual(['a', 'ab']);
    hist.dropAhead(); // nothing ahead any more: a no-op
    expect(hist.length).toBe(2);
  });

  it('forward is no step after the browser moved, even where the markup is the state the cursor is on', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    hist.stepBack(); // 'ab'
    hist.moved(); // e.g. its redo of a letter typed and deleted again: the same markup, later
    expect(hist.stepForward()).toBe(false);
    expect(state.html).toBe('ab');
  });

  it('a step not next door leaves the history unsure: a step back then goes from the saved state shown', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc', 'abcd']) { state.html = h; hist.record(); }
    state.html = 'a';
    expect(hist.follow()).toBe(false);
    expect(hist.stepBack()).toBe(false); // 'a' is the first: nothing before it, no jump to 'abcd'
    expect(state.html).toBe('a');
  });

  it('a step the history did not take itself, somewhere other than next door, leaves it not knowing where it is', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    state.html = 'zz';
    expect(hist.follow()).toBe(false);
    expect(hist.stepForward()).toBe(false);
    expect(state.html).toBe('zz');
  });
});

describe('following a step taken elsewhere', () => {
  // A colour reset is undone and redone by its own exact means (popup.js),
  // to the very states recorded around it. Without following, the next
  // fallback step would show the state the editor already shows.
  it('moves the cursor to the state next to it that the editor now shows', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    state.html = 'ab';
    expect(hist.follow()).toBe(true);
    expect(hist.index).toBe(1);
    expect(hist.undo()).toBe('history');
    expect(state.html).toBe('a');
    state.html = 'ab';
    expect(hist.follow()).toBe(true);
    expect(hist.index).toBe(1);
  });

  it('stays put for anything else: the same state, a state further away, or unknown markup', () => {
    const { state, hist } = harness(0);
    for (const h of ['a', 'ab', 'abc']) { state.html = h; hist.record(); }
    expect(hist.follow()).toBe(false);
    state.html = 'a';
    expect(hist.follow()).toBe(false);
    state.html = 'zzz';
    expect(hist.follow()).toBe(false);
    expect(hist.index).toBe(2);
    const empty = harness(0);
    expect(empty.hist.follow()).toBe(false);
  });
});

describe('granularity', () => {
  it('keeps enough steps that a paragraph is not one of them', () => {
    // The first version recorded on the draft-save debounce, so several lines
    // typed without a pause collapsed into ONE step and a single Ctrl+Z threw
    // all of them away.
    expect(H.MAX_STATES).toBeGreaterThanOrEqual(50);
  });

  it('records on a typing pause shorter than the draft debounce', () => {
    // 500ms is when a draft is saved. Undo granularity is a different
    // question and has to be finer, or a step spans everything typed between
    // two pauses.
    expect(H.IDLE_MS).toBeLessThan(500);
    expect(H.IDLE_MS).toBeGreaterThan(100);
  });
});

describe('how the popup wires it up', () => {
  it('is saved with, and restored from, the draft for both editors', () => {
    expect(POPUP).toContain('draft.composeHistory = ch.serialize()');
    expect(POPUP).toContain('draft.replyHistory = rh.serialize()');
    expect(POPUP).toContain('ch.restore(draft.composeHistory)');
    expect(POPUP).toContain('rh.restore(draft.replyHistory)');
  });

  // The editor's own keydown handler, from its first line to the end of its fallback.
  function keydownHandler() {
    const at = POPUP.indexOf("el.addEventListener('keydown', (e) => {");
    expect(at).toBeGreaterThan(-1);
    // Sliced to the end of the handler rather than a fixed length: the fixed
    // window silently fell short once the handler grew, and the assertion
    // below it stopped reaching the code it was meant to check.
    const end = POPUP.indexOf('}, 0);', at);
    expect(end).toBeGreaterThan(at);
    return POPUP.slice(at, end);
  }

  it('does NOT intercept the shortcut, but right after a colour reset the browser cannot undo', () => {
    // Calling execCommand('undo') by hand quietly does nothing once the DOM
    // has been touched by script, so the coarse fallback ran instead of native
    // undo and swallowed whole paragraphs. Letting the browser handle the key
    // keeps its word-at-a-time granularity, caret placement and IME handling.
    const handler = keydownHandler();
    // The one exception: the reset's own exact undo and redo, only while the
    // editor shows exactly the markup it starts from (tests/color-picker.test.js
    // runs it).
    const own = /if \(_stepColorReset\(el, isUndo\)\) \{\s*e\.preventDefault\(\);\s*return;\s*\}/.exec(handler);
    expect(own).not.toBeNull();
    expect(handler.replace(own[0], '')).not.toContain('preventDefault');
    expect(handler).toContain('stepBack');
  });

  it('only falls back when the browser changed nothing', () => {
    const handler = keydownHandler();
    expect(handler).toContain('const before = el.innerHTML');
    expect(handler).toContain('if (el.innerHTML !== before)');
  });

  it('cancels a pending record when an undo starts', () => {
    // A state recorded mid-undo would become a new branch and discard
    // everything ahead of the cursor.
    const handler = keydownHandler();
    expect(handler.indexOf('clearTimeout(idle)')).toBeGreaterThan(-1);
    expect(handler.indexOf('clearTimeout(idle)')).toBeLessThan(handler.indexOf('setTimeout('));
  });

  it('records on a typing pause, not on the draft-save debounce', () => {
    expect(POPUP).toContain('ProtonEditorHistory.IDLE_MS');
  });

  it('handles redo on both of its usual shortcuts', () => {
    expect(POPUP).toContain("(k === 'z' && e.shiftKey) || k === 'y'");
  });

  it('writes restored markup through the sanitising setter, not innerHTML', () => {
    const at = POPUP.indexOf('setHtml: (html) =>');
    expect(POPUP.slice(at, at + 200)).toContain('_setHTML(el, html)');
  });
});
