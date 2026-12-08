/**
 * Enter on a focused button in the popup.
 *
 * The popup's global Enter shortcut opens the message selected with j/k. It
 * called preventDefault for every Enter outside a text field, so Enter did
 * nothing on a focused button (Space worked), and with a j/k selection it
 * opened that message instead; on a reply's Send with typed text it then
 * asked "Discard draft?". Now a focused button or link takes Enter itself,
 * and only a selection on the page is opened. Also: j and k let go of a
 * button a click left focused, so the Enter after them still opens the
 * selection; the selection stays on its message when the list is rebuilt,
 * where its old row would open another message; and the reply's Send runs
 * once while a send is under way (Enter and key repeat reach it now, and
 * pointer-events: none never stopped a key). And r in an open message presses
 * Reply, which opens the reply editor: the editor stays closed behind its mode
 * buttons until one is chosen, r only focused it, and a closed editor takes no
 * focus, so r did nothing. Through the button, r waits as the button does
 * while it is greyed out (the message not loaded yet).
 *
 * The real keydown handler and functions are lifted out of popup.js and run
 * in jsdom; whatever else they call is a recording stand-in (the technique of
 * color-picker.test.js). jsdom clicks no button on Enter: what matters here is
 * that the handler leaves the key alone.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const POPUP = readFileSync(join(__dirname, '..', 'popup', 'popup.js'), 'utf-8');
const NL = String.fromCharCode(10);
const HANDLER = (() => {
  const start = POPUP.indexOf("  document.addEventListener('keydown', async (e) => {" + NL + '    // Don');
  const end = POPUP.indexOf(NL + '  });' + NL, start);
  if (start === -1 || end === -1) throw new Error('keydown handler not found');
  return POPUP.slice(start, end + 6);
})();
/** The Reply button's own click listener, as popup.js registers it. */
const REPLY_LISTENER = (() => {
  const start = POPUP.indexOf("  btnReplyMode.addEventListener('click', () => {");
  const end = POPUP.indexOf(NL + '  });' + NL, start);
  if (start === -1 || end === -1) throw new Error('Reply button listener not found');
  return POPUP.slice(start, end + 6);
})();

/** `function name(...) { ... }` out of popup.js. */
function lift(name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(POPUP);
  if (!m) throw new Error('function not found: ' + name);
  let depth = 0;
  for (let i = POPUP.indexOf('{', POPUP.indexOf(') {', m.index)); i < POPUP.length; i++) {
    if (POPUP[i] === '{') depth++;
    else if (POPUP[i] === '}') { depth--; if (depth === 0) return POPUP.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

/** A page with the handler wired up. `selected`: what getFocusedMessage answers;
 *  `extra(w, calls)`: more real values for the handler's scope; `listeners`:
 *  more of popup.js's own listener code to run in it. */
function page({ selected = null, extra = null, listeners = '' } = {}) {
  const dom = new JSDOM('<!doctype html><body><button id="refresh">Refresh</button><a id="link" href="https://example.org/">Help</a>'
    + '<div id="plain">text</div><textarea id="reply-text"></textarea><div id="reply-body" contenteditable="true"></div></body>');
  const w = dom.window;
  const calls = [];
  const stub = (name) => new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : stub(name + '.' + String(k))),
    apply: () => { calls.push(name); return stub(name + '()'); },
  });
  const real = {
    previewPanel: w.document.createElement('div'),
    getFlatMessageItems: () => [],
    getFocusedMessage: () => selected,
    openPreview: (m) => calls.push('openPreview:' + (m && m.ID)),
    _blurFocusedControl: new w.Function('document', lift('_blurFocusedControl') + '; return _blurFocusedControl;')(w.document),
    setFocusedIndex: (i) => calls.push('setFocusedIndex:' + i),
    _focusedIndex: 0,
    ...(extra ? extra(w, calls) : {}),
  };
  const scope = new Proxy({}, {
    has: () => true,
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in real ? real[k] : k in w ? w[k] : stub(String(k))),
  });
  new w.Function('scope', 'with (scope) {' + HANDLER + NL + listeners + '}')(scope);
  const press = (el, key) => {
    calls.length = 0;
    const ev = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented, calls: calls.slice() };
  };
  return { w, press, $: (id) => w.document.getElementById(id) };
}

