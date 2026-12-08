/**
 * The saved Add-account form, after a sign-in the CAPTCHA tab took over (MC-084).
 *
 * The popup keeps the half-filled sign-in form (the address only) so a user who
 * closes it to fetch a password finds it again. When a sign-in needed a CAPTCHA,
 * the popup opened the CAPTCHA tab and closed itself, and that close saved the
 * form. Every later open then landed in the Accounts view (owner report
 * 2026-12-07: "all the accounts look weird"), until a sign-in succeeded or the
 * user pressed Back. A Refresh showed the inbox, but left the stored form, so
 * the next open brought the Accounts view back.
 *
 * The real functions are lifted out of popup.js and run against a fake storage.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const POPUP = readFileSync(join(__dirname, '..', 'popup', 'popup.js'), 'utf-8');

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

function popup({ answer, send } = {}) {
  const dom = new JSDOM('<!doctype html><body>'
    + '<div id="state-accounts"><div id="login-form"><input id="login-username"><input id="login-password" type="password"></div>'
    + '<button id="btn-login-submit"></button><div id="login-error" class="hidden"></div></div>'
    + '<div id="state-normal" class="hidden"></div></body>');
  const w = dom.window;
  const store = {};
  const tabs = [];
  const closes = [];
  const browser = {
    storage: {
      local: {
        get: async (k) => (k in store ? { [k]: store[k] } : {}),
        set: async (o) => { Object.assign(store, o); },
        remove: async (k) => { delete store[k]; },
      },
    },
    runtime: { sendMessage: send || (async () => answer) },
    tabs: { create: (o) => { tabs.push(o.url); } },
  };
  const $ = (id) => w.document.getElementById(id);
  const env = {
    browser,
    window: { close: () => closes.push(true) },
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    document: w.document,
    ProtonI18n: { t: (k) => k },
    stateAccounts: $('state-accounts'),
    loginForm: $('login-form'),
    loginUsername: $('login-username'),
    loginPassword: $('login-password'),
    btnLoginSubmit: $('btn-login-submit'),
    loginError: $('login-error'),
  };
  const names = Object.keys(env);
  const code = '"use strict"; let _showingAccounts = true; let _accountDraftDebounce = null; let _ownsAccountDraft = false;\n'
    + 'function showAccountsView() { _showingAccounts = true; stateAccounts.classList.remove("hidden"); }\n'
    + 'function showState(s) { stateAccounts.classList.toggle("hidden", s !== "accounts"); }\n'
    + 'async function loadState() {}\n'
    + 'function _localizeError(e) { return e; }\n'
    + [lift('_handOffToVerificationTab'), lift('handleAddAccount'), lift('_saveAccountDraft'), lift('_clearAccountDraft'),
      lift('_restoreAccountDraft')].join('\n')
    + '\nreturn { handleAddAccount, _saveAccountDraft, _restoreAccountDraft,'
    + ' get showing() { return _showingAccounts; },'
    + ' setShowing(v) { _showingAccounts = v; },'
    + ' render() { _showingAccounts = false; showState("normal"); } };';
  const api = new Function(...names, code)(...names.map((n) => env[n]));
  return { api, store, tabs, closes, env };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('the saved sign-in form', () => {
  it('is saved while the user fills it in, the address only', async () => {
    const p = popup();
    p.env.loginUsername.value = 'user@example.org';
    p.env.loginPassword.value = 'a secret';
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft.username).toBe('user@example.org');
    expect(JSON.stringify(p.store)).not.toContain('a secret');
  });

  it('goes when the CAPTCHA tab takes the sign-in over, and the popup closing does not save it again', async () => {
    const p = popup({ answer: { needsCaptcha: true, humanVerificationToken: 'tok', verificationMethods: ['captcha'] } });
    p.env.loginUsername.value = 'user@example.org';
    p.env.loginPassword.value = 'a secret';
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeDefined();

    await p.api.handleAddAccount();
    await settle();
    expect(p.tabs).toHaveLength(1);
    expect(p.closes).toHaveLength(1);
    expect(p.store.popupAccountDraft).toBeUndefined();
    expect(p.api.showing).toBe(false);

    // The popup's own close (pagehide) flushes the drafts.
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeUndefined();
    // So the next open shows the inbox, not the Accounts view.
    expect(await p.api._restoreAccountDraft()).toBe(false);
  });

  it('goes when a Refresh (any render) has shown the inbox, at the next close', async () => {
    const p = popup();
    p.env.loginUsername.value = 'user@example.org';
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeDefined();

    p.api.render();
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeUndefined();
    expect(await p.api._restoreAccountDraft()).toBe(false);
  });

  it('is not saved while the Accounts view is hidden, whatever the flag says', async () => {
    const p = popup();
    p.env.loginUsername.value = 'user@example.org';
    p.env.stateAccounts.classList.add('hidden');
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeUndefined();
  });

  it('stays when a popup opened on a waiting 2FA, security-key or mailbox-password step closes', async () => {
    const p = popup();
    p.store.popupAccountDraft = { username: 'user@example.org', savedAt: 1 };
    // As the popup's start shows a pending step: GET_PENDING_2FA or
    // GET_PENDING_MAILBOX_PASSWORD answers pending, so loadState never runs and
    // nothing restores the draft. The Accounts view shows the step's form, the
    // sign-in form is hidden, _showingAccounts is never set, and the draft is
    // not this window's.
    p.api.setShowing(false);
    p.env.loginForm.classList.add('hidden');
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toEqual({ username: 'user@example.org', savedAt: 1 });
  });

  it('a step on screen in the same popup leaves the stored draft as it is, neither saved again nor dropped', async () => {
    const p = popup();
    p.store.popupAccountDraft = { username: 'user@example.org', savedAt: 1 };
    p.env.loginUsername.value = 'typed@example.org';
    p.env.loginForm.classList.add('hidden'); // the 2FA form took its place
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toEqual({ username: 'user@example.org', savedAt: 1 });
  });

  it('stays when another popup window showing the inbox closes or is hidden', async () => {
    const other = popup();
    other.store.popupAccountDraft = { username: 'user@example.org', savedAt: 1 };
    other.api.render(); // the pop-out on the inbox: never saved or restored the draft
    other.api._saveAccountDraft();
    await settle();
    expect(other.store.popupAccountDraft).toEqual({ username: 'user@example.org', savedAt: 1 });
  });

  it('a draft this window restored goes when it leaves the Accounts view, as one it saved', async () => {
    const p = popup();
    p.store.popupAccountDraft = { username: 'user@example.org', savedAt: 1 };
    expect(await p.api._restoreAccountDraft()).toBe(true);
    p.api.render();
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeUndefined();
  });

  it('a window that dropped its draft leaves alone the one another window saved since', async () => {
    const p = popup();
    p.env.loginUsername.value = 'mine@example.org';
    p.api._saveAccountDraft();
    await settle();
    // The field emptied: the draft goes, and with it this window's claim.
    p.env.loginUsername.value = '';
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toBeUndefined();
    // The toolbar popup, next to this pop-out, saves its own.
    p.store.popupAccountDraft = { username: 'other@example.org', savedAt: 1 };
    // This window shows the inbox, then closes or is hidden.
    p.api.render();
    p.api._saveAccountDraft();
    await settle();
    expect(p.store.popupAccountDraft).toEqual({ username: 'other@example.org', savedAt: 1 });
  });

  it('a verification without methods opens the tab for a CAPTCHA, which the page takes over', async () => {
    const p = popup({ answer: { needsCaptcha: true, humanVerificationToken: 'tok', verificationMethods: [] } });
    p.env.loginUsername.value = 'user@example.org';
    p.env.loginPassword.value = 'a secret';
    await p.api.handleAddAccount();
    expect(p.tabs).toEqual(['https://account.proton.me/login#ext-captcha=tok&methods=captcha']);
  });

  it('one sign-in at a time: Enter again while the first is out sends nothing, and the form stays inert once the tab took over', async () => {
    let release;
    const sent = [];
    const p = popup({ send: (msg) => { sent.push(msg.type); return new Promise((r) => { release = r; }); } });
    p.env.loginUsername.value = 'user@example.org';
    p.env.loginPassword.value = 'a secret';
    const first = p.api.handleAddAccount();
    await p.api.handleAddAccount(); // Enter again, or key repeat, in the password field
    expect(sent).toEqual(['ADD_ACCOUNT']);
    release({ needsCaptcha: true, humanVerificationToken: 'tok', verificationMethods: ['captcha'] });
    await first;
    expect(p.tabs).toHaveLength(1);
    // Handed to the verification tab: the button stays disabled while the popup closes.
    expect(p.env.btnLoginSubmit.disabled).toBe(true);
    await p.api.handleAddAccount();
    expect(sent).toEqual(['ADD_ACCOUNT']);
  });

  it('the 2FA code and the mailbox password go one at a time too', () => {
    expect(POPUP).toMatch(/async function handle2FASubmit\(\) \{\s*\/\/[^\n]*\n\s*if \(btnTwofaSubmit\.disabled\) return;/);
    expect(POPUP).toMatch(/async function handleMailboxPasswordSubmit\(\) \{\s*\/\/[^\n]*\n\s*if \(!mailboxPwdForm \|\| btnMailboxPwdSubmit\.disabled\) return;/);
  });
});

describe('the mailbox-password form at open', () => {
  it('says the password was wrong when Proton\'s verified lookup showed it so', () => {
    const at = POPUP.indexOf("return browser.runtime.sendMessage({ type: 'GET_PENDING_MAILBOX_PASSWORD' }).then(mbxRes => {");
    const block = POPUP.slice(at, POPUP.indexOf('} else {', at));
    expect(block).toMatch(/showMailboxPasswordForm\(\);[\s\S]*if \(mbxRes\.wrongPassword\) \{\s*loginError\.textContent = ProtonI18n\.t\('mailboxPasswordFailed'\);\s*loginError\.classList\.remove\('hidden'\);/);
  });
});

describe('a 2FA or mailbox-password step shown again while an earlier check is still out', () => {
  // The real form functions, lifted from popup.js; each answer is held until the test releases it.
  function steps() {
    const dom = new JSDOM('<!doctype html><body><div id="login-form"></div>'
      + '<div id="twofa-form" class="hidden"><input id="twofa-code"><button id="twofa-submit"></button></div>'
      + '<div id="twofa-choice" class="hidden"></div><div id="twofa-fido2" class="hidden"></div>'
      + '<div id="mbx-form" class="hidden"><input id="mbx-input" type="password"><button id="mbx-submit"></button></div>'
      + '<div id="login-error" class="hidden"></div></body>');
    const $ = (id) => dom.window.document.getElementById(id);
    const sent = [];
    const answers = [];
    const env = {
      browser: { runtime: { sendMessage: (msg) => { sent.push(msg.type); return new Promise((r) => answers.push(r)); } } },
      ProtonI18n: { t: (k) => k },
      loginForm: $('login-form'), twofaForm: $('twofa-form'), twofaChoice: $('twofa-choice'), twofaFido2Info: $('twofa-fido2'),
      mailboxPwdForm: $('mbx-form'), mailboxPwdInput: $('mbx-input'), btnMailboxPwdSubmit: $('mbx-submit'),
      twofaCode: $('twofa-code'), btnTwofaSubmit: $('twofa-submit'), loginError: $('login-error'),
      loginUsername: { value: '' }, loginPassword: { value: '', focus() {} },
    };
    const names = Object.keys(env);
    const code = '"use strict"; let _twofaStepGen = 0; let _mailboxStepGen = 0; let _showingAccounts = true;\n'
      + 'function showLoginForm() {} function _localizeError(e) { return e; } function _handOffToVerificationTab() {}\n'
      + 'function _clearAccountDraft() {} function showState() {} async function loadState() {}\n'
      + ['_hideAll2FAForms', 'showMailboxPasswordForm', 'show2FAForm', 'handle2FASubmit', 'handleMailboxPasswordSubmit'].map(lift).join('\n')
      + '\nreturn { show2FAForm, handle2FASubmit, showMailboxPasswordForm, handleMailboxPasswordSubmit };';
    const api = new Function(...names, code)(...names.map((n) => env[n]));
    return { api, env, sent, answers };
  }

  it('the new 2FA step can be sent at once, and the earlier check\'s late answer leaves its button alone', async () => {
    const s = steps();
    s.api.show2FAForm();
    s.env.twofaCode.value = '123456';
    const first = s.api.handle2FASubmit();
    expect(s.env.btnTwofaSubmit.disabled).toBe(true);
    // Cancel or Back, then another sign-in that needs a code: its form again.
    s.api.show2FAForm();
    expect(s.env.btnTwofaSubmit.disabled).toBe(false);
    expect(s.env.btnTwofaSubmit.textContent).toBe('verify');
    s.env.twofaCode.value = '654321';
    const second = s.api.handle2FASubmit();
    expect(s.sent).toEqual(['SUBMIT_2FA', 'SUBMIT_2FA']);
    // The cancelled check answers while the new one is still out: one at a time still holds.
    s.answers[0]({ error: 'SIGN_IN_CANCELLED' });
    await first;
    expect(s.env.btnTwofaSubmit.disabled).toBe(true);
    s.answers[1]({ error: 'Incorrect code' });
    await second;
    expect(s.env.btnTwofaSubmit.disabled).toBe(false);
  });

  it('the same for the mailbox password', async () => {
    const s = steps();
    s.api.showMailboxPasswordForm();
    s.env.mailboxPwdInput.value = 'first';
    const first = s.api.handleMailboxPasswordSubmit();
    s.api.showMailboxPasswordForm();
    expect(s.env.btnMailboxPwdSubmit.disabled).toBe(false);
    expect(s.env.btnMailboxPwdSubmit.textContent).toBe('unlock');
    s.env.mailboxPwdInput.value = 'second';
    const second = s.api.handleMailboxPasswordSubmit();
    expect(s.sent).toEqual(['SUBMIT_MAILBOX_PASSWORD', 'SUBMIT_MAILBOX_PASSWORD']);
    s.answers[0]({ error: 'SIGN_IN_CANCELLED' });
    await first;
    expect(s.env.btnMailboxPwdSubmit.disabled).toBe(true);
    s.answers[1]({ error: 'Mailbox password is incorrect' });
    await second;
    expect(s.env.btnMailboxPwdSubmit.disabled).toBe(false);
  });
});
