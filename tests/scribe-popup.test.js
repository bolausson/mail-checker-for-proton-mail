/**
 * @vitest-environment jsdom
 *
 * Closing the AI writing assistant's result panel cancels its request
 * (popup/ai-assistant.js).
 *
 * While the panel waits for AI_RUN_ACTION it holds a port named
 * "mcpm-ai-run:<token>", the token the message carries, and the background
 * aborts the run when that port disconnects (tests/ai-cancel.test.js). So
 * every way the panel can go away has to close the port: X, Escape, a click
 * outside it, closeAllPopups (which closing the reply or compose editor and
 * switching message call), the trigger, and starting another action. The
 * browser closes it with the popup or popout window itself.
 *
 * The real popup/editor-toolbar.js runs alongside, since Escape and
 * closeAllPopups reach the panel through its registry. sendMessage answers
 * AI_RUN_ACTION only when a test says so, and connect hands out fake ports.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const PORT = 'mcpm-ai-run:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let PopupEditorToolbar;
let PopupScribe;

beforeAll(() => {
  ({ PopupEditorToolbar, PopupScribe } = new Function(
    read('popup/editor-toolbar.js') + '\n' + read('popup/ai-assistant.js') +
    '\nreturn { PopupEditorToolbar, PopupScribe };')());
});

let calls;  // what the module did, in order: 'connect' and message types
let sent;   // every message sent, whole
let runs;   // AI_RUN_ACTION messages, each with resolve/reject
let ports;
let toasts;

/** A runtime.Port as the popup gets it from connect(). */
function fakeConnect(info) {
  calls.push('connect');
  const port = {
    name: info.name,
    disconnects: 0,
    posts: 0,   // postMessage attempts, failed ones included
    pings: 0,
    gone: false,
    disconnectListeners: [],
    onDisconnect: { addListener: (fn) => port.disconnectListeners.push(fn) },
    postMessage(msg) {
      port.posts++;
      // Both browsers throw on a port that is closed at either end.
      if (port.disconnects || port.gone) throw new Error('Attempt to postMessage on disconnected port');
      if (msg && msg.type === 'PING') port.pings++;
    },
    disconnect() { port.disconnects++; },
    /** The background end going away: the browser fires onDisconnect here. */
    drop() { port.gone = true; for (const fn of port.disconnectListeners) fn(port); },
  };
  ports.push(port);
  return port;
}

function deps(overrides) {
  return {
    sendMessage: (msg) => {
      calls.push(msg.type);
      sent.push(msg);
      if (msg.type === 'AI_CAPABILITY') return Promise.resolve({ available: true, mode: 'server', reason: 'ok' });
      if (msg.type !== 'AI_RUN_ACTION') return Promise.resolve();
      return new Promise((resolve, reject) => runs.push({ msg, resolve, reject }));
    },
    connect: fakeConnect,
    showToast: (msg) => toasts.push(msg),
    t: (key) => key,
    isPremium: () => true,
    setHTML: () => {},
    ...overrides,
  };
}

const editor = () => document.getElementById('editor');
const trigger = () => document.getElementById('trigger');
const panel = () => document.querySelector('.scribe-panel');
const flush = () => new Promise((r) => setTimeout(r, 0));

function ctx() {
  return {
    accountId: 'acct-1', recipient: 'Recipient', sender: 'Sender', locale: 'en', isHtml: true,
    getText: () => editor().textContent,
    replace: (text) => { editor().textContent = text; },
    insert: (text) => { editor().textContent += text; },
    snapshot: () => editor().textContent,
    restore: (text) => { editor().textContent = text; },
  };
}

/** Open the menu and pick a row (1 = Proofread), up to the request in flight. */
async function start(row = 1, wait = flush) {
  await PopupScribe.update(trigger(), ctx());
  trigger().click();
  document.querySelectorAll('.scribe-menu-item')[row].click();
  await wait(); // arms the panel's outside-click handler
}

beforeEach(() => {
  document.body.innerHTML = '<div id="editor" contenteditable="true">A draft.</div>' +
    '<button id="trigger" type="button"></button><button id="elsewhere" type="button"></button>';
  calls = [];
  sent = [];
  runs = [];
  ports = [];
  toasts = [];
  PopupScribe.init(deps());
});

afterEach(() => {
  PopupScribe.close();
  PopupEditorToolbar.closeAllPopups();
  vi.useRealTimers();
  delete globalThis.browser;
});

describe('the request and its port', () => {
  it('opens the port before sending, named after the token the message carries', async () => {
    await start();
    expect(ports).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(runs[0].msg).toMatchObject({ type: 'AI_RUN_ACTION', action: 'proofread', text: 'A draft.' });
    expect(runs[0].msg.token).toMatch(UUID);
    expect(ports[0].name).toBe(PORT + runs[0].msg.token);
    expect(calls.slice(calls.indexOf('connect'))).toEqual(['connect', 'AI_RUN_ACTION']);
    expect(ports[0].disconnects).toBe(0);
  });

  it('Write for me gets a token and a port too', async () => {
    await start(0);
    document.querySelector('.scribe-topic').value = 'Ask about the meeting';
    document.querySelector('.scribe-generate').click();
    await flush();
    expect(runs).toHaveLength(1);
    expect(runs[0].msg).toMatchObject({ action: 'writeFullEmail', prompt: 'Ask about the meeting' });
    expect(ports).toHaveLength(1);
    expect(ports[0].name).toBe(PORT + runs[0].msg.token);
  });

  it('gives every request its own token', async () => {
    await start();
    runs[0].resolve({ ok: true, result: 'One.' });
    await flush();
    PopupScribe.close();
    await start();
    expect(runs[1].msg.token).toMatch(UUID);
    expect(runs[1].msg.token).not.toBe(runs[0].msg.token);
    expect(ports[1].name).toBe(PORT + runs[1].msg.token);
  });
});