describe('Enter in the popup', () => {
  it('on a focused button is the button\'s: not taken, and no message opened, even with one selected', () => {
    const p = page({ selected: { ID: 'm1' } });
    p.$('refresh').focus();
    expect(p.press(p.$('refresh'), 'Enter')).toEqual({ prevented: false, calls: [] });
  });

  it('on a focused link likewise', () => {
    const p = page({ selected: { ID: 'm1' } });
    expect(p.press(p.$('link'), 'Enter')).toEqual({ prevented: false, calls: [] });
  });

  it('on the page opens the selected message', () => {
    const p = page({ selected: { ID: 'm1' } });
    expect(p.press(p.w.document.body, 'Enter')).toEqual({ prevented: true, calls: ['openPreview:m1'] });
  });

  it('on the page with nothing selected is left alone', () => {
    const p = page();
    expect(p.press(p.$('plain'), 'Enter')).toEqual({ prevented: false, calls: [] });
  });

  it('j and k let go of a button a click left focused, so the next Enter opens the selection', () => {
    for (const key of ['j', 'k']) {
      const p = page({ selected: { ID: 'm1' } });
      p.$('refresh').focus();
      expect(p.w.document.activeElement.id).toBe('refresh');
      p.press(p.$('refresh'), key);
      expect(p.w.document.activeElement).toBe(p.w.document.body);
      expect(p.press(p.w.document.activeElement, 'Enter').calls).toEqual(['openPreview:m1']);
    }
  });
});

describe('r in an open message', () => {
  /** A message open, with the Reply button and its own click listener. `open`: the reply
   *  editor is open; `pro`: requirePremium's answer; `loading`: Reply still greyed out (the
   *  message, or the account's addresses, still loading, or the load failed); `composing`:
   *  a new message covers the preview. */
  function opened({ open = false, pro = true, format = 'plaintext', loading = false, composing = false } = {}) {
    return page({
      listeners: REPLY_LISTENER,
      extra: (w, calls) => {
        const previewPanel = w.document.createElement('div');
        previewPanel.className = 'visible';
        const btnReplyMode = w.document.body.appendChild(w.document.createElement('button'));
        btnReplyMode.disabled = loading;
        const composePanel = w.document.createElement('div');
        composePanel.className = composing ? '' : 'hidden';
        return {
          previewPanel, btnReplyMode, composePanel,
          _replyEditorOpen: open,
          _settings: { replyFormat: format },
          replyText: w.document.getElementById('reply-text'),
          replyBody: w.document.getElementById('reply-body'),
          requirePremium: (k) => { calls.push('requirePremium:' + k); return pro; },
          _handleReplyModeClick: (m) => calls.push('_handleReplyModeClick:' + m),
        };
      },
    });
  }

  it('presses Reply, which opens the closed editor in reply mode', () => {
    const p = opened();
    expect(p.press(p.w.document.body, 'r')).toEqual({ prevented: true, calls: ['requirePremium:reply', '_handleReplyModeClick:reply'] });
  });

  it('on the free plan Reply asks for Pro and opens nothing', () => {
    const p = opened({ pro: false });
    expect(p.press(p.w.document.body, 'r')).toEqual({ prevented: true, calls: ['requirePremium:reply'] });
  });

  it('while Reply is greyed out (the message still loading, or it failed to load) opens nothing', () => {
    const p = opened({ loading: true });
    expect(p.press(p.w.document.body, 'r')).toEqual({ prevented: true, calls: [] });
  });

  it('with the editor open puts the cursor in it and leaves it open', () => {
    for (const [format, id] of [['plaintext', 'reply-text'], ['html', 'reply-body']]) {
      const p = opened({ open: true, format });
      expect(p.press(p.w.document.body, 'r')).toEqual({ prevented: true, calls: [] });
      expect(p.w.document.activeElement.id).toBe(id);
    }
  });

  it('while a new message covers the preview does nothing, open editor or not', () => {
    for (const open of [false, true]) {
      const p = opened({ open, composing: true });
      p.$('refresh').focus();
      expect(p.press(p.$('refresh'), 'r')).toEqual({ prevented: false, calls: [] });
      expect(p.w.document.activeElement.id).toBe('refresh');
    }
  });

  it('with no message open is left alone', () => {
    const p = page();
    expect(p.press(p.w.document.body, 'r')).toEqual({ prevented: false, calls: [] });
  });
});

