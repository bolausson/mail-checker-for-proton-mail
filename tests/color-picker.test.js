/**
 * The mail editor's text and highlight colour pickers.
 *
 * Reported in Firefox: after the first colour, the selection was gone, so every later swatch,
 * click in the colour area or on the preview did nothing; the preview circle was not clickable
 * and took the selection away; and "Reset to default" painted the text black (invisible on a dark
 * theme) and the highlight white. Firefox moves the focus and the selection on mousedown even
 * when pointerdown was cancelled, which is what the picker relied on.
 *
 * Now the picker cancels mousedown itself (except in the hex field), the toolbar keeps the
 * editor's selection and puts it back before each colour, and reset removes the colour instead
 * of applying one. The reset is done by script and recorded, so that Ctrl+Z and Ctrl+Y (popup.js)
 * take it back and make it again with the very same nodes: the browser's own undo refers to
 * those. The browsers' own behaviour is checked separately in real Firefox and Chrome; these tests
 * pin the logic. jsdom has no execCommand, so the tests supply one that does what the browsers do
 * for an applied colour: recolour an element that exactly holds the selection, otherwise wrap it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const PICKER = readFileSync(join(ROOT, 'popup/color-picker.js'), 'utf-8');
const TOOLBAR = readFileSync(join(ROOT, 'popup/editor-toolbar.js'), 'utf-8');
const POPUP = readFileSync(join(ROOT, 'popup/popup.js'), 'utf-8');
const HISTORY = readFileSync(join(ROOT, 'lib/editor-history.js'), 'utf-8');
const TEXTS = { applyColor: 'Apply this color', removeHighlight: 'Remove highlight', resetToDefault: 'Reset to default' };

// popup.js's undo wiring for both editors, run for real: from the history map to the end of the
// per-editor listeners, with the sanitising setter it uses.
const SET_HTML = /  function _setHTML\(el, html\) \{[\s\S]*?\n {2}\}\n/.exec(POPUP)[0];
const UNDO_WIRING = POPUP.slice(POPUP.indexOf('  const _editorHistories = new Map();'),
  POPUP.indexOf('  // Drag-to-resize for inline images'));

const RED = 'rgb(239, 68, 68)';

const NL = String.fromCharCode(10);
// popup.js's global keyboard shortcuts: its document keydown handler, as written.
const GLOBAL_KEYS = (() => {
  const start = POPUP.indexOf("  document.addEventListener('keydown', async (e) => {" + NL + '    // Don');
  const end = POPUP.indexOf(NL + '  });' + NL, start);
  return start === -1 || end === -1 ? '' : POPUP.slice(start, end + 6);
})();

/**
 * A selection of several ranges, as Firefox makes of table cells dragged across or of words picked
 * with Ctrl (jsdom holds one range only). Returned so a test can read what it holds afterwards.
 */
function multiSelection(w, ranges) {
  let list = ranges.slice();
  const sel = {
    get rangeCount() { return list.length; },
    getRangeAt: (i) => list[i],
    removeAllRanges: () => { list = []; },
    addRange: (r) => { list.push(r); },
    get isCollapsed() { return list.every((r) => r.collapsed); },
    get anchorNode() { return list.length ? list[0].startContainer : null; },
    get anchorOffset() { return list.length ? list[0].startOffset : 0; },
    get focusNode() { return list.length ? list[list.length - 1].endContainer : null; },
    get focusOffset() { return list.length ? list[list.length - 1].endOffset : 0; },
    setBaseAndExtent: (a, ao, f, fo) => {
      const r = w.document.createRange();
      r.setStart(a, ao);
      r.setEnd(f, fo);
      list = [r];
    },
    toString: () => list.map(String).join('|'),
  };
  w.getSelection = () => sel;
  return sel;
}