describe('the token stays out of the logs', () => {
  // With debug logging on, popup.js forwards console warnings and errors to
  // the exported diagnostic log, so the token may reach neither the console
  // nor any message but the AI_RUN_ACTION that carries it.
  it.each([
    ['an answer', {}, () => runs[0].resolve({ ok: true, result: 'Done.' })],
    ['a close while waiting', {}, () => {
      PopupScribe.close();
      runs[0].resolve({ ok: false, error: 'ABORTED' });
    }],
    ['a send that fails', {}, () => runs[0].reject(new Error('Receiving end does not exist.'))],
    ['a connect that throws', { connect: () => { throw new Error('Extension context invalidated.'); } },
      () => runs[0].resolve({ ok: true, result: 'Done.' })],
  ])('%s', async (_, overrides, finish) => {
    const lines = [];
    const capture = (...args) => lines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' '));
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((m) => vi.spyOn(console, m).mockImplementation(capture));
    try {
      PopupScribe.init(deps(overrides));
      await start();
      finish();
      await flush();
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const { token } = sent.find((m) => m.type === 'AI_RUN_ACTION');
    expect(token).toMatch(UUID);
    expect(lines.join('\n')).not.toContain(token);
    expect(inspect(sent.filter((m) => m.type !== 'AI_RUN_ACTION'), { depth: null })).not.toContain(token);
  });
});

describe('every way the panel goes away closes the port, once', () => {
  it.each([
    ['the X button', () => document.querySelector('.scribe-panel .scribe-x').click()],
    ['Escape', () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))],
    ['a click outside the panel', () => document.getElementById('elsewhere').click()],
    ['closeAllPopups (closing the editor, switching message)', () => PopupEditorToolbar.closeAllPopups()],
    ['the trigger, toggling the panel shut', () => trigger().click()],
    ['PopupScribe.close()', () => PopupScribe.close()],
  ])('%s', async (_, closeIt) => {
    await start();
    closeIt();
    expect(panel()).toBeNull();
    expect(ports[0].disconnects).toBe(1);

    // What the background then answers changes nothing.
    runs[0].resolve({ ok: false, error: 'ABORTED' });
    await flush();
    expect(ports[0].disconnects).toBe(1);
    expect(panel()).toBeNull();
    expect(document.querySelector('.scribe-error')).toBeNull();
    expect(toasts).toEqual([]);
  });

  it('starting another action closes the first port and opens a new one', async () => {
    await start(1);
    trigger().click(); // shuts the running panel
    trigger().click(); // the menu again
    document.querySelectorAll('.scribe-menu-item')[2].click(); // Expand
    await flush();
    expect(ports).toHaveLength(2);
    expect(ports[0].disconnects).toBe(1);
    expect(ports[1].disconnects).toBe(0);
    expect(runs[1].msg.token).not.toBe(runs[0].msg.token);
    expect(ports[1].name).toBe(PORT + runs[1].msg.token);

    // The background answers the cancelled first run with ABORTED. Arriving
    // now, it must not close the second panel, nor cancel its request.
    runs[0].resolve({ ok: false, error: 'ABORTED' });
    await flush();
    expect(panel()).not.toBeNull();
    expect(ports[1].disconnects).toBe(0);

    runs[1].resolve({ ok: true, result: 'Second answer.' });
    await flush();
    expect(document.querySelector('.scribe-result-text').textContent).toBe('Second answer.');
    expect(ports[1].disconnects).toBe(1);
  });
});

