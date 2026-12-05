/**
 * WYSIWYG editor toolbar initialization for the popup.
 *
 * Handles button commands (bold, italic, link, etc.), select commands
 * (font name/size), inline color pickers, and emoji picker.
 *
 * Extracted from popup.js to reduce that file's size.
 * Used for both the compose toolbar and the reply toolbar.
 */

const PopupEditorToolbar = (() => {

  // Shared registry of open toolbar popups (colour pickers + emoji), across
  // BOTH the compose and reply toolbars. Module-scoped (not per-init) so
  // opening any picker closes any other, and so popup.js can dismiss orphaned
  // pickers when the preview/compose panel closes (they are portaled to
  // <body>, so they don't get torn down with their panel).
  const activePopups = [];
  function closeAllPopups() {
    while (activePopups.length) activePopups.pop().close();
  }

  /**
   * Anchor a portaled popup to its toolbar button: prefer opening below,
   * flip above when there isn't room, and clamp to the viewport so it's
   * never cut off, regardless of window size (handles the popped-out,
   * resized window too).
   */
  function positionPopup(panel, anchorBtn) {
    const r = anchorBtn.getBoundingClientRect();
    const pw = panel.offsetWidth || 220;
    const ph = panel.offsetHeight || 200;
    const m = 6;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const spaceBelow = vh - r.bottom;
    const spaceAbove = r.top;
    let top = (spaceBelow >= ph + m || spaceBelow >= spaceAbove)
      ? r.bottom + m
      : r.top - ph - m;
    top = Math.max(m, Math.min(top, vh - ph - m));
    const left = Math.max(m, Math.min(r.right - pw, vw - pw - m));
    panel.style.position = 'fixed';
    panel.style.top = top + 'px';
    panel.style.left = left + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  // Escape closes any open editor popup first (and stops the keystroke from
  // also closing the surrounding preview/compose panel). Registered once;
  // editor-toolbar.js loads before popup.js so this runs before popup.js's
  // Escape handler. An entry marked passive has nothing on screen (a locked
  // Scribe trigger's pending check): it is cancelled too, but the key still
  // reaches popup.js.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activePopups.length) {
      const shown = activePopups.some((p) => !p.passive);
      closeAllPopups();
      if (shown) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    }
  });

  /**
   * Initialize a WYSIWYG editor toolbar.
   *
   * Attaches event listeners to all toolbar buttons, selects, color pickers,
   * and the emoji picker within the given toolbar element.
   *
   * @param {HTMLElement} toolbarEl - The toolbar container element.
   * @param {HTMLElement} editorEl - The contenteditable editor element.
   * @param {Function} createColorPicker - Color picker factory function.
   */
  /**
   * The <a href> the caret sits in, or null. Scoped to the editor so a link in
   * surrounding chrome can never be edited by accident.
   */
  function _anchorAt(range, editorEl) {
    if (!range) return null;
    let node = range.startContainer;
    if (node && node.nodeType === 3) node = node.parentNode;
    if (!node || !node.closest) return null;
    const a = node.closest('a[href]');
    return a && editorEl.contains(a) ? a : null;
  }

  /** Replace a link with its own contents, leaving the text behind. */
  function _unwrap(el) {
    const parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
  }

  function _escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function _escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function init(toolbarEl, editorEl, createColorPicker) {
    // Button commands (bold, italic, etc.). Skip color buttons, handled below
    for (const btn of toolbarEl.querySelectorAll('.editor-btn[data-cmd]:not(.editor-color-btn)')) {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        const cmd = btn.dataset.cmd;
        if (cmd === 'createLink') {
          // The selection is lost while the dialog holds focus, so capture it
          // first and put it back before running the command.
          const sel = window.getSelection();
          const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
          const anchor = _anchorAt(range, editorEl);

          // What the link should READ as. Editing an existing link offers its
          // current text; a fresh link offers the selection, so highlighting
          // "FAQ" and hitting the link button turns that word into the link
          // instead of dumping the address into the message.
          const selectedText = range && !range.collapsed ? range.toString() : '';
          const initialText = anchor ? anchor.textContent || '' : selectedText;

          const result = await ProtonDialog.form(ProtonI18n.t('insertLink'), [
            { name: 'text', label: ProtonI18n.t('linkText'), value: initialText,
              placeholder: ProtonI18n.t('linkTextPlaceholder') },
            // Editing an existing link offered an empty box, so the address had
            // to be retyped from memory to change it.
            { name: 'url', label: ProtonI18n.t('linkUrl'),
              value: anchor ? anchor.getAttribute('href') || '' : '',
              placeholder: 'https://' },
          ]);

          if (range) {
            editorEl.focus();
            sel.removeAllRanges();
            sel.addRange(range);
          }

          if (result !== null) {
            const href = (result.url || '').trim();
            const text = (result.text || '').trim();
            if (anchor) {
              // execCommand cannot help here: the selection is a caret inside
              // the link, and createLink on a collapsed selection does nothing.
              if (!href) {
                _unwrap(anchor);
              } else {
                anchor.setAttribute('href', href);
                // Only rewrite the text when it actually changed, so an
                // anchor wrapping an image or other markup keeps its contents
                // instead of being flattened to a string.
                if (text && text !== (anchor.textContent || '').trim()) {
                  anchor.textContent = text;
                }
              }
            } else if (href) {
              // One insert covers both cases. With a selection, insertHTML
              // replaces it, which is what makes the chosen text become the
              // link; with a caret it just inserts. createLink is no longer
              // involved because it can only ever reuse the selected text
              // verbatim and would ignore an edited label.
              document.execCommand('insertHTML', false,
                '<a href="' + _escapeAttr(href) + '">' +
                _escapeText(text || href) + '</a>');
            }
          }
        } else if (cmd === 'formatBlock' && btn.dataset.value) {
          document.execCommand('formatBlock', false, '<' + btn.dataset.value + '>');
        } else {
          document.execCommand(cmd, false, null);
        }
        editorEl.focus();
      });
    }

    // Select commands (fontName, fontSize)
    for (const sel of toolbarEl.querySelectorAll('.editor-select[data-cmd]')) {
      sel.addEventListener('change', () => {
        const val = sel.value;
        if (val) {
          document.execCommand(sel.dataset.cmd, false, val);
        }
        sel.selectedIndex = 0; // reset to label
        editorEl.focus();
      });
    }

    // The editor's selection while a colour picker is open: what every colour applies to. The
    // picker keeps it in place (it cancels its own mouse presses), but the hex field has to take
    // the focus while a code is typed, so the selection is kept here too and put back before each
    // colour. Taken when a picker opens and again on every selection change inside the editor
    // while one is open (the command rewraps the text; the keyboard can change the selection).
    // Every range of it (Firefox makes several of table cells dragged across, or of words picked
    // with Ctrl), and which way a single one runs, so Shift+Arrow afterwards moves the same end.
    let colorRanges = [];
    let colorBackward = false;
    let colorPickerOpen = false;
    // The open picker's reset button (Reset to default, Remove highlight). It takes the colour off
    // selected text, so it is shown disabled while there is only a caret in the text.
    let openReset = null;
    const _selectionRanges = (sel) => Array.from({ length: sel ? sel.rangeCount : 0 }, (_, i) => sel.getRangeAt(i));
    const _inEditor = (ranges) => ranges.length > 0 && ranges.every((r) => editorEl.contains(r.commonAncestorContainer));
    const _onlyCaret = () => colorRanges.every((r) => r.collapsed);
    /** Whether the selection runs backwards (its focus before its anchor). */
    function _isBackward(sel) {
      if (sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return false;
      const r = document.createRange();
      r.setStart(sel.anchorNode, sel.anchorOffset);
      r.setEnd(sel.focusNode, sel.focusOffset); // an end before the start collapses the range
      return r.collapsed;
    }
    function _keepColorRange() {
      const sel = window.getSelection();
      const ranges = _selectionRanges(sel);
      if (_inEditor(ranges)) {
        colorRanges = ranges.map((r) => r.cloneRange());
        colorBackward = ranges.length === 1 && _isBackward(sel);
      }
      // aria-disabled, not disabled: a disabled button gets no mousedown, and the picker has to
      // cancel that one too, or a press on the button takes the focus and the caret out of the text.
      if (openReset) openReset.setAttribute('aria-disabled', String(_onlyCaret()));
    }
    document.addEventListener('selectionchange', () => {
      if (colorPickerOpen) _keepColorRange();
    });
    // The selection that Select All, Ctrl+Shift+End or Ctrl+Shift+Home (on a Mac, Cmd+A and
    // Cmd+Shift+Down or Up) made last, as its anchor and focus: Chrome ends these before an empty
    // last line, as it ends a triple-click on the line before it, so only the key tells them apart
    // (see _splitAtEdges). It counts while the selection is still exactly that one, also after
    // keys that left it in place (Bold, an undo that put it back); a press in the text starts
    // a selection of another kind.
    let toEndSelection = null;
    const _selectionPoints = (sel) => (sel && sel.rangeCount ? [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] : null);
    editorEl.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const letterA = /^[a-z]$/i.test(e.key || '') ? e.key.toLowerCase() === 'a' : e.keyCode === 65;
      const toEdge = e.shiftKey && (e.key === 'End' || e.key === 'Home' || (e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')));
      // The selection is the key's default action: taken once that has run.
      if (letterA || toEdge) setTimeout(() => { toEndSelection = _selectionPoints(window.getSelection()); }, 0);
    });
    editorEl.addEventListener('mousedown', () => {
      toEndSelection = null;
    });
    /** Whether the selection is still the one such a key made. */
    function _selectedToEnd() {
      const now = _selectionPoints(window.getSelection());
      return !!toEndSelection && !!now && now.every((v, i) => v === toEndSelection[i]);
    }
    function _sameRange(a, b) {
      try {
        return a.compareBoundaryPoints(a.START_TO_START, b) === 0
          && a.compareBoundaryPoints(a.END_TO_END, b) === 0;
      } catch (_) {
        return false; // not in the same tree
      }
    }
    /** Select the [start, end] pairs (several only in Firefox); a single one backwards if asked. */
    function _setSelection(pairs, backward) {
      const ok = pairs.filter(([s, e]) => editorEl.contains(s[0]) && editorEl.contains(e[0]));
      if (!ok.length) return;
      const sel = window.getSelection();
      if (ok.length === 1 && backward) {
        sel.setBaseAndExtent(ok[0][1][0], ok[0][1][1], ok[0][0][0], ok[0][0][1]);
        return;
      }
      sel.removeAllRanges();
      for (const [s, e] of ok) {
        const r = document.createRange();
        r.setStart(s[0], s[1]);
        r.setEnd(e[0], e[1]);
        sel.addRange(r);
      }
    }
    const _pairsOf = (ranges) => ranges.map((r) => [[r.startContainer, r.startOffset], [r.endContainer, r.endOffset]]);
    // Focus the text with the kept selection. It is rewritten only when it differs: rewriting it
    // drops what a caret carries for the next typing (Bold, the other colour).
    function _restoreColorRange() {
      if (document.activeElement !== editorEl) editorEl.focus({ preventScroll: true });
      if (!_inEditor(colorRanges)) return;
      const now = _selectionRanges(window.getSelection());
      if (now.length === colorRanges.length && now.every((r, i) => _sameRange(r, colorRanges[i]))) return;
      _setSelection(_pairsOf(colorRanges), colorBackward);
    }
    // A picker control that had the focus (the hex field after Enter, a swatch or button used
    // from the keyboard) gets it back once the colour is applied: left in the text, whose words
    // are still selected, the next key would replace them.
    function _pickerFocus() {
      const a = document.activeElement;
      return a && a.closest && a.closest('.color-picker-panel') ? a : null;
    }
    function _applyColor(cmd, hex) {
      // A colour at a bare caret is held for the next typing, which Chrome forgets as soon as the
      // focus leaves the text: the focus stays there then.
      const back = _onlyCaret() ? null : _pickerFocus();
      _restoreColorRange();
      document.execCommand(cmd, false, hex);
      _keepColorRange();
      if (back) back.focus({ preventScroll: true });
    }

    // Removing a colour (the reset button). The colour comes off the selected text and off every
    // element around it that gives it this colour; such an element keeps the colour for the rest
    // of what it holds (_keepColorBeside). The text is left with no colour of its own: the editor
    // shows it in the theme's text colour and a recipient in their own default, instead of a fixed
    // black or white. It is all done by script, without the browser's colour command, and every
    // change is recorded, so the reset can be undone and redone exactly, with the very same nodes:
    // the browser's own undo refers to those nodes, and carries on correctly once the reset is
    // taken back (popup.js does that on Ctrl+Z, see _stepColorReset there).
    const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|CENTER|COL|COLGROUP|DD|DETAILS|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;
    // Parts that only work as the direct child of their table, list or details: never put in a
    // span (one around a table row ends up outside the table once the mail is read).
    const STRUCTURAL = /^(CAPTION|COL|COLGROUP|DD|DT|LI|SUMMARY|TBODY|TD|TFOOT|TH|THEAD|TR)$/;
    // Elements whose whitespace between children is no text (and a span there does not belong).
    const STRUCTURE = /^(COLGROUP|DL|OL|TABLE|TBODY|TFOOT|THEAD|TR|UL)$/;
    // Content without text that is selected all the same: a line break (an empty line is one, and
    // typing there later takes the colour around it), a rule, an image.
    const LEAF = /^(BR|HR|IMG|WBR)$/;
    // Values that take the colour from around the element rather than give it one of its own
    // (a quoted newsletter link with color: inherit, a Google Docs span with a transparent
    // background): such an element shows the holder's colour like plain text does.
    const PASSES_COLOR = /^(inherit|currentcolor|unset|revert|revert-layer)$/i;
    const PAINTS_NOTHING = /^(transparent|initial|inherit|unset|revert|revert-layer)$|^rgba\(.*,\s*0\)$/i;
    function _hasColor(el, cmd) {
      if (cmd !== 'foreColor') {
        const b = el.style.backgroundColor;
        return !!b && !PAINTS_NOTHING.test(b);
      }
      const c = el.style.color;
      if (c) return !PASSES_COLOR.test(c);
      if (el.tagName !== 'FONT') return false;
      const f = (el.getAttribute('color') || '').trim();
      return f !== '' && f.toLowerCase() !== 'transparent'; // a font ignores these two
    }
    /**
     * Take the colour off `el`; a font or span that carried nothing else goes, its content stays.
     * The order of its attributes is noted first (`order`): one taken off and put back by an undo
     * would come back last, and the markup would no longer be what it was.
     */
    function _dropColor(el, cmd, order) {
      if (!order.has(el)) order.set(el, [...el.attributes].map((a) => a.name));
      if (cmd === 'foreColor') {
        if (el.tagName === 'FONT') el.removeAttribute('color');
        el.style.removeProperty('color');
      } else {
        el.style.removeProperty('background-color');
      }
      if (el.getAttribute('style') === '') el.removeAttribute('style');
      if ((el.tagName === 'FONT' || el.tagName === 'SPAN') && el.attributes.length === 0) {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
      }
    }
    /**
     * The elements that give the selected text this colour from around it. A text colour is
     * inherited through paragraphs, so any element on the way counts; a highlight is not painted
     * inside a paragraph its element contains, so the walk stops there. Their order does not
     * matter: one holder inside another has a colour of its own, which the outer one leaves alone.
     */
    function _colorHolders(picked, cmd) {
      const seen = new Set();
      const holders = [];
      for (const t of picked.leaves) {
        for (let a = t.parentElement; a && a !== editorEl && !seen.has(a); a = a.parentElement) {
          seen.add(a);
          if (cmd !== 'foreColor' && BLOCK.test(a.tagName)) break;
          if (_hasColor(a, cmd)) holders.push(a);
        }
      }
      return holders;
    }
    /** A new wrapper with `holder`'s colour, in the same form (a font colour, or a style). */
    function _wrapperLike(holder, cmd) {
      if (cmd === 'foreColor' && holder.tagName === 'FONT' && holder.hasAttribute('color') && !holder.style.color) {
        const f = document.createElement('font');
        f.setAttribute('color', holder.getAttribute('color'));
        return f;
      }
      const s = document.createElement('span');
      if (cmd === 'foreColor') s.style.color = holder.style.color;
      else s.style.backgroundColor = holder.style.backgroundColor;
      return s;
    }
    const NOTHING_PICKED = { leaves: new Set(), onPath: new Set() };
    // Everything inside `node` beside the selected text keeps the holder's colour, level by level
    // down to that text, in one wrapper for each run of neighbours. Nothing is cut or cloned, so a
    // paragraph or a link that runs across the selection stays one element.
    function _keepColorBeside(node, holder, picked, cmd) {
      let run = null; // the wrapper the child before went into, which takes the next one too
      for (const child of [...node.childNodes]) {
        if (!_needsWrapper(node, child, holder, picked, cmd)) {
          run = null;
          continue;
        }
        if (!run || run.nextSibling !== child) {
          run = _wrapperLike(holder, cmd);
          node.insertBefore(run, child);
        }
        run.appendChild(child);
      }
    }
    /** Whether `child` goes into a wrapper; what is not wrapped is taken care of here, if anything. */
    function _needsWrapper(node, child, holder, picked, cmd) {
      if (picked.leaves.has(child)) return false;
      if (child.nodeType === Node.TEXT_NODE) {
        return !!child.length && !(STRUCTURE.test(node.tagName) && !child.data.trim());
      }
      if (child.nodeType !== Node.ELEMENT_NODE) return false;
      // A colour of its own whatever is around it (a link: the link colour, unless its own style
      // takes the colour from around it).
      if (_hasColor(child, cmd) || (cmd === 'foreColor' && child.matches('a[href]') && !child.style.color)) return false;
      // A highlight was never painted inside a paragraph.
      if (cmd !== 'foreColor' && BLOCK.test(child.tagName)) return false;
      if (picked.onPath.has(child)) {
        _keepColorBeside(child, holder, picked, cmd);
        return false;
      }
      if (!STRUCTURAL.test(child.tagName)) return true;
      // A row, cell or list item takes the colour itself (a list item's bullet keeps it too): the
      // colour as the browser reads it, which for an old font colour can differ from what CSS
      // would make of the same code. Failing that, its content keeps it in wrappers.
      const c = holder.style.color || window.getComputedStyle(holder).color;
      if (c) child.style.color = c;
      if (child.getAttribute('style') === '') child.removeAttribute('style');
      if (!child.style.color) _keepColorBeside(child, holder, NOTHING_PICKED, cmd);
      return false;
    }
    /** The next node after `n` and everything inside it, in document order, within the editor. */
    function _after(n) {
      while (n && n !== editorEl && !n.nextSibling) n = n.parentNode;
      return n && n !== editorEl ? n.nextSibling : null;
    }
    // Visible content: text other than plain white space (a no-break space is a visible space, and
    // a highlight shows on it), or an image.
    const _isContent = (n) => (n.nodeType === Node.TEXT_NODE ? /[^ \t\n\r]/.test(n.data) : n.nodeName === 'IMG');
    /** Whether there is no content from `n` on, to the end of the text. */
    function _noContentFrom(n) {
      for (; n; n = n.firstChild || _after(n)) if (_isContent(n)) return false;
      return true;
    }
    /**
     * Where the selected content starts and where it stops, as nodes: the first node in `range`
     * and the first node after it. A text node the range cuts through is split there first. Nodes
     * rather than offsets, which the split would shift, also where an end lies between the children
     * of an element (Firefox ends a Shift+End selection so). `until` is where the colour is taken
     * off up to: past `stop` only for empty last lines (see there).
     */
    function _splitAtEdges(range) {
      const sc = range.startContainer, so = range.startOffset;
      const ec = range.endContainer, eo = range.endOffset;
      let stop;
      if (ec.nodeType !== Node.TEXT_NODE) {
        stop = ec.childNodes[eo] || _after(ec);
      } else if (eo === 0) {
        stop = ec;
      } else {
        stop = eo < ec.length ? ec.splitText(eo) : _after(ec);
      }
      let first;
      if (sc.nodeType !== Node.TEXT_NODE) first = sc.childNodes[so] || _after(sc);
      else if (so === 0) first = sc;
      else first = so < sc.length ? sc.splitText(so) : _after(sc);
      // Chrome ends Select All and Ctrl+Shift+End before an empty last line, which typed on later
      // would take the colour again: with the selection those keys made, and nothing but empty
      // lines after the range, these lose the colour too. Only the colour: they stay unselected.
      const toEnd = ec.nodeType !== Node.TEXT_NODE && !!stop && _noContentFrom(stop) && _selectedToEnd();
      return { first, stop, until: toEnd ? null : stop };
    }
    /**
     * The content to take the colour off: the text nodes (and line breaks, rules, images) from
     * `first` up to `until`, and every element above them; `selected` holds those before `stop`,
     * the ones the selection covers. One walk through them, so a long mail selected as a whole
     * takes no longer than reading it once.
     */
    function _picked({ first, stop, until }) {
      const leaves = new Set();
      const onPath = new Set();
      const selected = [];
      let within = true;
      for (let n = first; n && n !== until; n = n.firstChild || _after(n)) {
        if (n === stop) within = false;
        if (n.nodeType === Node.TEXT_NODE ? !n.length : !LEAF.test(n.nodeName)) continue;
        leaves.add(n);
        if (within) selected.push(n);
        for (let a = n.parentNode; a && a !== editorEl && !onPath.has(a); a = a.parentNode) onPath.add(a);
      }
      return { leaves, onPath, selected };
    }
    /** The boundary point before (`after` false) or after a selected text node or element. */
    function _edgeOf(n, after) {
      if (n.nodeType === Node.TEXT_NODE) return [n, after ? n.length : 0];
      const i = Array.prototype.indexOf.call(n.parentNode.childNodes, n);
      return [n.parentNode, after ? i + 1 : i];
    }
    // The reset's changes, recorded as they happen, so they can be taken back and made again with
    // the same nodes. Each change notes what it replaced; what it left behind is the next change's
    // old value for the same attribute or text, or the value at the end.
    function _recordChanges(fn) {
      const mo = new MutationObserver(() => {});
      mo.observe(editorEl, {
        subtree: true, childList: true, attributes: true, attributeOldValue: true,
        characterData: true, characterDataOldValue: true,
      });
      const order = new Map();
      let records = [];
      try {
        fn(order);
      } finally {
        records = mo.takeRecords();
        mo.disconnect();
      }
      const steps = records.map((r) => ({
        type: r.type, target: r.target, name: r.attributeName, oldValue: r.oldValue,
        added: [...r.addedNodes], removed: [...r.removedNodes], next: r.nextSibling, newValue: null,
      }));
      const later = new Map();
      for (let i = steps.length - 1; i >= 0; i--) {
        const m = steps[i];
        if (m.type === 'childList') continue;
        const key = m.type === 'attributes' ? m.name : '';
        let values = later.get(m.target);
        if (!values) later.set(m.target, (values = new Map()));
        if (values.has(key)) m.newValue = values.get(key);
        else m.newValue = m.type === 'attributes' ? m.target.getAttribute(m.name) : m.target.data;
        values.set(key, m.oldValue);
      }
      return { steps, order };
    }
    function _setValue(m, value) {
      if (m.type === 'characterData') m.target.data = value;
      else if (value === null) m.target.removeAttribute(m.name);
      else m.target.setAttribute(m.name, value);
    }
    function _revertChanges(rec) {
      for (let i = rec.steps.length - 1; i >= 0; i--) {
        const m = rec.steps[i];
        if (m.type !== 'childList') { _setValue(m, m.oldValue); continue; }
        for (const n of m.added) if (n.parentNode === m.target) n.remove();
        for (const n of m.removed) m.target.insertBefore(n, m.next);
      }
      // Attributes put back in their old order (setAttribute adds a removed one at the end).
      for (const [el, names] of rec.order) {
        const now = [...el.attributes].map((a) => a.name);
        if (now.join(' ') === names.join(' ') || now.length !== names.length || !names.every((n) => el.hasAttribute(n))) continue;
        const values = names.map((n) => el.getAttribute(n));
        for (const n of now) el.removeAttribute(n);
        names.forEach((n, i) => el.setAttribute(n, values[i]));
      }
    }
    function _replayChanges(rec) {
      for (const m of rec.steps) {
        if (m.type !== 'childList') { _setValue(m, m.newValue); continue; }
        for (const n of m.removed) if (n.parentNode === m.target) n.remove();
        for (const n of m.added) m.target.insertBefore(n, m.next);
      }
    }
    function _removeColor(cmd) {
      // Only selected text: the button is disabled at a bare caret (_keepColorRange).
      if (_onlyCaret() || !_inEditor(colorRanges)) return;
      const back = _pickerFocus();
      const backward = colorBackward;
      _restoreColorRange();
      // Last range first: splitting a text at one range's edge shifts nothing in a range before it.
      const ranges = _selectionRanges(window.getSelection())
        .filter((r) => !r.collapsed && editorEl.contains(r.commonAncestorContainer))
        .sort((a, b) => b.compareBoundaryPoints(b.START_TO_START, a));
      if (!ranges.length) return;
      const from = _pairsOf(ranges).reverse();
      // The undo history records the state before (popup.js).
      editorEl.dispatchEvent(new CustomEvent('mcpm-scripted-edit'));
      const perRange = [];
      let changed = false;
      const rec = _recordChanges((order) => {
        const picked = { leaves: new Set(), onPath: new Set() };
        for (const r of ranges) {
          const p = _picked(_splitAtEdges(r));
          perRange.unshift(p.selected);
          for (const n of p.leaves) picked.leaves.add(n);
          for (const n of p.onPath) picked.onPath.add(n);
        }
        for (const holder of _colorHolders(picked, cmd)) {
          _keepColorBeside(holder, holder, picked, cmd);
          _dropColor(holder, cmd, order);
          changed = true;
        }
      });
      if (!changed) {
        // Nothing selected had this colour: the text split at the edges is joined again.
        _revertChanges(rec);
        _setSelection(from, backward);
        _keepColorRange();
        if (back) back.focus({ preventScroll: true });
        return;
      }
      const to = perRange.filter((l) => l.length).map((l) => [_edgeOf(l[0], false), _edgeOf(l[l.length - 1], true)]);
      _setSelection(to, backward);
      _keepColorRange();
      // Selecting text in the editor moves the focus there: a picker control that had it gets it
      // back, also when the reset is undone or redone from it.
      const step = (fn) => () => {
        const keep = _pickerFocus();
        fn();
        _keepColorRange();
        if (keep) keep.focus({ preventScroll: true });
      };
      // The draft save sees the result, and popup.js gets the exact undo and redo.
      editorEl.dispatchEvent(new Event('input', { bubbles: true }));
      editorEl.dispatchEvent(new CustomEvent('mcpm-scripted-edit', {
        detail: {
          undo: step(() => { _revertChanges(rec); _setSelection(from, backward); }),
          redo: step(() => { _replayChanges(rec); _setSelection(to, backward); }),
        },
      }));
      if (back) back.focus({ preventScroll: true });
    }

    // Inline colour pickers (foreColor, hiliteColor). The shared
    // activePopups / closeAllPopups / positionPopup (module scope) are used so
    // pickers across the compose + reply toolbars share one registry.
    for (const btn of toolbarEl.querySelectorAll('.editor-color-btn[data-cmd]')) {
      let pickerPanel = null;
      let reposition = null;
      function closePicker() {
        // The focus was in this picker (the hex field, a swatch used from the keyboard): give it
        // and the selection back to the text before the panel is hidden, so the next picker finds
        // them there (Chrome moves the document's selection into the field).
        const hadFocus = !!pickerPanel && pickerPanel.contains(document.activeElement);
        if (pickerPanel) pickerPanel.classList.remove('open');
        colorPickerOpen = false;
        openReset = null;
        if (hadFocus) _restoreColorRange();
        if (reposition) {
          window.removeEventListener('resize', reposition);
          window.removeEventListener('scroll', reposition, true);
          reposition = null;
        }
        const i = activePopups.indexOf(entry);
        if (i !== -1) activePopups.splice(i, 1);
      }
      const entry = { close: closePicker };
      // Opening the picker must not take the focus or the selection out of the editor either.
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wasOpen = pickerPanel && pickerPanel.classList.contains('open');
        closeAllPopups();
        if (wasOpen) return;
        const colorBar = btn.querySelector('.editor-color-bar');
        const cmd = btn.dataset.cmd;
        const initialColor = btn.dataset.color || '#000000';
        if (!pickerPanel) {
          pickerPanel = createColorPicker(initialColor, (hex) => {
            btn.dataset.color = hex;
            colorBar.style.setProperty('--bar-color', hex);
            _applyColor(cmd, hex);
          }, {
            // Reset takes the colour off instead of painting it black or white: no highlight, or
            // the text in its default colour (the theme's in the editor, the recipient's once sent).
            onReset: () => _removeColor(cmd),
            resetLabelKey: cmd === 'hiliteColor' ? 'removeHighlight' : 'resetToDefault',
            liveHex: false,
          });
          // Whose picker it is: popup.js takes Ctrl+Z there as the editor's (a reset from the
          // keyboard leaves the focus on its button), and in no other colour picker.
          if (editorEl.id) pickerPanel.dataset.editor = editorEl.id;
          document.body.appendChild(pickerPanel);
        }
        colorRanges = [];
        openReset = pickerPanel.querySelector('.cp-reset');
        _keepColorRange();
        colorPickerOpen = true;
        pickerPanel.classList.add('open');
        positionPopup(pickerPanel, btn);
        reposition = () => positionPopup(pickerPanel, btn);
        window.addEventListener('resize', reposition);
        window.addEventListener('scroll', reposition, true);
        activePopups.push(entry);
      });
      // An outside click closes it. popup.js's own click handler may have hidden the panel first
      // (it runs earlier), so what counts is whether this picker is still registered: closePicker
      // then still unregisters it, and the next Escape is not taken by a picker no longer shown.
      document.addEventListener('click', (e) => {
        if (pickerPanel && activePopups.includes(entry)
            && !btn.contains(e.target) && !pickerPanel.contains(e.target)) {
          closePicker();
        }
      });
    }

    // Emoji picker
    const emojiBtn = toolbarEl.querySelector('#btn-editor-emoji') || toolbarEl.querySelector('.editor-btn-emoji');
    if (emojiBtn) {
      const emojis = [
        '😀','😃','😄','😁','😅','😂','🤣','😊','😇','🙂','😉','😍','🥰','😘',
        '😋','😛','😜','🤪','😎','🤩','🥳','😏','😒','😞','😔','😟','😕','😣',
        '😢','😭','😤','😠','😡','🤬','😈','👿','💀','☠️','💩','🤡','👹','👺',
        '👻','👽','🤖','😺','😸','😹','😻','😼','😽','🙀','😿','😾','🙈','🙉',
        '🙊','💋','💌','💘','💝','💖','💗','💓','💞','💕','❣️','💔','❤️','🧡',
        '💛','💚','💙','💜','🤎','🖤','🤍','💯','💢','💥','💫','💦','💨','🕳️',
        '💣','💬','👋','🤚','🖐️','✋','🖖','👌','🤏','✌️','🤞','🤟','🤘','🤙',
        '👈','👉','👆','👇','☝️','👍','👎','✊','👊','🤛','🤜','👏','🙌','👐',
      ];
      let pickerEl = null;
      let reposition = null;
      function closeEmoji() {
        if (pickerEl) { pickerEl.remove(); pickerEl = null; }
        if (reposition) {
          window.removeEventListener('resize', reposition);
          window.removeEventListener('scroll', reposition, true);
          reposition = null;
        }
        const i = activePopups.indexOf(entry);
        if (i !== -1) activePopups.splice(i, 1);
      }
      const entry = { close: closeEmoji };
      emojiBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wasOpen = !!pickerEl;
        closeAllPopups();
        if (wasOpen) return;
        pickerEl = document.createElement('div');
        pickerEl.className = 'emoji-picker';
        for (const em of emojis) {
          const b = document.createElement('button');
          b.textContent = em;
          b.type = 'button';
          b.addEventListener('click', (ev) => {
            ev.preventDefault();
            editorEl.focus();
            document.execCommand('insertText', false, em);
            closeEmoji();
          });
          pickerEl.appendChild(b);
        }
        document.body.appendChild(pickerEl);
        positionPopup(pickerEl, emojiBtn);
        reposition = () => positionPopup(pickerEl, emojiBtn);
        window.addEventListener('resize', reposition);
        window.addEventListener('scroll', reposition, true);
        activePopups.push(entry);
      });
      // Close picker on outside click
      document.addEventListener('click', (e) => {
        if (pickerEl && !emojiBtn.contains(e.target) && !pickerEl.contains(e.target)) {
          closeEmoji();
        }
      });
    }
  }

  /**
   * Render a compose/reply attachment list.
   *
   * @param {string} containerId - DOM element ID for the attachment container.
   * @param {Array} attArray - Array of { file: File, _base64Data? } objects.
   */
  function renderComposeAttachments(containerId, attArray) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.textContent = '';
    if (attArray.length === 0) {
      container.classList.add('hidden');
      return;
    }
    container.classList.remove('hidden');
    for (let i = 0; i < attArray.length; i++) {
      const att = attArray[i];
      const item = document.createElement('div');
      item.className = 'compose-attachment-item';

      const icon = document.createElement('span');
      icon.className = 'attachment-icon';
      icon.textContent = PopupAttachments.getFileIcon(att.file.type || att.file.name);

      const name = document.createElement('span');
      name.className = 'compose-attachment-name';
      name.textContent = att.file.name + ' (' + PopupAttachments.formatSize(att.file.size) + ')';

      const removeBtn = document.createElement('button');
      removeBtn.className = 'compose-attachment-remove';
      removeBtn.textContent = '\u00D7';
      removeBtn.title = ProtonI18n.t('remove');
      const idx = i;
      removeBtn.addEventListener('click', () => {
        attArray.splice(idx, 1);
        renderComposeAttachments(containerId, attArray);
      });

      item.appendChild(icon);
      item.appendChild(name);
      item.appendChild(removeBtn);
      container.appendChild(item);
    }
  }

  return {
    init,
    renderComposeAttachments,
    closeAllPopups,
    positionPopup,
    registerPopup: (entry) => { activePopups.push(entry); },
    unregisterPopup: (entry) => { const i = activePopups.indexOf(entry); if (i !== -1) activePopups.splice(i, 1); },
  };
})();