describe('the j/k selection when the list is rebuilt', () => {
  function list(ids) {
    const dom = new JSDOM('<!doctype html><body><div id="list"></div></body>');
    const w = dom.window;
    const messageList = w.document.getElementById('list');
    const env = { messageList, _savedState: { messages: [] } };
    const fill = (order) => {
      messageList.textContent = '';
      env._savedState.messages = order.map((ID) => ({ ID }));
      for (const id of order) {
        const el = w.document.createElement('div');
        el.className = 'message-item';
        el.dataset.messageId = id;
        el.scrollIntoView = () => {};
        messageList.appendChild(el);
      }
    };
    fill(ids);
    // getFocusedMessage reads the popup's _savedState, which fill() replaces: read through env.
    const api = new w.Function('env', 'const { messageList } = env; let _focusedIndex = -1, _focusedId = null;\n'
      + [lift('getFlatMessageItems'), lift('setFocusedIndex'), lift('_restoreFocusedMessage'),
        lift('getFocusedMessage').replace(/_savedState/g, 'env._savedState')].join('\n')
      + '\nreturn { setFocusedIndex, _restoreFocusedMessage, getFocusedMessage, index: () => _focusedIndex };')(env);
    const focused = () => [...messageList.querySelectorAll('.focused')].map((el) => el.dataset.messageId);
    return { api, fill, focused };
  }

  it('stays on its message when a new one arrives above it', () => {
    const l = list(['a', 'b', 'c']);
    l.api.setFocusedIndex(1);
    l.fill(['new', 'a', 'b', 'c']);
    l.api._restoreFocusedMessage();
    expect(l.focused()).toEqual(['b']);
    expect(l.api.getFocusedMessage()).toEqual({ ID: 'b' });
  });

  it('ends when its message is gone, so Enter opens nothing in its place', () => {
    const l = list(['a', 'b', 'c']);
    l.api.setFocusedIndex(1);
    l.fill(['a', 'c']);
    l.api._restoreFocusedMessage();
    expect(l.focused()).toEqual([]);
    expect(l.api.getFocusedMessage()).toBe(null);
    expect(l.api.index()).toBe(-1);
  });

  it('is restored at both exits of renderMessages', () => {
    const body = lift('renderMessages');
    expect(body.match(/_restoreFocusedMessage\(\);/g)).toHaveLength(2);
  });
});

describe('the reply\'s Send while a send is under way', () => {
  it('does nothing more: no second send, no other step', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');
    const w = dom.window;
    const previewReply = w.document.createElement('div');
    previewReply.className = 'reply-sending';
    const calls = [];
    const stub = (name) => new Proxy(function () {}, {
      get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : stub(name + '.' + String(k))),
      apply: () => { calls.push(name); return stub(name + '()'); },
    });
    const scope = new Proxy({}, {
      has: () => true,
      get: (t, k) => (k === Symbol.unscopables ? undefined : k === 'previewReply' ? previewReply : stub(String(k))),
    });
    const handleSendReply = new w.Function('scope', 'with (scope) { return ' + lift('handleSendReply') + '; }')(scope);
    await handleSendReply(false);
    expect(calls).toEqual([]);
  });
});