describe('when the answer comes', () => {
  it('renders it and closes the port, so none lingers', async () => {
    await start();
    runs[0].resolve({ ok: true, result: 'A better draft.' });
    await flush();
    expect(document.querySelector('.scribe-result-text').textContent).toBe('A better draft.');
    expect(ports[0].disconnects).toBe(1);

    document.querySelector('.scribe-insert').click();
    expect(editor().textContent).toBe('A draft.A better draft.');
    expect(ports[0].disconnects).toBe(1);
  });

  it.each(['GENERATION_FAIL', 'TIMEOUT', 'ANSWER_TOO_LONG', 'RATE_LIMITED'])(
    'after %s it offers Retry, which runs the same action again', async (error) => {
      await start();
      runs[0].resolve({ ok: false, error });
      await flush();
      const retry = document.querySelector('.scribe-retry');
      expect(retry.textContent).toBe('retry');
      retry.click();
      await flush();
      expect(runs).toHaveLength(2);
      expect(runs[1].msg).toMatchObject({ type: 'AI_RUN_ACTION', action: runs[0].msg.action, text: 'A draft.', prompt: runs[0].msg.prompt });
    });

  // A refusal or a setting: another try cannot change it. Each case first
  // gets to Retry through a failure that offers it, so the case shows the
  // button going away rather than a panel that never had one.
  it.each(['HARMFUL', 'TOO_LONG', 'NO_ENTITLEMENT', 'PREMIUM_REQUIRED'])(
    'after %s the retried run offers no Retry', async (error) => {
      await start();
      runs[0].resolve({ ok: false, error: 'GENERATION_FAIL' });
      await flush();
      document.querySelector('.scribe-retry').click();
      await flush();
      runs[1].resolve({ ok: false, error });
      await flush();
      expect(document.querySelector('.scribe-error')).not.toBe(null);
      expect(document.querySelector('.scribe-retry')).toBe(null);
    });

  // positionPopup places the panel by its height: called before the footer
  // shows, the footer could end below the popup's edge, out of reach.
  it.each([
    ['an error with Retry', { ok: false, error: 'GENERATION_FAIL' }],
    ['an error without Retry', { ok: false, error: 'HARMFUL' }],
    ['an answer', { ok: true, result: 'A better draft.' }],
  ])('places the panel again once %s has grown it, footer shown', async (_, answer) => {
    await start();
    const seen = [];
    const spy = vi.spyOn(PopupEditorToolbar, 'positionPopup').mockImplementation((el) => {
      const foot = el.querySelector('.scribe-foot-actions');
      seen.push({ panel: el.classList.contains('scribe-panel'), footShown: !!foot && !foot.classList.contains('hidden') });
    });
    try {
      runs[0].resolve(answer);
      await flush();
    } finally {
      spy.mockRestore();
    }
    const last = seen[seen.length - 1];
    expect(last && last.panel).toBe(true);
    if (answer.ok || answer.error === 'GENERATION_FAIL') expect(last.footShown).toBe(true);
  });

  it('Retry keeps the topic of a written mail', async () => {
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    document.querySelectorAll('.scribe-menu-item')[0].click(); // Write
    await flush();
    const input = document.querySelector('.scribe-panel textarea, .scribe-panel input');
    input.value = 'Thank the team for the release';
    document.querySelector('.scribe-panel .scribe-btn-primary').click();
    await flush();
    runs[0].resolve({ ok: false, error: 'GENERATION_FAIL' });
    await flush();
    document.querySelector('.scribe-retry').click();
    await flush();
    expect(runs[1].msg.prompt).toBe('Thank the team for the release');
  });

  it('says an answer cut off for length was too long', async () => {
    await start();
    runs[0].resolve({ ok: false, error: 'ANSWER_TOO_LONG' });
    await flush();
    expect(document.querySelector('.scribe-error').textContent).toBe('scribeAnswerTooLong');
  });

  it('closes the port on an error answer too, and the error stays readable', async () => {
    await start();
    runs[0].resolve({ ok: false, error: 'TOO_LONG' });
    await flush();
    expect(document.querySelector('.scribe-error').textContent).toBe('scribeTooLong');
    expect(ports[0].disconnects).toBe(1);
    document.querySelector('.scribe-x').click();
    expect(ports[0].disconnects).toBe(1);
  });

  it('closes the port when sending fails outright', async () => {
    await start();
    runs[0].reject(new Error('Could not establish connection. Receiving end does not exist.'));
    await flush();
    expect(document.querySelector('.scribe-error').textContent).toBe('scribeFailed');
    expect(ports[0].disconnects).toBe(1);
  });

  it('a late answer after a close changes nothing', async () => {
    await start();
    document.querySelector('.scribe-x').click();
    runs[0].resolve({ ok: true, result: 'Too late.' });
    await flush();
    expect(panel()).toBeNull();
    expect(document.body.textContent).not.toContain('Too late.');
    expect(editor().textContent).toBe('A draft.');
    expect(toasts).toEqual([]);
    expect(ports[0].disconnects).toBe(1);
  });

  it('ABORTED with the panel still open closes it without any error', async () => {
    await start();
    runs[0].resolve({ ok: false, error: 'ABORTED' });
    await flush();
    expect(panel()).toBeNull();
    expect(document.querySelector('.scribe-error')).toBeNull();
    expect(toasts).toEqual([]);
    expect(ports[0].disconnects).toBe(1);
  });

  it('PREMIUM_REQUIRED from the background gate says it is a premium feature', async () => {
    await start();
    runs[0].resolve({ error: 'PREMIUM_REQUIRED', feature: 'AI_RUN_ACTION' });
    await flush();
    expect(document.querySelector('.scribe-error').textContent).toBe('premiumRequired');
  });

  it('SETUP_REQUIRED says the assistant has to be set up in Proton first', async () => {
    await start();
    runs[0].resolve({ ok: false, error: 'SETUP_REQUIRED' });
    await flush();
    expect(document.querySelector('.scribe-error').textContent).toBe('scribeSetupFirst');
  });
});