function load({ withToolbar = false, withPopup = false, twoEditors = false, beforeInit = null } = {}) {
  const toolbar = (id) => `<div class="editor-toolbar" id="${id}">
      <button class="editor-btn editor-color-btn" data-cmd="foreColor" data-color="#000000"><span class="editor-color-bar"></span></button>
      <button class="editor-btn editor-color-btn" data-cmd="hiliteColor" data-color="#FFFF00"><span class="editor-color-bar"></span></button>
    </div>`;
  const dom = new JSDOM(`<!DOCTYPE html><body>
    ${toolbar('tb')}
    <div id="ed" contenteditable="true" tabindex="0"><div id="l1">first line</div><div id="l2">second line</div><div id="l3">third line</div></div>
    ${twoEditors ? toolbar('tb2') + '<div id="ed2" contenteditable="true" tabindex="0"><div id="m1">other line</div></div>' : ''}
  </body>`, { runScripts: 'outside-only' });
  const w = dom.window;
  w.ProtonI18n = { t: (k) => TEXTS[k] || k };
  w.eval(PICKER + '\n;window.PopupColorPicker = PopupColorPicker;');
  const calls = [];
  // execCommand as the browsers do it for colours.
  w.document.execCommand = (cmd, _ui, value) => {
    const sel = w.getSelection();
    calls.push({ cmd, value, selected: String(sel) });
    if (!sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    if (r.collapsed) return true; // a typing style only
    const prop = cmd === 'foreColor' ? 'color' : 'background-color';
    const holder = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentNode;
    const exact = holder !== w.document.getElementById('ed') && (holder.tagName === 'FONT' || holder.tagName === 'SPAN')
      && String(sel) === holder.textContent;
    let el = exact ? holder : null;
    if (!el) {
      el = w.document.createElement(cmd === 'foreColor' ? 'font' : 'span');
      const sc = r.startContainer;
      if (sc === r.endContainer && sc.nodeType === 3 && r.startOffset === 0 && r.endOffset === sc.length) {
        sc.parentNode.insertBefore(el, sc);
        el.appendChild(sc);
      } else {
        el.appendChild(r.extractContents());
        r.insertNode(el);
      }
    }
    if (cmd === 'foreColor' && el.tagName === 'FONT') el.setAttribute('color', value);
    else el.style.setProperty(prop, value);
    const nr = w.document.createRange();
    nr.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(nr);
    w.document.dispatchEvent(new w.Event('selectionchange'));
    // Chrome gives these commands' input events no input type at all (Firefox: formatFontColor).
    w.document.getElementById('ed').dispatchEvent(new w.InputEvent('input', { bubbles: true, inputType: '' }));
    return true;
  };
  if (withPopup) {
    w.eval(`(function () {
      ${HISTORY}
      const replyBody = document.getElementById('ed');
      const composeBody = document.getElementById('ed2');
      ${SET_HTML}
      ${UNDO_WIRING}
      window.historyOf = _historyFor;
      window.forgetEditorUndo = _forgetEditorUndo;
    })();`);
  }
  if (withToolbar || withPopup) {
    if (beforeInit) beforeInit(w);
    w.eval(TOOLBAR + '\n;window.PopupEditorToolbar = PopupEditorToolbar;');
    w.PopupEditorToolbar.init(w.document.getElementById('tb'), w.document.getElementById('ed'), w.PopupColorPicker.create);
    if (twoEditors) {
      w.PopupEditorToolbar.init(w.document.getElementById('tb2'), w.document.getElementById('ed2'), w.PopupColorPicker.create);
    }
  }
  const $ = (s) => w.document.querySelector(s);
  // A user's selection comes with the focus in the editor (jsdom collapses it on focus, so first).
  const select = (id) => {
    w.document.getElementById('ed').focus();
    const r = w.document.createRange();
    r.selectNodeContents(w.document.getElementById(id));
    const sel = w.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    w.document.dispatchEvent(new w.Event('selectionchange'));
  };
  const mousedown = (el) => {
    const ev = new w.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  const key = (el, init) => {
    const ev = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(ev);
    return ev;
  };
  return { w, $, calls, select, mousedown, click, key };
}

/** The next turn of the page's event loop (a key's default action and what follows it). */
const tick = (w) => new Promise((resolve) => w.setTimeout(resolve, 0));

/** Select the first occurrence of `word` inside `root` (one text node). */
function selectWord(w, root, word) {
  const walker = w.document.createTreeWalker(root, w.NodeFilter.SHOW_TEXT);
  let t;
  while ((t = walker.nextNode())) {
    const i = t.data.indexOf(word);
    if (i >= 0) {
      const r = w.document.createRange();
      r.setStart(t, i);
      r.setEnd(t, i + word.length);
      w.getSelection().removeAllRanges();
      w.getSelection().addRange(r);
      w.document.dispatchEvent(new w.Event('selectionchange')); // a picker still open follows it
      return t;
    }
  }
  throw new Error('word not found: ' + word);
}

/** Open the given picker (unless it is open already) and press its reset button. */
function reset(ctx, cmd) {
  if (!ctx.$('.color-picker-panel.open')) ctx.click(ctx.$(`.editor-color-btn[data-cmd="${cmd}"]`));
  const btn = ctx.$('.color-picker-panel.open .cp-reset');
  ctx.click(btn);
  return btn;
}

/** The markup as the mail's reader parses it again: a span around a table row would move. */
function reparsed(w, html) {
  const doc = new w.DOMParser().parseFromString(html, 'text/html');
  return doc.body.innerHTML;
}

describe('the colour picker keeps the editor\'s focus and selection', () => {
  it('cancels a mouse press anywhere in the panel but the hex field', () => {
    const { w, mousedown } = load();
    const panel = w.PopupColorPicker.create('#962754', () => {});
    w.document.body.appendChild(panel);
    for (const sel of ['.cp-area', '.cp-hue-bar', '.cp-swatch', '.cp-preview', '.cp-reset', '.cp-control-row']) {
      expect(mousedown(panel.querySelector(sel)), sel).toBe(true);
    }
    expect(mousedown(panel.querySelector('.cp-hex-input'))).toBe(false);
  });

  it('does not cancel pointerdown, so Chrome still sends the mousedown that is cancelled', () => {
    const { w } = load();
    const panel = w.PopupColorPicker.create('#962754', () => {});
    w.document.body.appendChild(panel);
    for (const sel of ['.cp-area', '.cp-hue-bar']) {
      const ev = new w.Event('pointerdown', { bubbles: true, cancelable: true });
      ev.clientX = 1; ev.clientY = 1;
      panel.querySelector(sel).dispatchEvent(ev);
      expect(ev.defaultPrevented, sel).toBe(false);
    }
  });
});

describe('the preview circle is a button that applies its colour', () => {
  it('a labelled button; a click applies the colour it shows', () => {
    const { w, click } = load();
    const got = [];
    const panel = w.PopupColorPicker.create('#962754', (hex) => got.push(hex));
    const preview = panel.querySelector('.cp-preview');
    expect(preview.tagName).toBe('BUTTON');
    expect(preview.type).toBe('button');
    expect(preview.getAttribute('aria-label')).toBe('Apply this color');
    expect(preview.title).toBe('Apply this color');
    click(preview);
    expect(got).toEqual(['#962754']);
  });
});

describe('the hex field', () => {
  function type(w, input, value) {
    input.value = value;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  }
  it('in the editor (liveHex false): typing only updates the picker; Enter applies', () => {
    const { w } = load();
    const got = [];
    const panel = w.PopupColorPicker.create('#000000', (hex) => got.push(hex), { liveHex: false });
    const input = panel.querySelector('.cp-hex-input');
    type(w, input, '#12ab');
    type(w, input, '#12ab3f');
    expect(got).toEqual([]);
    expect(panel.querySelector('.cp-preview').style.background).toBe('rgb(18, 171, 63)');
    const enter = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(got).toEqual(['#12AB3F']);
    // The preview applies the typed colour too.
    panel.querySelector('.cp-preview').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    expect(got).toEqual(['#12AB3F', '#12AB3F']);
  });

  it('elsewhere (account labels) a valid code still applies as it is typed', () => {
    const { w } = load();
    const got = [];
    const panel = w.PopupColorPicker.create('#000000', (hex) => got.push(hex));
    const input = panel.querySelector('.cp-hex-input');
    type(w, input, 'aa00ff');
    expect(got).toEqual(['#AA00FF']);
  });
});

describe('the reset button', () => {
  it('with onReset (the editor): runs it instead of applying a colour, under the given label', () => {
    const { w, click } = load();
    const got = [];
    let resets = 0;
    const panel = w.PopupColorPicker.create('#962754', (hex) => got.push(hex), {
      onReset: () => { resets += 1; }, resetLabelKey: 'removeHighlight',
    });
    const btn = panel.querySelector('.cp-reset');
    expect(btn.textContent).toBe('Remove highlight');
    click(btn);
    expect(resets).toBe(1);
    expect(got).toEqual([]);
  });

  it('without (account labels): applies the default colour, as before', () => {
    const { w, click } = load();
    const got = [];
    const panel = w.PopupColorPicker.create('#962754', (hex) => got.push(hex), { defaultColor: '#6D4AFF' });
    expect(panel.querySelector('.cp-reset').textContent).toBe('Reset to default');
    click(panel.querySelector('.cp-reset'));
    expect(got).toEqual(['#6D4AFF']);
  });

  it('shown disabled (aria-disabled, so its mousedown is still cancelled), it does nothing', () => {
    const { w, click, mousedown } = load();
    const got = [];
    let resets = 0;
    const panel = w.PopupColorPicker.create('#962754', (hex) => got.push(hex), { onReset: () => { resets += 1; } });
    const btn = panel.querySelector('.cp-reset');
    btn.setAttribute('aria-disabled', 'true');
    expect(mousedown(btn)).toBe(true);
    click(btn);
    expect(resets).toBe(0);
    expect(got).toEqual([]);
  });
});

describe('the editor toolbar applies every colour to the selected text', () => {
  it('the colour buttons do not take the focus or the selection either', () => {
    const { $, mousedown } = load({ withToolbar: true });
    expect(mousedown($('.editor-color-btn[data-cmd="foreColor"]'))).toBe(true);
    expect(mousedown($('.editor-color-btn[data-cmd="hiliteColor"]'))).toBe(true);
  });

  it('puts the selection back before each colour, so the second, third... colour applies too', () => {
    const { w, $, calls, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    const panel = $('.color-picker-panel.open');
    // Firefox took the selection away on the first mouse press.
    w.getSelection().removeAllRanges();
    click(panel.querySelectorAll('.cp-swatch')[3]);
    w.getSelection().removeAllRanges();
    click(panel.querySelectorAll('.cp-swatch')[6]);
    click(panel.querySelector('.cp-preview'));
    expect(calls.map((c) => [c.cmd, c.selected])).toEqual([
      ['foreColor', 'second line'], ['foreColor', 'second line'], ['foreColor', 'second line']]);
    expect(calls.map((c) => c.value)).toEqual(['#EC4899', '#EF4444', '#EF4444']);
    expect($('#l2').innerHTML).toBe('<font color="#EF4444">second line</font>');
  });

  it('follows a selection changed with the keyboard while the picker is open', () => {
    const { $, calls, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="hiliteColor"]'));
    select('l3');
    click($('.color-picker-panel.open .cp-swatch'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ cmd: 'hiliteColor', selected: 'third line' });
  });

  it('a picker opened with nothing selected in the editor does not reuse an older selection', () => {
    const { w, $, calls, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    click(w.document.body); // closes it
    w.getSelection().removeAllRanges();
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    click($('.color-picker-panel.open .cp-swatch'));
    expect(calls[calls.length - 1].selected).toBe('');
  });
});

describe('reset takes the colour off instead of painting it black or white', () => {
  it('text colour: the text is left with no colour of its own (the theme\'s in the editor)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">second line</font>';
    const inputs = [];
    $('#ed').addEventListener('input', () => inputs.push($('#l2').innerHTML));
    const r = w.document.createRange();
    r.selectNodeContents($('#l2 font'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    const btn = reset(ctx, 'foreColor');
    expect(btn.textContent).toBe('Reset to default');
    expect($('#l2').innerHTML).toBe('second line');
    // The same text stays selected, and the draft save hears about the result.
    expect(String(w.getSelection())).toBe('second line');
    expect(inputs[inputs.length - 1]).toBe('second line');
  });

  it('highlight: "Remove highlight" leaves no background at all, never white', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">second line</span>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2 span'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    const btn = reset(ctx, 'hiliteColor');
    expect(btn.textContent).toBe('Remove highlight');
    expect($('#l2').innerHTML).toBe('second line');
    expect(String(w.getSelection())).toBe('second line');
  });

  it('a wrapper that carries more than the colour keeps the rest', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="font-size: 18px; background-color: ${RED};">second line</span>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2 span'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe('<span style="font-size: 18px;">second line</span>');
  });

  it('one word inside a highlighted line: only the word loses the highlight', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">alpha beta gamma</span>`;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe(`<span style="background-color: ${RED};">alpha </span>beta`
      + `<span style="background-color: ${RED};"> gamma</span>`);
    expect(String(w.getSelection())).toBe('beta');
  });

  it('everything else the wrapper carried stays, for the word too', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="font-size: 18px; background-color: ${RED};">alpha beta gamma</span>`;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe('<span style="font-size: 18px;">'
      + `<span style="background-color: ${RED};">alpha </span>beta`
      + `<span style="background-color: ${RED};"> gamma</span></span>`);
  });

  it('a text colour the same way', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta<font color="#ef4444"> gamma</font>');
  });

  it('nested colours: the word loses both, the text beside keeps the one it showed', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha <font color="#3b82f6">beta gamma</font></font>';
    selectWord(w, $('#l2'), 'gamma');
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font><font color="#3b82f6">beta </font>gamma');
  });

  it('a link inside a highlighted run stays one link, with no empty copies', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">see <a href="https://x.example/">link text</a> now</span>`;
    selectWord(w, $('#l2'), 'text');
    reset(ctx, 'hiliteColor');
    expect($('#l2').querySelectorAll('a')).toHaveLength(1);
    expect($('#l2').innerHTML).toBe(`<span style="background-color: ${RED};">see </span>`
      + `<a href="https://x.example/"><span style="background-color: ${RED};">link </span>text</a>`
      + `<span style="background-color: ${RED};"> now</span>`);
    expect(String(w.getSelection())).toBe('text');
  });

  it('a text colour never goes into a link, which shows the link colour (part of it selected)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">see <a href="https://x.example/">link text</a> now</font>';
    selectWord(w, $('#l2'), 'text');
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">see </font><a href="https://x.example/">link text</a>'
      + '<font color="#ef4444"> now</font>');
  });

  it('nor into a link beside the selected text', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">see <a href="https://x.example/">link text</a> now</font>';
    selectWord(w, $('#l2'), 'see');
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('see<font color="#ef4444"> </font><a href="https://x.example/">link text</a>'
      + '<font color="#ef4444"> now</font>');
  });

  it('a text colour around whole paragraphs (a quoted mail): no paragraph is split or copied', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444"><div id="p1">alpha beta</div><div id="p2">second</div></font>';
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    expect($('#l2').querySelectorAll('div')).toHaveLength(2);
    expect($('#l2').innerHTML).toBe('<div id="p1"><font color="#ef4444">alpha </font>beta</div>'
      + '<font color="#ef4444"><div id="p2">second</div></font>');
  });

  it('a quote beside the selection keeps inheriting the colour (the editor still shows it muted)', () => {
    // Wrapped, not given the colour as its own: the editor's own colour for quotes applies to the
    // quote itself, and beats a colour inherited from around it, but not one of its own.
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<div style="color: ${RED};">alpha beta<blockquote id="q">quoted</blockquote></div>`;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    expect($('#q').getAttribute('style')).toBeNull();
    expect($('#q').parentElement.outerHTML).toBe(`<span style="color: ${RED};"><blockquote id="q">quoted</blockquote></span>`);
  });

  it('a table keeps its rows and cells: they take the colour themselves, never inside a span', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<table style="color: ${RED};">\n<tbody>\n<tr>\n<td>a1</td>\n<td>a2 b2</td>\n</tr>\n`
      + '<tr>\n<td>c1</td>\n</tr>\n</tbody>\n</table>';
    selectWord(w, $('#l2'), 'b2');
    reset(ctx, 'foreColor');
    const html = $('#l2').innerHTML;
    expect(html).toBe(`<table>\n<tbody>\n<tr>\n<td style="color: ${RED};">a1</td>\n`
      + `<td><span style="color: ${RED};">a2 </span>b2</td>\n</tr>\n<tr style="color: ${RED};">\n<td>c1</td>\n</tr>\n`
      + '</tbody>\n</table>');
    // What the recipient's mail program parses is what was meant (a span around a row would be
    // moved out of the table, and the row would lose the colour).
    expect(reparsed(w, html)).toBe(html);
  });

  it('a list keeps its items, bullets in their colour', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<ul style="color: ${RED};">\n<li>one</li>\n<li>two three</li>\n</ul>`;
    selectWord(w, $('#l2'), 'three');
    reset(ctx, 'foreColor');
    const html = $('#l2').innerHTML;
    expect(html).toBe(`<ul>\n<li style="color: ${RED};">one</li>\n<li><span style="color: ${RED};">two </span>three</li>\n</ul>`);
    expect(reparsed(w, html)).toBe(html);
  });

  it('an old font colour keeps exactly its meaning beside the selection: copied, never converted', () => {
    // A font reads "fff" as near black, CSS would make it white.
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="fff"><div>alpha beta</div><div id="p2">second</div></font>';
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    expect($('#p2').parentElement.outerHTML).toBe('<font color="fff"><div id="p2">second</div></font>');
  });

  it('a list item takes the colour as the browser reads the old font colour, not as CSS would', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    // jsdom does not read font colours; a browser reads "fff" as this.
    const real = w.getComputedStyle.bind(w);
    w.getComputedStyle = (el) => (el.tagName === 'FONT' ? { color: 'rgb(15, 15, 15)' } : real(el));
    $('#l2').innerHTML = '<font color="fff"><ul><li id="i1">one</li><li>two three</li></ul></font>';
    selectWord(w, $('#l2'), 'three');
    reset(ctx, 'foreColor');
    expect($('#i1').style.color).toBe('rgb(15, 15, 15)');
  });

  it('where the browser gives no colour for it, a row keeps it on its content instead', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    w.getComputedStyle = () => ({ color: '' });
    $('#l2').innerHTML = '<font color="chucknorris"><table><tbody><tr><td>a1 b1</td></tr><tr id="r2"><td>c1</td></tr></tbody></table></font>';
    selectWord(w, $('#l2'), 'b1');
    reset(ctx, 'foreColor');
    expect($('#r2').outerHTML).toBe('<tr id="r2"><td><font color="chucknorris">c1</font></td></tr>');
    expect(reparsed(w, $('#l2').innerHTML)).toBe($('#l2').innerHTML);
  });

  it('a highlight around whole paragraphs is left alone: its background is not painted inside them', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    const html = `<span style="background-color: ${RED};"><div id="p1">alpha beta</div></span>`;
    $('#l2').innerHTML = html;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe(html);
  });

  it('a highlight is not painted into a paragraph inside highlighted text, even with part of it selected', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">alpha <div id="p1">beta gamma</div></span>`;
    const r = w.document.createRange();
    r.setStart($('#l2 span').firstChild, 0);
    r.setEnd($('#p1').firstChild, 4);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe('alpha <div id="p1">beta gamma</div>');
  });

  it('text elsewhere keeps its colour, a near-black one such as #010203 included', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l1').innerHTML = '<font color="#010203">dark words</font>';
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta</font>';
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    expect($('#l1').innerHTML).toBe('<font color="#010203">dark words</font>');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta');
    expect(String(w.getSelection())).toBe('beta');
  });

  it('selected text with no such colour: nothing changes, not even a split text node', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    const seen = [];
    $('#ed').addEventListener('mcpm-scripted-edit', (e) => seen.push(e.detail));
    const text = selectWord(w, $('#l2'), 'cond');
    reset(ctx, 'foreColor');
    expect($('#l2').childNodes).toHaveLength(1);
    expect($('#l2').firstChild).toBe(text);
    expect(text.data).toBe('second line');
    expect(String(w.getSelection())).toBe('cond');
    // Only the notice before; no result to undo.
    expect(seen).toEqual([null]);
  });

  it('a selection across paragraphs: the parts beside it keep the colour, every paragraph stays', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#ed').innerHTML = '<font color="#ef4444"><div id="l1">first line</div><div id="l2">second line</div>'
      + '<div id="l3">third line</div></font>';
    const r = w.document.createRange();
    r.setStart($('#l1').firstChild, 6);
    r.setEnd($('#l3').firstChild, 5);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'foreColor');
    expect($('#ed').innerHTML).toBe('<div id="l1"><font color="#ef4444">first </font>line</div><div id="l2">second line</div>'
      + '<div id="l3">third<font color="#ef4444"> line</font></div>');
    expect(String(w.getSelection())).toBe('linesecond linethird');
  });

  it('a selected empty line loses the colour too (typing there later would take it)', () => {
    // As the browser colours lines: one font per line, the empty one holding only a line break.
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<div><font color="#ef4444">one</font></div><div id="e"><font color="#ef4444"><br></font></div>'
      + '<div><font color="#ef4444">two</font></div>';
    const r = w.document.createRange();
    r.selectNodeContents($('#l2'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<div>one</div><div id="e"><br></div><div>two</div>');
  });

  it('and gets none pushed onto it from a colour around several lines', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<div style="color: ${RED};"><div>one</div><div id="e"><br></div><div>two</div></div>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<div><div>one</div><div id="e"><br></div><div>two</div></div>');
  });

  it('a highlight the same: a selected line break keeps none', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">one<br>two</span>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe('one<br>two');
    expect(String(w.getSelection())).toBe('onetwo');
  });

  // Firefox ends a Shift+End or Ctrl+Shift+End selection between the children of an element, not
  // inside a text: the end has to move on when the text at the start is split.
  function selectFrom(w, node, offset, endNode, endOffset) {
    const r = w.document.createRange();
    r.setStart(node, offset);
    r.setEnd(endNode, endOffset);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
  }

  it('Shift+End in Firefox (the end after the text, before a line break)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta<br>second line</font>';
    const font = $('#l2 font');
    selectFrom(w, font.firstChild, 6, font, 1);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta<font color="#ef4444"><br>second line</font>');
    expect(String(w.getSelection())).toBe('beta');
  });

  it('Ctrl+Shift+End in Firefox (the end after the last line\'s text)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').setAttribute('style', `color: ${RED};`);
    $('#l2').innerHTML = 'alpha beta<br>';
    selectFrom(w, $('#l2').firstChild, 6, $('#l2'), 1);
    reset(ctx, 'foreColor');
    expect($('#l2').outerHTML).toBe(`<div id="l2"><span style="color: ${RED};">alpha </span>beta<span style="color: ${RED};"><br></span></div>`);
  });

  it('a selection starting at the very end of a text node leaves that text alone', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha </font><font color="#ef4444">beta</font>';
    const [a, b] = $('#l2').querySelectorAll('font');
    selectFrom(w, a.firstChild, 6, b.firstChild, 4);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta');
  });

  it('a selection ending with a line break still holds it afterwards', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<span style="background-color: ${RED};">one<br></span>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    reset(ctx, 'hiliteColor');
    expect($('#l2').innerHTML).toBe('one<br>');
    const after = w.getSelection().getRangeAt(0);
    expect([after.endContainer, after.endOffset]).toEqual([$('#l2'), 2]);
  });

  it('Shift+End in Firefox over bold text: all of it loses the colour', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta<b>bold</b><br>more</font>';
    const font = $('#l2 font');
    selectFrom(w, font.firstChild, 6, font, 2);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta<b>bold</b><font color="#ef4444"><br>more</font>');
    expect(String(w.getSelection())).toBe('betabold');
  });

  it('a link whose own style takes the colour from around it keeps showing that colour beside the selection', () => {
    // A quoted newsletter: white text on a dark cell, the link written with color: inherit.
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<div style="color: rgb(255, 255, 255);">Read our <a href="https://news.example/" style="color: inherit;">latest post</a> now.</div>';
    selectWord(w, $('#l2'), 'Read');
    reset(ctx, 'foreColor');
    const link = $('#l2 a');
    expect(link.parentElement.tagName).toBe('SPAN');
    expect(link.parentElement.style.color).toBe('rgb(255, 255, 255)');
  });

  it('text in an element that only passes the colour on keeps it beside the selection (inherit, currentcolor, an empty font colour)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    for (const inner of ['<b style="color: inherit;">bb cc</b>', '<b style="color: currentcolor;">bb cc</b>', '<font color="">bb cc</font>']) {
      $('#l2').innerHTML = `<span style="color: ${RED};">aa ${inner} dd</span>`;
      selectWord(w, $('#l2'), 'bb');
      reset(ctx, 'foreColor');
      const kept = [...$('#l2').querySelectorAll('span')].find((s) => s.textContent === ' cc');
      expect(kept, inner).toBeTruthy();
      expect(kept.style.color).toBe(RED);
    }
  });

  it('a highlight runs on through spans with a transparent background beside the selection (as Google Docs writes them)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<span style="background-color: rgb(255, 255, 0);"><span style="background-color: transparent;">Please review </span>'
      + '<span style="background-color: transparent;">by Friday.</span></span>';
    selectWord(w, $('#l2'), 'by Friday.');
    reset(ctx, 'hiliteColor');
    const yellow = [...$('#l2').querySelectorAll('span')].filter((s) => s.style.backgroundColor === 'rgb(255, 255, 0)');
    expect(yellow.map((s) => s.textContent)).toEqual(['Please review ']);
  });

  it("Chrome's Select All, which ends before an empty last line, takes that line in too", async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div>';
    key($('#ed'), { key: 'a', ctrlKey: true });
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0); // what Chrome makes of it
    await tick(w);
    reset(ctx, 'foreColor');
    expect($('#ed').innerHTML).toBe('<div id="l1">Hello there</div><div id="e"><br></div>');
    // Only the colour: the selection still ends where it did, not after the empty line.
    const r = w.getSelection().getRangeAt(0);
    expect([r.endContainer.nodeName, r.endOffset]).toEqual(['#text', 11]);
  });

  it('a triple-click on the last line with text (Chrome ends it at the empty line after) takes nothing more in', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">line one</font></div><div id="l2"><font color="#ef4444">line two</font></div>'
      + '<div id="e"><font color="#ef4444"><br></font></div>';
    selectFrom(w, $('#l2 font').firstChild, 0, $('#e'), 0);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('line two');
    expect($('#e').innerHTML).toBe('<font color="#ef4444"><br></font>');
    expect(String(w.getSelection())).toBe('line two');
  });

  it('a highlighted no-break space after all the text is content too: it keeps its highlight', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    const nbsp = String.fromCharCode(160);
    $('#ed').innerHTML = `<div id="l1"><span style="background-color: ${RED};">Hello there</span></div>`
      + `<div id="e"><span style="background-color: ${RED};">${nbsp}</span></div>`;
    selectFrom(w, $('#l1 span').firstChild, 0, $('#e'), 0);
    reset(ctx, 'hiliteColor');
    expect($('#l1').innerHTML).toBe('Hello there');
    expect($('#e span').style.backgroundColor).toBe(RED);
  });

  it('Ctrl+Shift+End from the middle (Chrome ends it before an empty last line) takes that line in too', async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key } = ctx;
    $('#ed').innerHTML = '<div id="l1">first line</div><div id="l2"><font color="#ef4444">alpha beta</font></div>'
      + '<div id="e"><font color="#ef4444"><br></font></div>';
    key($('#ed'), { key: 'End', ctrlKey: true, shiftKey: true });
    selectFrom(w, $('#l2 font').firstChild, 6, $('#e'), 0);
    await tick(w);
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<br>');
    expect(String(w.getSelection())).toBe('beta');
  });

  it('a triple-click on the only line makes the same range in Chrome, but no Select All key: the empty lines keep their colour', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div>';
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<font color="#ef4444"><br></font>');
  });

  it('a press in the text after Select All makes the next selection one of another kind', async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key, mousedown } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div>';
    key($('#ed'), { key: 'a', ctrlKey: true });
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    await tick(w);
    mousedown($('#l1')); // a triple-click, making the very same range
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<font color="#ef4444"><br></font>');
  });

  it('Select All still counts after a key that left it in place (Bold), not after one that changed it', async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key, click } = ctx;
    const body = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div>';
    $('#ed').innerHTML = body;
    key($('#ed'), { key: 'a', ctrlKey: true });
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    await tick(w);
    key($('#ed'), { key: 'b', ctrlKey: true }); // the selection stays where it is
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<br>');
    // Changed after it (Shift+Home from the end of the first word, say): another selection.
    click(w.document.body);
    $('#ed').innerHTML = body;
    key($('#ed'), { key: 'a', ctrlKey: true });
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    await tick(w);
    selectFrom(w, $('#l1 font').firstChild, 6, $('#e'), 0);
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<font color="#ef4444"><br></font>');
  });

  it('Ctrl+End, then Ctrl+Shift+Home: everything selected backwards takes the empty last line in too', async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div>';
    key($('#ed'), { key: 'End', ctrlKey: true });
    key($('#ed'), { key: 'Home', ctrlKey: true, shiftKey: true });
    $('#ed').focus();
    w.getSelection().setBaseAndExtent($('#e'), 0, $('#l1 font').firstChild, 0);
    await tick(w);
    reset(ctx, 'foreColor');
    expect($('#ed').innerHTML).toBe('<div id="l1">Hello there</div><div id="e"><br></div>');
  });

  it('but not an empty line with more text after it, which the selection did not reach', async () => {
    const ctx = load({ withToolbar: true });
    const { w, $, key } = ctx;
    $('#ed').innerHTML = '<div id="l1"><font color="#ef4444">Hello there</font></div><div id="e"><font color="#ef4444"><br></font></div><div>more</div>';
    key($('#ed'), { key: 'End', ctrlKey: true, shiftKey: true });
    selectFrom(w, $('#l1 font').firstChild, 0, $('#e'), 0);
    await tick(w);
    reset(ctx, 'foreColor');
    expect($('#e').innerHTML).toBe('<font color="#ef4444"><br></font>');
  });

  it('Firefox: every range of a selection of several loses the colour (words picked with Ctrl)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l1').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    $('#l3').innerHTML = '<font color="#ef4444">delta epsilon zeta</font>';
    const word = (line, text) => {
      const t = line.querySelector('font').firstChild;
      const r = w.document.createRange();
      r.setStart(t, t.data.indexOf(text));
      r.setEnd(t, t.data.indexOf(text) + text.length);
      return r;
    };
    const sel = multiSelection(w, [word($('#l1'), 'beta'), word($('#l3'), 'epsilon')]);
    reset(ctx, 'foreColor');
    expect($('#l1').innerHTML).toBe('<font color="#ef4444">alpha </font>beta<font color="#ef4444"> gamma</font>');
    expect($('#l3').innerHTML).toBe('<font color="#ef4444">delta </font>epsilon<font color="#ef4444"> zeta</font>');
    expect(String(sel)).toBe('beta|epsilon');
  });

  it('Firefox: two ranges in the same text are both reset (the later one is split first, so the earlier stays where it was)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma delta</font>';
    const t = $('#l2 font').firstChild;
    const part = (text) => {
      const r = w.document.createRange();
      r.setStart(t, t.data.indexOf(text));
      r.setEnd(t, t.data.indexOf(text) + text.length);
      return r;
    };
    const sel = multiSelection(w, [part('beta'), part('delta')]);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha </font>beta<font color="#ef4444"> gamma </font>delta');
    expect(String(sel)).toBe('beta|delta');
  });

  it('Firefox: table cells dragged across all lose the colour, the others keep it', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = `<table style="color: ${RED};"><tbody><tr id="r1"><td>a1</td><td>a2</td></tr>`
      + '<tr id="r2"><td>b1</td><td>b2</td></tr></tbody></table>';
    const cell = (row, i) => {
      const r = w.document.createRange();
      r.setStart(row, i);
      r.setEnd(row, i + 1);
      return r;
    };
    multiSelection(w, [cell($('#r1'), 0), cell($('#r2'), 1)]);
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe(`<table><tbody><tr id="r1"><td>a1</td><td style="color: ${RED};">a2</td></tr>`
      + `<tr id="r2"><td style="color: ${RED};">b1</td><td>b2</td></tr></tbody></table>`);
  });

  it('a selection made backwards stays backwards (Shift+Arrow afterwards moves the same end)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    const t = $('#l2 font').firstChild;
    $('#ed').focus();
    w.getSelection().setBaseAndExtent(t, 10, t, 6); // from after "beta" back to its start
    w.document.dispatchEvent(new w.Event('selectionchange'));
    reset(ctx, 'foreColor');
    const sel = w.getSelection();
    expect(String(sel)).toBe('beta');
    expect([sel.anchorNode.data, sel.anchorOffset, sel.focusOffset]).toEqual(['beta', 4, 0]);
  });

  it('a whole long mail in one colour is quick (no work per pair of nodes)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    const lines = Array.from({ length: 3000 }, (_, i) => `<div>line ${i}</div>`).join('');
    $('#l2').innerHTML = `<font color="#ef4444">${lines}</font>`;
    const r = w.document.createRange();
    r.selectNodeContents($('#l2'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    const t0 = Date.now();
    reset(ctx, 'foreColor');
    expect(Date.now() - t0).toBeLessThan(3000);
    expect($('#l2 font')).toBeNull();
    expect($('#l2').children).toHaveLength(3000);
  });
});