describe("the trigger's lock (what Proton Mail asks for first)", () => {
  const NO = { available: false, mode: 'server', reason: 'no-entitlement' };
  const UNSET = { available: false, mode: 'unset', reason: 'unset' };
  const OK = { available: true, mode: 'server', reason: 'ok' };
  let answers; // AI_CAPABILITY answers in order; the last one repeats

  function capDeps(overrides) {
    return deps({
      sendMessage: (msg) => {
        calls.push(msg.type);
        sent.push(msg);
        if (msg.type === 'AI_CAPABILITY') return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]);
        if (msg.type !== 'AI_RUN_ACTION') return Promise.resolve();
        return new Promise((resolve, reject) => runs.push({ msg, resolve, reject }));
      },
      ...overrides,
    });
  }
  const checks = () => sent.filter((m) => m.type === 'AI_CAPABILITY');
  const menu = () => document.querySelector('.scribe-menu');
  const hidden = () => trigger().classList.contains('hidden');

  beforeEach(() => {
    answers = [OK];
    PopupScribe.init(capDeps());
  });

  it.each([
    ['a plan without the assistant', NO, 'scribeNeedsScribe'],
    ['an account that never chose how it runs', UNSET, 'scribeSetupFirst'],
  ])('%s: shown, and a click says what is missing instead of opening the menu', async (_, cap, message) => {
    answers = [cap];
    await PopupScribe.update(trigger(), ctx());
    expect(hidden()).toBe(false);
    expect(trigger().title).toBe(message);
    trigger().click();
    await flush();
    expect(menu()).toBeNull();
    expect(toasts).toEqual([message]);
    // The click asked again, past the background's cache.
    expect(checks().map((m) => m.force === true)).toEqual([false, true]);
  });

  it('opens the menu when the check on click now says yes, and stays unlocked', async () => {
    answers = [NO, OK];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(menu()).not.toBeNull();
    expect(toasts).toEqual([]);
    expect(trigger().title).toBe('scribe');
    PopupScribe.close();
    trigger().click();
    expect(menu()).not.toBeNull();
    expect(checks()).toHaveLength(2);
  });

  it('shows the new message when the reason changed', async () => {
    answers = [NO, UNSET];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(toasts).toEqual(['scribeSetupFirst']);
    expect(trigger().title).toBe('scribeSetupFirst');
  });

  it('hides the trigger when the check on click says the assistant is off', async () => {
    answers = [NO, { available: false, mode: 'off', reason: 'off' }];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(hidden()).toBe(true);
    expect(menu()).toBeNull();
    expect(toasts).toEqual([]);
  });

  it('keeps the lock and its message when the check on click fails', async () => {
    answers = [NO, { available: false, mode: 'server', reason: 'error' }];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(toasts).toEqual(['scribeNeedsScribe']);
    expect(hidden()).toBe(false);
    expect(trigger().title).toBe('scribeNeedsScribe');
  });

  it('keeps the lock when the check on click cannot be sent', async () => {
    answers = [NO];
    await PopupScribe.update(trigger(), ctx());
    PopupScribe.init(capDeps({ sendMessage: () => Promise.reject(new Error('Extension context invalidated.')) }));
    trigger().click();
    await flush();
    expect(toasts).toEqual(['scribeNeedsScribe']);
    expect(menu()).toBeNull();
  });

  it('asks again at most every 10 s; clicks in between only repeat the message', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    answers = [NO];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    trigger().click();
    await flush();
    expect(checks()).toHaveLength(2);
    expect(toasts).toEqual(['scribeNeedsScribe', 'scribeNeedsScribe']);
    vi.setSystemTime(Date.now() + 10 * 1000);
    trigger().click();
    await flush();
    expect(checks()).toHaveLength(3);
  });

  it('ignores clicks while its check is still out', async () => {
    answers = [NO];
    await PopupScribe.update(trigger(), ctx());
    let release;
    PopupScribe.init(capDeps({
      sendMessage: (msg) => { sent.push(msg); return new Promise((resolve) => { release = resolve; }); },
    }));
    trigger().click();
    trigger().click();
    expect(checks().filter((m) => m.force === true)).toHaveLength(1);
    release(OK);
    await flush();
    expect(menu()).not.toBeNull();
    expect(toasts).toEqual([]);
  });

  it('a slow answer for an earlier editor does not overwrite the newer one', async () => {
    const pending = [];
    PopupScribe.init(capDeps({ sendMessage: () => new Promise((resolve) => pending.push(resolve)) }));
    const first = PopupScribe.update(trigger(), ctx());
    const second = PopupScribe.update(trigger(), { ...ctx(), accountId: 'acct-2' });
    pending[1](OK);
    await second;
    pending[0](NO);
    await first;
    expect(trigger().title).toBe('scribe');
    trigger().click();
    expect(menu()).not.toBeNull();
  });

  /** A sendMessage whose forced AI_CAPABILITY waits for release(); the others answer by account. */
  function heldDeps(byAccount) {
    const held = [];
    const deps2 = capDeps({
      sendMessage: (msg) => {
        calls.push(msg.type);
        sent.push(msg);
        if (msg.type === 'AI_CAPABILITY') {
          if (msg.force) return new Promise((resolve) => held.push(resolve));
          return Promise.resolve(byAccount[msg.accountId] || OK);
        }
        if (msg.type !== 'AI_RUN_ACTION') return Promise.resolve();
        return new Promise((resolve, reject) => runs.push({ msg, resolve, reject }));
      },
    });
    return { deps: deps2, release: (cap) => held.shift()(cap), held };
  }

  it.each([['still no', NO], ['now yes', OK]])(
    'a late answer (%s) for an editor that moved on meanwhile changes nothing', async (_, late) => {
      const h = heldDeps({ 'acct-1': NO, 'acct-2': OK });
      PopupScribe.init(h.deps);
      await PopupScribe.update(trigger(), ctx());
      trigger().click(); // acct-1's forced check goes out and waits
      await PopupScribe.update(trigger(), { ...ctx(), accountId: 'acct-2' });
      h.release(late);
      await flush();
      expect(trigger().title).toBe('scribe');
      expect(toasts).toEqual([]);
      expect(menu()).toBeNull();
      trigger().click();
      document.querySelectorAll('.scribe-menu-item')[1].click();
      await flush();
      expect(runs.map((r) => r.msg.accountId)).toEqual(['acct-2']);
    });

  it('asks again only once the 10 s are over, also after a failed check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    answers = [NO, { available: false, mode: 'server', reason: 'error' }];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(checks()).toHaveLength(2);
    vi.setSystemTime(Date.now() + 10 * 1000 - 1);
    trigger().click();
    await flush();
    expect(checks()).toHaveLength(2); // a failed check still counts
    expect(toasts).toEqual(['scribeNeedsScribe', 'scribeNeedsScribe']);
    vi.setSystemTime(Date.now() + 1);
    trigger().click();
    await flush();
    expect(checks()).toHaveLength(3);
  });

  it('keeps the throttle per account: another account is asked at once', async () => {
    answers = [NO];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    await PopupScribe.update(trigger(), { ...ctx(), accountId: 'acct-2' });
    trigger().click();
    await flush();
    expect(checks().filter((m) => m.force === true).map((m) => m.accountId)).toEqual(['acct-1', 'acct-2']);
  });

  it('shows that it is checking while the answer is out', async () => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    expect(trigger().classList.contains('scribe-checking')).toBe(true);
    expect(trigger().getAttribute('aria-busy')).toBe('true');
    h.release(NO);
    await flush();
    expect(trigger().classList.contains('scribe-checking')).toBe(false);
    expect(trigger().hasAttribute('aria-busy')).toBe(false);
  });

  it('shows the message after 1.5 s of waiting; a later yes then only unlocks the trigger', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await vi.advanceTimersByTimeAsync(1499);
    expect(toasts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(toasts).toEqual(['scribeNeedsScribe']);
    h.release(OK);
    await vi.advanceTimersByTimeAsync(0);
    expect(menu()).toBeNull(); // no menu out of the blue
    expect(toasts).toEqual(['scribeNeedsScribe']);
    expect(trigger().title).toBe('scribe');
    trigger().click();
    expect(menu()).not.toBeNull();
  });

  it.each([
    ['closeAllPopups (another message, the preview or compose closing)', () => PopupEditorToolbar.closeAllPopups()],
    ['Escape', () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))],
  ])('leaving the editor during the check drops its answer: %s', async (_, leave) => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    leave();
    h.release(OK);
    await flush();
    expect(menu()).toBeNull();
    expect(toasts).toEqual([]);
  });

  it('drops the answer when the trigger is no longer shown', async () => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    document.body.classList.add('hidden'); // the panel around it was hidden
    h.release(OK);
    await flush();
    document.body.classList.remove('hidden');
    expect(menu()).toBeNull();
    expect(toasts).toEqual([]);
  });

  it('keeps the editor\'s own ctx through the unlock, so a live sender is read when the request goes out', async () => {
    let name = 'first@example.org';
    const live = { ...ctx() };
    Object.defineProperty(live, 'sender', { get: () => name, enumerable: true });
    answers = [UNSET, OK];
    await PopupScribe.update(trigger(), live);
    name = 'Alex Example'; // the addresses arrived, or "Send as" changed
    trigger().click();
    await flush();
    document.querySelectorAll('.scribe-menu-item')[1].click();
    await flush();
    expect(runs).toHaveLength(1);
    expect(runs[0].msg.sender).toBe('Alex Example');
  });

  /** Count the Escapes that reach a listener added after editor-toolbar.js's, as popup.js's is. */
  function laterListener() {
    const seen = { n: 0 };
    const fn = () => { seen.n++; };
    document.addEventListener('keydown', fn);
    seen.stop = () => document.removeEventListener('keydown', fn);
    return seen;
  }
  const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  it('lets Escape reach popup.js while its check is out, and keeps the fresh answer quietly', async () => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    const later = laterListener();
    try {
      escape();
      expect(later.n).toBe(1); // the preview can close on the first Escape
      h.release(OK);
      await flush();
      expect(menu()).toBeNull();
      expect(toasts).toEqual([]);
      expect(trigger().title).toBe('scribe');
    } finally { later.stop(); }
  });

  it('a check cancelled by another editor popup keeps its fresh answer, so the next click needs no new check', async () => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    PopupEditorToolbar.closeAllPopups(); // the emoji picker opening, for one
    h.release(OK);
    await flush();
    trigger().click();
    expect(menu()).not.toBeNull();
    expect(checks().filter((m) => m.force === true)).toHaveLength(1);
  });

  it('a visible menu still takes the first Escape', async () => {
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    expect(menu()).not.toBeNull();
    const later = laterListener();
    try {
      escape();
      expect(menu()).toBeNull();
      expect(later.n).toBe(0);
    } finally { later.stop(); }
  });

  it('after its check, Escape reaches popup.js again', async () => {
    answers = [NO];
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await flush();
    expect(toasts).toEqual(['scribeNeedsScribe']);
    const later = laterListener();
    try {
      escape();
      expect(later.n).toBe(1);
    } finally { later.stop(); }
  });

  it("keeps the same account's lock while its next answer is out, so a click asks first", async () => {
    const held = [];
    let plain = 0;
    PopupScribe.init(capDeps({
      sendMessage: (msg) => {
        sent.push(msg);
        if (msg.type !== 'AI_CAPABILITY') return Promise.resolve();
        if (!msg.force && ++plain === 1) return Promise.resolve(NO);
        return new Promise((resolve) => held.push(resolve));
      },
    }));
    await PopupScribe.update(trigger(), ctx());
    PopupScribe.update(trigger(), ctx()); // same account again (Reply all), its answer still out
    trigger().click();
    expect(menu()).toBeNull();
    expect(checks().filter((m) => m.force === true)).toHaveLength(1);
  });

  it('a new account starts unlocked while its own answer is out', async () => {
    let plain = 0;
    PopupScribe.init(capDeps({
      sendMessage: (msg) => {
        sent.push(msg);
        if (msg.type !== 'AI_CAPABILITY') return Promise.resolve();
        if (++plain === 1) return Promise.resolve(NO);
        return new Promise(() => {}); // acct-2's answer does not come in this test
      },
    }));
    await PopupScribe.update(trigger(), ctx());
    PopupScribe.update(trigger(), { ...ctx(), accountId: 'acct-2' });
    trigger().click();
    expect(menu()).not.toBeNull();
    expect(checks().filter((m) => m.force === true)).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('shows the busy look only for the account whose check is out', async () => {
    const h = heldDeps({ 'acct-1': NO, 'acct-2': OK });
    PopupScribe.init(h.deps);
    const busy = () => trigger().classList.contains('scribe-checking');
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    expect(busy()).toBe(true);
    await PopupScribe.update(trigger(), { ...ctx(), accountId: 'acct-2' });
    expect(busy()).toBe(false);
    expect(trigger().hasAttribute('aria-busy')).toBe(false);
    await PopupScribe.update(trigger(), ctx()); // back to acct-1, whose check is still out
    expect(busy()).toBe(true);
    h.release(NO);
    await flush();
    expect(busy()).toBe(false);
  });

  it("another trigger of the same account does not look busy for this one's check", async () => {
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    const other = document.getElementById('elsewhere'); // the compose trigger next to the reply one
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await PopupScribe.update(other, ctx());
    expect(trigger().classList.contains('scribe-checking')).toBe(true);
    expect(other.classList.contains('scribe-checking')).toBe(false);
    h.release(NO);
    await flush();
    expect(trigger().classList.contains('scribe-checking')).toBe(false);
  });

  it.each([
    ['still no', NO],
    ['now not set up', UNSET],
    ['a failed check', { available: false, mode: 'server', reason: 'error' }],
  ])('a late answer (%s) after the 1.5 s message says nothing more', async (_, late) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    await vi.advanceTimersByTimeAsync(1500);
    expect(toasts).toEqual(['scribeNeedsScribe']);
    h.release(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(toasts).toEqual(['scribeNeedsScribe']);
    expect(menu()).toBeNull();
  });

  it.each([
    ['in time', 0, ['scribeDeviceMode']],
    ['late', 1500, ['scribeNeedsScribe']],
  ])('a "run on device" answer %s hides the trigger; only one in time shows its one-time note', async (_, wait, expected) => {
    // A module of its own: the note shows once per popup, and an earlier test may have used it up.
    const Fresh = new Function('PopupEditorToolbar', read('popup/ai-assistant.js') + '\nreturn PopupScribe;')(PopupEditorToolbar);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = heldDeps({ 'acct-1': NO });
    Fresh.init(h.deps);
    try {
      await Fresh.update(trigger(), ctx());
      trigger().click();
      await vi.advanceTimersByTimeAsync(wait);
      h.release({ available: false, mode: 'device', reason: 'device-mode' });
      await vi.advanceTimersByTimeAsync(0);
      expect(toasts).toEqual(expected);
      expect(hidden()).toBe(true);
    } finally { Fresh.close(); }
  });

  it('the 1.5 s message stays away from a trigger that is no longer shown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = heldDeps({ 'acct-1': NO });
    PopupScribe.init(h.deps);
    await PopupScribe.update(trigger(), ctx());
    trigger().click();
    trigger().classList.add('hidden'); // the reply editor was collapsed
    await vi.advanceTimersByTimeAsync(1500);
    expect(toasts).toEqual([]);
    h.release(NO);
    await vi.advanceTimersByTimeAsync(0);
    expect(toasts).toEqual([]);
  });
});

describe('the toast fits long messages', () => {
  it('wraps inside the popup instead of running off its edges', () => {
    const css = read('popup/popup.css');
    const rule = css.slice(css.indexOf('.toast {'), css.indexOf('}', css.indexOf('.toast {')));
    expect(rule).toMatch(/white-space:\s*normal/);
    expect(rule).toMatch(/max-width:\s*calc\(100vw - 24px\)/);
    expect(rule).toMatch(/width:\s*max-content/);
    expect(rule).not.toMatch(/nowrap/);
  });
});

describe('the keep-alive PING', () => {
  const advance = (ms) => vi.advanceTimersByTimeAsync(ms);

  it('goes out every 20 s while the answer is awaited, and stops with it', async () => {
    vi.useFakeTimers();
    await start(1, () => advance(0));
    await advance(19999);
    expect(ports[0].pings).toBe(0);
    await advance(1);
    expect(ports[0].pings).toBe(1);
    await advance(40000);
    expect(ports[0].pings).toBe(3);

    runs[0].resolve({ ok: true, result: 'Done.' });
    await advance(0);
    await advance(60000);
    expect(ports[0].posts).toBe(3);
  });

  it('stops when the panel is closed', async () => {
    vi.useFakeTimers();
    await start(1, () => advance(0));
    await advance(20000);
    document.querySelector('.scribe-x').click();
    await advance(60000);
    expect(ports[0].posts).toBe(1);
  });

  it('stops when a PING throws before the disconnect is reported', async () => {
    vi.useFakeTimers();
    await start(1, () => advance(0));
    ports[0].gone = true; // closed at the far end, onDisconnect still on its way
    await advance(20000);
    await advance(60000);
    expect(ports[0].posts).toBe(1);
  });

  it('stops when the background end goes away, and the popup does not close it again', async () => {
    let lastErrorReads = 0;
    globalThis.browser = { runtime: { get lastError() { lastErrorReads++; return undefined; } } };
    vi.useFakeTimers();
    await start(1, () => advance(0));
    ports[0].drop();
    expect(lastErrorReads).toBe(1); // read, so Chrome reports nothing unchecked
    await advance(60000);
    expect(ports[0].posts).toBe(0);

    runs[0].reject(new Error('The message port closed before a response was received.'));
    await advance(0);
    expect(ports[0].disconnects).toBe(0);
    document.querySelector('.scribe-x').click();
    expect(ports[0].disconnects).toBe(0);
  });
});