describe('reset needs selected text', () => {
  function caretIn(w, node, offset) {
    w.document.getElementById('ed').focus();
    const r = w.document.createRange();
    r.setStart(node, offset);
    r.collapse(true);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    w.document.dispatchEvent(new w.Event('selectionchange'));
  }

  it('at a bare caret the button is shown disabled and does nothing, in both pickers', () => {
    const ctx = load({ withToolbar: true });
    const { w, $, click } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta</font>';
    const seen = [];
    $('#ed').addEventListener('mcpm-scripted-edit', () => seen.push(1));
    for (const cmd of ['foreColor', 'hiliteColor']) {
      caretIn(w, $('#l2 font').firstChild, 6);
      click($(`.editor-color-btn[data-cmd="${cmd}"]`));
      const btn = $('.color-picker-panel.open .cp-reset');
      expect(btn.getAttribute('aria-disabled'), cmd).toBe('true');
      click(btn);
      expect($('#l2').innerHTML).toBe('<font color="#ef4444">alpha beta</font>');
      expect(w.getSelection().isCollapsed).toBe(true);
      click(w.document.body);
    }
    expect(seen).toEqual([]);
  });

  it('enabled as soon as text is selected while the picker is open (the keyboard can)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $, click, select } = ctx;
    caretIn(w, $('#l2').firstChild, 3);
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    const btn = $('.color-picker-panel.open .cp-reset');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    select('l3');
    expect(btn.getAttribute('aria-disabled')).toBe('false');
    caretIn(w, $('#l3').firstChild, 2);
    expect(btn.getAttribute('aria-disabled')).toBe('true');
  });

  it('a colour applied at a bare caret from the hex field leaves the focus in the text (Chrome would drop it for typing)', () => {
    const ctx = load({ withToolbar: true });
    const { w, $, calls, click } = ctx;
    caretIn(w, $('#l2').firstChild, 3);
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    const input = $('.color-picker-panel.open .cp-hex-input');
    input.focus();
    input.value = '#12ab3f';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(calls).toEqual([{ cmd: 'foreColor', value: '#12AB3F', selected: '' }]);
    expect(w.document.activeElement).toBe($('#ed'));
  });
});