describe('without a usable port the action works as before, just not cancellable', () => {
  it.each([
    ['no connect dep', { connect: undefined }],
    ['connect throws (Chrome after an extension update)', {
      connect: () => { calls.push('connect'); throw new Error('Extension context invalidated.'); },
    }],
  ])('%s', async (_, overrides) => {
    PopupScribe.init(deps(overrides));
    await start();
    expect(ports).toHaveLength(0);
    expect(runs).toHaveLength(1);
    runs[0].resolve({ ok: true, result: 'Still works.' });
    await flush();
    expect(document.querySelector('.scribe-result-text').textContent).toBe('Still works.');
    document.querySelector('.scribe-replace').click();
    expect(editor().textContent).toBe('Still works.');
  });
});

describe('popup.js wiring', () => {
  const POPUP = read('popup/popup.js');

  /** `async function name(...) { ... }` out of popup.js. */
  function lift(name) {
    const start = POPUP.search(new RegExp('(async )?function ' + name + '\\('));
    if (start === -1) throw new Error('function not found in popup.js: ' + name);
    let depth = 0;
    for (let i = POPUP.indexOf('{', start); i < POPUP.length; i++) {
      if (POPUP[i] === '{') depth++;
      else if (POPUP[i] === '}') { depth--; if (depth === 0) return POPUP.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces reading ' + name);
  }

  it('hands PopupScribe a connect that opens a runtime port', () => {
    const init = POPUP.slice(POPUP.indexOf('PopupScribe.init({'), POPUP.indexOf('});', POPUP.indexOf('PopupScribe.init({')));
    expect(init).toContain('connect: (info) => browser.runtime.connect(info),');
  });

  describe('openPreview, as j/k and Enter call it', () => {
    // A click on another message closes the panel as an outside click; j/k and
    // Enter switch message without any click, and the panel stayed open over
    // the next message, its request still running. openPreview is taken out of
    // popup.js the way tests/replied-indicator.test.js takes it, with the real
    // PopupEditorToolbar, and called with no opts, as the keyboard route does.
    const NEXT = { ID: 'm2', Subject: 'Next', Time: 1, Sender: { Name: 'Next', Address: 'next@example.org' } };
    const ELEMENTS = ['previewSender', 'previewTime', 'previewReplyState', 'externalContentBanner',
      'previewAvatar', 'previewSubject', 'previewTo', 'previewLabels', 'previewActionsEl', 'previewBody',
      'previewPanel', 'calendarInviteEl', 'btnToggleFormat', 'replyBody', 'replyCcBccRows',
      'replyFromSelect', 'replyFromRow'];
    const NOOPS = ['_renderReplyState', '_updateReplyModeUI', '_updateCanvasButton',
      '_updatePreviewModeIndicator', '_updateNavButtons', '_setReplyActionsEnabled'];
    let loading; // the panel and port as the next message starts loading

    function openPreviewWith(confirmLeavingReply) {
      const chips = { clearChips: () => {} };
      const env = {
        ...Object.fromEntries(ELEMENTS.map((n) => [n, document.createElement('div')])),
        ...Object.fromEntries(NOOPS.map((n) => [n, () => {}])),
        PopupEditorToolbar,
        ProtonI18n: { t: (k) => k },
        _confirmLeavingReply: confirmLeavingReply,
        formatFullTime: () => '',
        createAvatarEl: () => {
          const wrap = document.createElement('div');
          wrap.appendChild(document.createElement('div')).className = 'msg-avatar';
          return wrap;
        },
        _senderIconsAllowed: () => false,
        _getFormatTitle: () => '',
        _previewModeFor: () => 'html',
        showPremiumUI: () => true,
        isPremium: () => true,
        _settings: {},
        _setHTML: (target) => { target.textContent = ''; },
        _forgetEditorUndo: () => {},
        replyText: document.createElement('textarea'),
        replyPicker: { clear: () => {} },
        _wantReplyFrom: () => {},
        chipForwardTo: chips,
        chipReplyCc: chips,
        chipReplyBcc: chips,
        fetchAndShowBody: async () => { loading = { panel: panel(), disconnects: ports[0].disconnects }; },
        composePanel: Object.assign(document.createElement('div'), { className: 'hidden' }),
        _leftReply: () => {}, _linkWindowDone: () => {},
      };
      return new Function('__env',
        'let _selectedMsg, _readWhileOpenId, _externalContentLoaded, _replyMode, _replyEditorOpen, ' +
        '_replyBaseline, _replyRecipientsBaseline, _rawPreviewBody, _previewMode, _replyAddresses, _openSeq = 0;\n' +
        'const { ' + Object.keys(env).join(', ') + ' } = __env;\n' +
        lift('openPreview') + '\nreturn openPreview;')(env);
    }

    beforeEach(() => { loading = null; });

    it('closes the panel, and so cancels its request, before the next message loads', async () => {
      await start();
      await openPreviewWith(async () => true)(NEXT);
      expect(loading).toEqual({ panel: null, disconnects: 1 });
      expect(panel()).toBeNull();
    });

    it('leaves the panel and its request alone when the user keeps the reply', async () => {
      await start();
      await openPreviewWith(async () => false)(NEXT);
      expect(loading).toBeNull();
      expect(panel()).not.toBeNull();
      expect(ports[0].disconnects).toBe(0);
    });
  });
});

describe('a rate limit says how long to wait', () => {
  /** The panel's error text for a RATE_LIMITED answer, with t() showing its argument. */
  async function rateLimited(sec, locale = 'en') {
    PopupScribe.init(deps({ t: (key, a) => (a === undefined ? key : key + ':' + a) }));
    await PopupScribe.update(trigger(), { ...ctx(), locale });
    trigger().click();
    document.querySelectorAll('.scribe-menu-item')[1].click();
    await flush();
    runs[runs.length - 1].resolve({ ok: false, error: 'RATE_LIMITED', retryAfterSec: sec });
    await flush();
    const text = document.querySelector('.scribe-error').textContent;
    PopupScribe.close();
    return text;
  }

  it.each([
    [1, 'in 1 second'], [42, 'in 42 seconds'], [90, 'in 90 seconds'],
    [91, 'in 2 minutes'], [3600, 'in 60 minutes'], [5400, 'in 90 minutes'],
    [5401, 'in 2 hours'], [7200, 'in 2 hours'], [86400, 'in 24 hours'], [129600, 'in 36 hours'],
    [129601, 'in 2 days'], [172800, 'in 2 days'], [172801, 'in 3 days'], [604800, 'in 7 days'], [31 * 86400, 'in 31 days'],
  ])('%s s reads as "%s"', async (sec, phrase) => {
    expect(await rateLimited(sec)).toBe('scribeRateLimitedIn:' + phrase);
  });

  it.each([[undefined], [31 * 86400 + 1], [1e20], [0], [-5], [NaN], [Infinity], ['120']])(
    '%s gets the message without a number', async (sec) => {
      expect(await rateLimited(sec)).toBe('scribeRateLimited');
    });

  it('never names less than the wait, and at most half again as much', async () => {
    const unit = { second: 1, minute: 60, hour: 3600, day: 86400 };
    for (let sec = 1; sec <= 31 * 86400; sec = Math.ceil(sec * 1.35) + 1) {
      const m = /^scribeRateLimitedIn:in (\d+) (second|minute|hour|day)s?$/.exec(await rateLimited(sec));
      expect(m, String(sec)).not.toBeNull();
      const shown = Number(m[1]) * unit[m[2]];
      expect(shown, String(sec)).toBeGreaterThanOrEqual(sec);
      expect(shown, String(sec)).toBeLessThanOrEqual(sec * 1.5);
    }
  });

  it('writes the wait in the language of the popup, Serbian in Latin script', async () => {
    expect(await rateLimited(300, 'de')).toMatch(/^scribeRateLimitedIn:.*5 Minuten/);
    const sr = await rateLimited(300, 'sr');
    expect(sr).toMatch(/5/);
    expect(sr).not.toMatch(/[\u0400-\u04FF]/);
  });

  it('names no wait in a language the browser cannot format', async () => {
    expect(await rateLimited(300, 'xx')).toBe('scribeRateLimited');
  });

  it('no locale still carries the raw-seconds message it replaces', () => {
    expect(read('lib/i18n.js')).not.toMatch(/\bscribeRateLimitedSec\b/);
  });
});