describe('keyboard and focus', () => {
  function typeHex(w, panel, value) {
    const input = panel.querySelector('.cp-hex-input');
    input.value = value;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  }
  // Chrome moves the document's selection into the hex field when it takes the focus.
  function focusHexLikeChrome(w, panel) {
    const input = panel.querySelector('.cp-hex-input');
    input.focus();
    const r = w.document.createRange();
    r.setStart(panel.querySelector('.cp-control-row'), 0);
    r.collapse(true);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    w.document.dispatchEvent(new w.Event('selectionchange'));
    return input;
  }

  it('the hex field in the editor: typing applies nothing, Enter applies to the selected text and leaves the focus in the field', () => {
    const { w, $, calls, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    const panel = $('.color-picker-panel.open');
    const input = focusHexLikeChrome(w, panel);
    typeHex(w, panel, '#12ab3f');
    expect(calls).toEqual([]);
    input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(calls).toEqual([{ cmd: 'foreColor', value: '#12AB3F', selected: 'second line' }]);
    // Left in the text, whose words are selected, the next key would replace them.
    expect(w.document.activeElement).toBe(input);
    click(panel.querySelector('.cp-preview'));
    expect(calls[1]).toMatchObject({ cmd: 'foreColor', selected: 'second line' });
  });

  it('closing the picker while the focus is in it gives the focus and the selection back to the text', () => {
    const { w, $, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    focusHexLikeChrome(w, $('.color-picker-panel.open'));
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect($('.color-picker-panel.open')).toBeNull();
    expect(w.document.activeElement).toBe($('#ed'));
    expect(String(w.getSelection())).toBe('second line');
  });

  it('a selection already in place is not set again (it would drop what a caret carries for the next typing)', () => {
    const { w, $, select, click } = load({ withToolbar: true });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    const sel = w.getSelection();
    let resets = 0;
    const orig = sel.removeAllRanges.bind(sel);
    sel.removeAllRanges = () => { resets += 1; orig(); };
    click($('.color-picker-panel.open .cp-swatch'));
    expect(resets).toBe(1); // only the (fake) command's own reselection
  });

  it('a picker that popup.js hid first is still unregistered, so the next Escape is not swallowed', () => {
    const { w, $, select, click } = load({
      withToolbar: true,
      // popup.js's own document click handler runs before the toolbar's and hides every picker.
      beforeInit: (win) => win.document.addEventListener('click', () => {
        win.document.querySelectorAll('.color-picker-panel.open').forEach((p) => p.classList.remove('open'));
      }),
    });
    select('l2');
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    click($('#l3'));
    const seen = [];
    w.document.addEventListener('keydown', (e) => seen.push(e.key));
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(seen).toEqual(['Escape']);
  });

  it('popup.js runs no mail shortcut from a key in a colour picker or an editor toolbar (a letter there would archive)', () => {
    const { w } = load();
    const calls = [];
    // Everything the handler calls stands in, each call noted by name.
    const stub = (name) => new Proxy(function () {}, {
      get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : stub(name + '.' + String(k))),
      apply: () => {
        calls.push(name);
        return stub(name + '()');
      },
    });
    const scope = new Proxy({}, {
      has: () => true,
      get: (t, k) => (k === Symbol.unscopables ? undefined : k in w ? w[k] : stub(String(k))),
    });
    new w.Function('scope', 'with (scope) {' + GLOBAL_KEYS + '}')(scope);
    const panel = w.PopupColorPicker.create('#962754', () => {});
    w.document.body.appendChild(panel);
    const bar = w.document.createElement('div');
    bar.className = 'compose-editor-toolbar';
    bar.innerHTML = '<button id="tbb">B</button>';
    w.document.body.appendChild(bar);
    const press = (el, key) => {
      calls.length = 0;
      const ev = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, calls: calls.slice() };
    };
    for (const el of [panel.querySelector('.cp-swatch'), panel.querySelector('.cp-reset'), w.document.getElementById('tbb')]) {
      for (const key of ['e', '#', 'Enter', 'j']) {
        expect(press(el, key), el.className + ' ' + key).toEqual({ prevented: false, calls: [] });
      }
    }
    // Elsewhere the same keys do reach the shortcuts (the stand-ins are called).
    expect(press(w.document.body, 'j').calls.length).toBeGreaterThan(0);
    // Escape on a toolbar button still closes the preview; in a picker it is the picker's own.
    expect(press(w.document.getElementById('tbb'), 'Escape').calls.length).toBeGreaterThan(0);
    expect(press(panel.querySelector('.cp-swatch'), 'Escape')).toEqual({ prevented: false, calls: [] });
  });
});

describe('a reset is undone and redone exactly, with the same nodes', () => {
  const CTRL_Z = { key: 'z', code: 'KeyZ', ctrlKey: true };
  const CTRL_Y = { key: 'y', code: 'KeyY', ctrlKey: true };

  /** A coloured line with one word selected and reset; what it was and what it became. */
  function resetWord(ctx, cmd = 'foreColor') {
    const { w, $ } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    const font = $('#l2 font');
    const text = font.firstChild;
    selectWord(w, $('#l2'), 'beta');
    const before = $('#ed').innerHTML;
    reset(ctx, cmd);
    return { font, text, before, after: $('#ed').innerHTML };
  }

  it('the toolbar announces the state before and hands over the undo and redo after; an ordinary colour does neither', () => {
    const ctx = load({ withToolbar: true });
    const { w, $, click } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444">second line</font>';
    const seen = [];
    $('#ed').addEventListener('mcpm-scripted-edit', (e) => seen.push([$('#l2').innerHTML, e.detail]));
    const r = w.document.createRange();
    r.selectNodeContents($('#l2 font'));
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(r);
    click($('.editor-color-btn[data-cmd="foreColor"]'));
    click($('.color-picker-panel.open .cp-swatch'));
    expect(seen).toEqual([]);
    click($('.color-picker-panel.open .cp-reset'));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(['<font color="#6D4AFF">second line</font>', null]);
    expect(seen[1][0]).toBe('second line');
    expect(typeof seen[1][1].undo).toBe('function');
    expect(typeof seen[1][1].redo).toBe('function');
  });

  it('its undo puts the very same nodes back, the text whole again and selected as before; redo makes it again', () => {
    const ctx = load({ withToolbar: true });
    const { w, $ } = ctx;
    let detail = null;
    $('#ed').addEventListener('mcpm-scripted-edit', (e) => { if (e.detail) detail = e.detail; });
    const { font, text, before, after } = resetWord(ctx);
    expect(after).toBe('<div id="l1">first line</div><div id="l2"><font color="#ef4444">alpha </font>beta'
      + '<font color="#ef4444"> gamma</font></div><div id="l3">third line</div>');
    for (let round = 0; round < 3; round++) {
      detail.undo();
      expect($('#ed').innerHTML).toBe(before);
      expect($('#l2 font')).toBe(font);
      expect(font.firstChild).toBe(text);
      expect(font.childNodes).toHaveLength(1);
      expect(text.data).toBe('alpha beta gamma');
      expect(String(w.getSelection())).toBe('beta');
      detail.redo();
      expect($('#ed').innerHTML).toBe(after);
      expect(String(w.getSelection())).toBe('beta');
    }
  });

  it('Ctrl+Z right after: the markup from before, with the same nodes; Ctrl+Y: the reset again; no older redo after that', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { font, text, before, after } = resetWord(ctx);
    const ed = $('#ed');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
    expect($('#l2 font')).toBe(font);
    expect(font.firstChild).toBe(text);
    expect(String(w.getSelection())).toBe('beta');
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(after);
    // The browser's own redo would bring back an older step, on text the reset changed.
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(after);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
  });

  it('the shortcut is found on any layout: by the key code the browser goes by without Latin letters, by letter with them', () => {
    const ctx = load({ withPopup: true });
    const { $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    // AltGr (Ctrl+Alt) on the Z key types a character, it is no undo.
    expect(key(ed, { key: 'ż', code: 'KeyZ', keyCode: 90, ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(ed.innerHTML).toBe(after);
    // Dvorak: ';' sits on the Z key; Ctrl+; is no undo for the browser either.
    expect(key(ed, { key: ';', code: 'KeyZ', keyCode: 186, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(ed.innerHTML).toBe(after);
    // Russian: the Z key types я, with the key code of Z.
    expect(key(ed, { key: 'я', code: 'KeyZ', keyCode: 90, ctrlKey: true }).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
    // Greek: the Y key types υ.
    expect(key(ed, { key: 'υ', code: 'KeyY', keyCode: 89, ctrlKey: true }).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(after);
    // German: the letter decides; Z sits where Y is on an English keyboard.
    expect(key(ed, { key: 'z', code: 'KeyY', keyCode: 90, ctrlKey: true }).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
    expect(key(ed, { key: 'Z', code: 'KeyY', keyCode: 90, ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(after);
  });

  it('the context menu\'s Undo and Redo (beforeinput) the same, when the browser lets them be cancelled', () => {
    const ctx = load({ withPopup: true });
    const { w, $ } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    const input = (inputType, cancelable) => {
      const ev = new w.InputEvent('beforeinput', { inputType, cancelable, bubbles: true });
      ed.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(input('historyUndo', false)).toBe(false);
    expect(ed.innerHTML).toBe(after);
    expect(input('historyUndo', true)).toBe(true);
    expect(ed.innerHTML).toBe(before);
    expect(input('historyRedo', true)).toBe(true);
    expect(ed.innerHTML).toBe(after);
  });

  it('with the focus still on the picker\'s button (a reset from the keyboard) too, but not in the hex field', () => {
    const ctx = load({ withPopup: true });
    const { $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    const hex = $('.color-picker-panel.open .cp-hex-input');
    expect(key(hex, CTRL_Z).defaultPrevented).toBe(false);
    expect(ed.innerHTML).toBe(after);
    const btn = $('.color-picker-panel.open .cp-reset');
    expect(key(btn, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
    expect(key(btn, CTRL_Y).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(after);
  });

  it('typing on top of the reset: the browser undoes that first, then Ctrl+Z takes the reset back, and its redo is the browser\'s', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    const beta = $('#l2').childNodes[1];
    beta.data = 'betaX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's own undo of the typing
    beta.data = 'beta'; // which it does
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(ed.innerHTML).toBe(after);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false); // the browser redoes its own typing
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
  });

  it('an edit after undoing the reset leaves nothing of it to redo', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { text, before } = resetWord(ctx);
    const ed = $('#ed');
    key(ed, CTRL_Z);
    expect(ed.innerHTML).toBe(before);
    text.data = 'alpha beta gammaX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    text.data = 'alpha beta gamma'; // the browser's undo of that
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(ed.innerHTML).toBe(before);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false);
    expect(ed.innerHTML).toBe(before);
  });

  it('should the nodes have been replaced meanwhile, the markup from before still comes back', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    // The same markup, all new nodes (a script setting the content again).
    const parsed = new w.DOMParser().parseFromString(ed.innerHTML, 'text/html');
    ed.replaceChildren(...parsed.body.childNodes);
    expect(ed.innerHTML).toBe(after);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(before);
  });

  it('stepped back past the reset and forward again: the state in between comes back, not the reset', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    w.historyOf(ed).record(); // the text as the editor opened with it
    const { before } = resetWord(ctx);
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    key(ed, CTRL_Z); // the reset's own undo
    expect(ed.innerHTML).toBe(before);
    key(ed, CTRL_Z); // nothing for the browser to undo here: the saved history steps back
    await tick();
    expect(ed.innerHTML).not.toBe(before);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false);
    await tick();
    expect(ed.innerHTML).toBe(before);
  });

  it('the saved history follows, so the next fallback step goes on from the state before the reset', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    const hist = w.historyOf(ed);
    const states = () => hist.serialize();
    expect(states()[hist.index]).toBe(after);
    expect(states()[hist.index - 1]).toBe(before);
    key(ed, CTRL_Z);
    expect(states()[hist.index]).toBe(before);
    key(ed, CTRL_Y);
    expect(states()[hist.index]).toBe(after);
  });

  it('undo puts attributes back in their order, so the markup and the nodes are the very ones from before', () => {
    // The browser's own font size command makes exactly this after a colour.
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    $('#l2').innerHTML = '<font color="#ef4444" size="5">alpha beta gamma</font>';
    const font = $('#l2 font');
    const text = font.firstChild;
    selectWord(w, $('#l2'), 'beta');
    const before = $('#ed').innerHTML;
    reset(ctx, 'foreColor');
    expect($('#l2').innerHTML).toBe('<font size="5"><font color="#ef4444">alpha </font>beta<font color="#ef4444"> gamma</font></font>');
    expect(key($('#ed'), CTRL_Z).defaultPrevented).toBe(true);
    expect($('#ed').innerHTML).toBe(before);
    expect($('#l2 font')).toBe(font); // not rebuilt from the markup
    expect(font.firstChild).toBe(text);
    expect(String(w.getSelection())).toBe('beta');
  });

  it('several resets come back one by one, newest first, each with its own nodes, and go again in order', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    const text = $('#l2 font').firstChild;
    const s0 = ed.innerHTML;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    const s1 = ed.innerHTML;
    selectWord(w, $('#l2'), 'gamma');
    reset(ctx, 'foreColor');
    const s2 = ed.innerHTML;
    expect(s2).toBe('<div id="l1">first line</div><div id="l2"><font color="#ef4444">alpha </font>beta'
      + '<font color="#ef4444"> </font>gamma</div><div id="l3">third line</div>');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(s1);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(s0);
    expect($('#l2 font').firstChild).toBe(text);
    expect(text.data).toBe('alpha beta gamma');
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(s1);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(true);
    expect(ed.innerHTML).toBe(s2);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(true); // nothing older for the browser to redo
    expect(ed.innerHTML).toBe(s2);
  });

  it('typing between two resets is undone by the browser in its place, between them', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    const s0 = ed.innerHTML;
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    const s1 = ed.innerHTML;
    const first = $('#l1').firstChild;
    first.data = 'first lineX'; // typed elsewhere
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    selectWord(w, $('#l2'), 'gamma');
    reset(ctx, 'foreColor');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // the second reset
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the typing: the browser's
    first.data = 'first line'; // which it takes back
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(ed.innerHTML).toBe(s1);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // the first reset
    expect(ed.innerHTML).toBe(s0);
  });

  it('each editor keeps its own: a reset in the other one does not take this one\'s place', () => {
    const ctx = load({ withPopup: true, twoEditors: true });
    const { w, $, key, click } = ctx;
    const { before } = resetWord(ctx);
    $('#m1').innerHTML = '<font color="#ef4444">other line</font>';
    selectWord(w, $('#m1'), 'other');
    click($('#tb2 .editor-color-btn[data-cmd="foreColor"]'));
    click($('.color-picker-panel.open .cp-reset'));
    expect($('#m1').innerHTML).toBe('other<font color="#ef4444"> line</font>');
    expect(key($('#ed'), CTRL_Z).defaultPrevented).toBe(true);
    expect($('#ed').innerHTML).toBe(before);
    expect($('#m1').innerHTML).toBe('other<font color="#ef4444"> line</font>');
  });

  it('Ctrl+Z in another colour picker (account colours in the settings) is not the editor\'s', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { after } = resetWord(ctx);
    expect($('.color-picker-panel.open').dataset.editor).toBe('ed');
    const other = w.PopupColorPicker.create('#6D4AFF', () => {});
    w.document.body.appendChild(other);
    expect(key(other.querySelector('.cp-swatch'), CTRL_Z).defaultPrevented).toBe(false);
    expect($('#ed').innerHTML).toBe(after);
  });

  it('a colour applied after a reset (Chrome: an input event with no type) is an edit, whose redo is the browser own', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key, click } = ctx;
    const { after } = resetWord(ctx);
    const ed = $('#ed');
    selectWord(w, $('#l2'), 'gamma');
    click($('.color-picker-panel.open .cp-swatch'));
    expect(ed.innerHTML).not.toBe(after);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser undoes the colour
    ed.innerHTML = after;
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false); // and redoes it: not swallowed
  });

  it('a colour applied after undoing a reset is a new edit: the reset is not redone over it', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key, click } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    key(ed, CTRL_Z);
    expect(ed.innerHTML).toBe(before);
    selectWord(w, $('#l2'), 'gamma');
    click($('.color-picker-panel.open .cp-swatch'));
    ed.innerHTML = before; // the browser undoes the colour
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false);
    await new Promise((resolve) => w.setTimeout(resolve, 0));
    expect(ed.innerHTML).not.toBe(after);
  });

  it('typing after undoing a reset, then a quick Ctrl+Y: the typing stays and the reset does not come back', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { text, before, after } = resetWord(ctx);
    const ed = $('#ed');
    key(ed, CTRL_Z);
    expect(ed.innerHTML).toBe(before);
    text.data = 'alpha beta gammax';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'x', bubbles: true }));
    const typed = ed.innerHTML;
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false); // nothing for the browser to redo either
    await new Promise((resolve) => w.setTimeout(resolve, 0));
    expect(ed.innerHTML).toBe(typed);
    expect(ed.innerHTML).not.toBe(after);
  });

  it('a letter typed and deleted again after a reset goes first: the browser undoes those, then the reset', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before, after } = resetWord(ctx);
    const ed = $('#ed');
    const gamma = $('#l2').lastChild.firstChild; // " gamma"
    gamma.data = ' gammaX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    gamma.data = ' gamma';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
    expect(ed.innerHTML).toBe(after); // the same markup as right after the reset
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's: the deletion
    gamma.data = ' gammaX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's: the typing
    gamma.data = ' gamma';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // now the reset
    expect(ed.innerHTML).toBe(before);
  });

  it('past the cap the oldest reset goes, and undo stops there instead of running the browser on its text', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const words = Array.from({ length: 31 }, (_, i) => 'w' + i);
    $('#l2').innerHTML = `<font color="#ef4444">${words.join(' ')}</font>`;
    // In order, so the first match of each word is that word (w1 comes before w10).
    for (const word of words) {
      selectWord(w, $('#l2'), word);
      reset(ctx, 'foreColor');
    }
    const ed = $('#ed');
    const last = ed.innerHTML;
    for (let i = 0; i < 30; i++) {
      const was = ed.innerHTML;
      expect(key(ed, CTRL_Z).defaultPrevented, 'undo ' + i).toBe(true);
      expect(ed.innerHTML, 'undo ' + i).not.toBe(was);
    }
    const stop = ed.innerHTML;
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // the stop: the first reset is no longer kept
    expect(ed.innerHTML).toBe(stop);
    for (let i = 0; i < 30; i++) expect(key(ed, CTRL_Y).defaultPrevented, 'redo ' + i).toBe(true);
    expect(ed.innerHTML).toBe(last);
  });

  it('a pasted image makes the markup kept big: past the budget, undo stops at the oldest reset it could not keep', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    $('#l1').innerHTML = '<img src="data:image/png;base64,' + 'A'.repeat(4.5 * 1024 * 1024) + '">';
    $('#l2').innerHTML = '<font color="#ef4444">alpha beta gamma</font>';
    selectWord(w, $('#l2'), 'beta');
    reset(ctx, 'foreColor');
    const first = $('#ed').innerHTML;
    selectWord(w, $('#l2'), 'gamma');
    reset(ctx, 'foreColor');
    const ed = $('#ed');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true);
    expect(ed.innerHTML === first).toBe(true);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // the stop
    expect(ed.innerHTML === first).toBe(true);
  });

  it('a new text in the editor (another message, a new mail) leaves nothing of the old one to undo or redo', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before } = resetWord(ctx);
    const ed = $('#ed');
    key(ed, CTRL_Z);
    // popup.js fills the editor again (the same quote, say) and forgets the old text's undo.
    const parsed = new w.DOMParser().parseFromString(before, 'text/html');
    ed.replaceChildren(...parsed.body.childNodes);
    w.forgetEditorUndo(ed);
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false);
    await tick();
    expect(ed.innerHTML).toBe(before);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false);
    await tick();
    expect(ed.innerHTML).toBe(before);
  });

  it('popup.js forgets it wherever it gives an editor a new text (a draft brings its own history)', () => {
    const lines = POPUP.split(NL);
    const next = (line) => lines[lines.indexOf(line) + 1];
    expect(next("    replyBody.textContent = '';")).toBe('    _forgetEditorUndo(replyBody);'); // a message opened
    // The same reply in another mode (Reply, Forward) keeps its history: its typing can be undone back to.
    const prefill = lines.indexOf('  function _prefillReplyBody() {');
    expect(lines.slice(prefill + 1, prefill + 3)).toContain('    _forgetEditorUndo(replyBody, true);');
    expect(next("        replyBody.textContent = '';")).toBe('        _forgetEditorUndo(replyBody);'); // sent
    expect(next("    composeBody.textContent = '';")).toBe('    _forgetEditorUndo(composeBody);'); // a new mail
    expect(next("        _setHTML(composeBody, draft.composeBody || '');")).toBe('        _forgetEditorUndo(composeBody, true);');
    expect(next("        _setHTML(replyBody, draft.replyBody || '');")).toBe('        _forgetEditorUndo(replyBody, true);');
  });

  it('undone or redone from a picker button, the focus stays on the button (the next key would replace the text)', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    resetWord(ctx);
    const btn = $('.color-picker-panel.open .cp-reset');
    btn.focus();
    // Selecting text in an editor moves the focus there, in both browsers.
    const sel = w.getSelection();
    const add = sel.addRange.bind(sel);
    sel.addRange = (r) => { add(r); $('#ed').focus(); };
    expect(key(btn, CTRL_Z).defaultPrevented).toBe(true);
    expect(w.document.activeElement).toBe(btn);
    expect(key(btn, CTRL_Y).defaultPrevented).toBe(true);
    expect(w.document.activeElement).toBe(btn);
  });

  it('at the stop, edits made there are undone first (one typed and deleted again too); then the stop holds', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const words = Array.from({ length: 31 }, (_, i) => 'w' + i);
    $('#l2').innerHTML = `<font color="#ef4444">${words.join(' ')}</font>`;
    for (const word of words) {
      selectWord(w, $('#l2'), word);
      reset(ctx, 'foreColor');
    }
    const ed = $('#ed');
    for (let i = 0; i < 30; i++) key(ed, CTRL_Z);
    const stop = ed.innerHTML;
    const t = $('#l1').firstChild; // "first line"
    const edit = (data, inputType) => {
      t.data = data;
      ed.dispatchEvent(new w.InputEvent('input', { inputType, bubbles: true }));
    };
    edit('first lineX', 'insertText');
    edit('first line', 'deleteContentBackward');
    expect(ed.innerHTML).toBe(stop);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's: the deletion
    edit('first lineX', 'historyUndo');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's: the typing
    edit('first line', 'historyUndo');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(true); // the stop
    expect(ed.innerHTML).toBe(stop);
  });

  it('edits on a reset, undone by the browser and redone again, cover the reset once more', () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { after } = resetWord(ctx);
    const ed = $('#ed');
    const gamma = $('#l2').lastChild.firstChild; // " gamma"
    const edit = (data, inputType) => {
      gamma.data = data;
      ed.dispatchEvent(new w.InputEvent('input', { inputType, bubbles: true }));
    };
    edit(' gammaX', 'insertText');
    edit(' gamma', 'deleteContentBackward');
    key(ed, CTRL_Z);
    edit(' gammaX', 'historyUndo');
    key(ed, CTRL_Z);
    edit(' gamma', 'historyUndo'); // back to the reset's result, nothing on top
    key(ed, CTRL_Y);
    edit(' gammaX', 'historyRedo');
    key(ed, CTRL_Y);
    edit(' gamma', 'historyRedo'); // the same markup, but the edits are on top again
    expect(ed.innerHTML).toBe(after);
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false); // the browser's: the deletion first
  });

  it('the browser redoing edits after a reset is noted: an extra Ctrl+Y finds nothing ahead', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { after } = resetWord(ctx);
    const ed = $('#ed');
    const hist = w.historyOf(ed);
    const gamma = $('#l2').lastChild.firstChild; // " gamma"
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    // A key, what the browser does with it by default (if anything), and the turn after it.
    const press = async (combo, data, inputType) => {
      key(ed, combo);
      if (data !== undefined) {
        gamma.data = data;
        ed.dispatchEvent(new w.InputEvent('input', { inputType, bubbles: true }));
      }
      await tick();
    };
    gamma.data = ' gammaX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    hist.record(); // the typing pause
    gamma.data = ' gamma';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
    await press(CTRL_Z, ' gammaX', 'historyUndo');
    await press(CTRL_Z, ' gamma', 'historyUndo');
    await press(CTRL_Z); // the reset's own undo
    await press(CTRL_Y); // and redo
    await press(CTRL_Y, ' gammaX', 'historyRedo');
    await press(CTRL_Y, ' gamma', 'historyRedo');
    expect(ed.innerHTML).toBe(after);
    await press(CTRL_Y); // nothing left for the browser either
    expect(ed.innerHTML).toBe(after); // not the saved state with the X
  });

  it('an edit drops the saved states ahead at once: after the browser undoes it, redo does not reach past it', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    ed.innerHTML = 'B';
    const hist = w.historyOf(ed);
    hist.restore(['A', 'B', 'C']); // a draft saved after an undo: it shows B, C lies ahead
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    ed.firstChild.data = 'BX';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'insertText', data: 'X', bubbles: true }));
    key(ed, CTRL_Z); // the browser undoes the X
    ed.firstChild.data = 'B';
    ed.dispatchEvent(new w.InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    key(ed, CTRL_Z); // nothing left for the browser: the saved state before
    await tick();
    expect(ed.innerHTML).toBe('A');
    key(ed, CTRL_Y);
    await tick();
    expect(ed.innerHTML).toBe('B');
    key(ed, CTRL_Y);
    await tick();
    expect(ed.innerHTML).toBe('B'); // C was dropped by the edit
  });

  it('a browser undo that changes nothing (its steps on text a script replaced) does not hold up the saved history', async () => {
    // As after a Scribe Replace or a switch between Reply and Forward: new text set by script.
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    const hist = w.historyOf(ed);
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    hist.record();
    const typed = ed.innerHTML;
    const parsed = new w.DOMParser().parseFromString('<div>Rewritten by Scribe</div>', 'text/html');
    ed.replaceChildren(...parsed.body.childNodes);
    const rewritten = ed.innerHTML;
    key(ed, CTRL_Z); // the browser's undo finds nothing to change here
    await tick();
    expect(ed.innerHTML).toBe(typed); // the first press steps back already
    key(ed, CTRL_Y);
    await tick();
    expect(ed.innerHTML).toBe(rewritten);
  });

  it('with pauses between the keys, an extra Ctrl+Y after the browser redid a typo and its deletion brings nothing back', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    const hist = w.historyOf(ed);
    const t = $('#l1').firstChild; // "first line"
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    const edit = (data, inputType) => {
      t.data = data;
      ed.dispatchEvent(new w.InputEvent('input', { inputType, bubbles: true }));
    };
    const pause = () => hist.record(); // what the idle record or the draft save does after a pause
    edit('first line one', 'insertText');
    pause();
    edit('first line oneX', 'insertText');
    pause();
    edit('first line one', 'deleteContentBackward');
    pause();
    key(ed, CTRL_Z);
    edit('first line oneX', 'historyUndo');
    await tick();
    pause();
    key(ed, CTRL_Z);
    edit('first line one', 'historyUndo');
    await tick();
    key(ed, CTRL_Y);
    edit('first line oneX', 'historyRedo');
    await tick();
    key(ed, CTRL_Y);
    edit('first line one', 'historyRedo');
    await tick();
    pause();
    key(ed, CTRL_Y); // nothing left for the browser to redo
    await tick();
    expect(t.data).toBe('first line one');
    key(ed, CTRL_Y);
    await tick();
    expect(t.data).toBe('first line one');
  });

  it("a step of the browser's own counts as a move for the history only when it changed something (by key or by menu)", async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const ed = $('#ed');
    const hist = w.historyOf(ed);
    let moves = 0;
    const moved = hist.moved;
    hist.moved = () => { moves += 1; moved(); };
    const t = $('#l1').firstChild;
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    const step = (inputType, data) => {
      ed.dispatchEvent(new w.InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }));
      if (data !== undefined) t.data = data;
      ed.dispatchEvent(new w.InputEvent('input', { inputType, bubbles: true }));
    };
    key(ed, CTRL_Z);
    step('historyUndo', 'first lin'); // by key, a change
    await tick();
    expect(moves).toBe(1);
    key(ed, CTRL_Z);
    step('historyUndo'); // by key, nothing changed: no move, the history steps instead
    await tick();
    expect(moves).toBe(1);
    step('historyRedo', 'first line'); // by the menu (no key), a change
    expect(moves).toBe(2);
    step('historyRedo'); // by the menu, nothing changed
    expect(moves).toBe(2);
  });

  it('a reply filled in again (Reply off and on) has nothing to redo: an undone reset does not come back into it', async () => {
    const ctx = load({ withPopup: true });
    const { w, $, key } = ctx;
    const { before } = resetWord(ctx);
    const ed = $('#ed');
    const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
    key(ed, CTRL_Z); // the reset's own undo
    expect(ed.innerHTML).toBe(before);
    // _prefillReplyBody: the same quote again, its history kept for the typing before.
    w.forgetEditorUndo(ed, true);
    const parsed = new w.DOMParser().parseFromString(before, 'text/html');
    ed.replaceChildren(...parsed.body.childNodes);
    key(ed, CTRL_Y);
    await tick();
    expect(ed.innerHTML).toBe(before);
  });

  it('the shortcut is otherwise left to the browser', () => {
    const ctx = load({ withPopup: true });
    const { $, key } = ctx;
    const ed = $('#ed');
    expect(key(ed, CTRL_Z).defaultPrevented).toBe(false);
    expect(key(ed, CTRL_Y).defaultPrevented).toBe(false);
  });
});
