/**
 * Reply all could keep the user's own address in To: clicked right after a
 * message opened, before the account's own addresses had loaded, nothing was
 * there to drop. Reply, Reply all and Forward now stay greyed out until the
 * message, its body and the account's own addresses are in, as Proton's own
 * message header does. Also here: the list of the last message (or account)
 * never filters the next one, a late answer for a message already left does
 * not land on the open one, a refused or failed list still drops the
 * account's own address, the address a mail was delivered to is dropped also
 * when it cannot send, and own addresses compare in Proton's canonical form.
 *
 * The real popup.js functions are lifted by name and run with stubs (the
 * house style of tests/sender-picker.test.js); the sender picker is the real
 * one. Made-up people and example.* addresses only.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const SRC = read('popup/popup.js');
const CSS = read('popup/popup.css');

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

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const { document } = dom.window;
const ProtonSenderAlias = new Function(read('lib/sender-alias.js') + '\nreturn ProtonSenderAlias;')();
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => {
  let resolve; let reject;
  const p = new Promise((a, b) => { resolve = a; reject = b; });
  return { p, resolve, reject };
};

function chips() {
  const list = [];
  return {
    clearChips() { list.length = 0; },
    addChip(a, n) {
      const x = String(a).trim().toLowerCase();
      if (!x || list.some((c) => c.address === x)) return;
      list.push({ address: x, name: n || '' });
    },
    getChips() { return list.slice(); },
  };
}

const ADDR_A = [
  { ID: 'a1', Email: 'robin@example.com', DisplayName: 'Robin', Order: 1, CanAlias: true },
  { ID: 'a2', Email: 'robin.work@example.org', DisplayName: 'Robin W', Order: 2, CanAlias: true },
];
const ADDR_B = [{ ID: 'b1', Email: 'sam@example.org', DisplayName: 'Sam', Order: 1, CanAlias: true }];
const KIM = { Name: 'Kim', Address: 'kim@example.net' };
const M1 = { ID: 'm1', _accountId: 'acc-a', _accountEmail: 'robin@example.com', Subject: 'Plans', Time: 1, Unread: 0,
  Sender: KIM, ToList: [{ Name: '', Address: 'robin+shop@example.com' }], CCList: [{ Name: 'Lee', Address: 'lee@example.net' }],
  BCCList: [], AddressID: 'a1' };
const M2 = { ID: 'm2', _accountId: 'acc-b', _accountEmail: 'sam@example.org', Subject: 'News', Time: 2, Unread: 0,
  Sender: KIM, ToList: [{ Name: '', Address: 'sam+news@example.org' }, { Name: 'Robin', Address: 'robin@example.com' }],
  CCList: [], BCCList: [], AddressID: 'b1' };
const full = (m, body) => ({ ...m, ReplyTo: m.Sender, Body: '-----BEGIN PGP MESSAGE-----', DecryptedBody: body });

function build(answers, overrides = {}) {
  const OTHER_ALIAS = /const OTHER_ALIAS = '([^']+)';/.exec(SRC)[1];
  const el = (tag = 'div') => document.createElement(tag);
  const pickerEnv = { document, ProtonI18n: { t: (k) => k }, ProtonSenderAlias, OTHER_ALIAS,
    isPremium: () => true, requirePremium: () => true };
  const replyPicker = new Function('__env', 'const { ' + Object.keys(pickerEnv).join(', ') + ' } = __env;\n'
    + lift('_makeSenderPicker') + '\nreturn _makeSenderPicker;')(pickerEnv)(el('select'), el(), el('input'), el('p'));
  const btns = { reply: el('button'), replyAll: el('button'), forward: el('button') };
  const clicks = [];
  const noop = () => {};
  const sent = [];
  const env = {
    document, window: dom.window,
    ProtonI18n: { t: (k) => k }, ProtonSenderAlias,
    _confirmLeavingReply: async () => true,
    externalContentBanner: el(), _updateReplyModeUI: noop, formatFullTime: () => '', _renderReplyState: noop,
    previewSender: el(), previewTime: el(), previewReplyState: el(), previewAvatar: el(),
    createAvatarEl: () => { const w = el(); w.appendChild(el()).className = 'msg-avatar'; return w; },
    _senderIconsAllowed: () => false, previewSubject: el(), previewTo: el(), previewLabels: el(), previewActionsEl: el(),
    _updateCanvasButton: noop, calendarInviteEl: el(), isPremium: () => true, _previewModeFor: () => 'html',
    _settings: {}, btnToggleFormat: el(), _getFormatTitle: () => '', _updatePreviewModeIndicator: noop,
    showPremiumUI: () => true, _setHTML: (t, html) => { t.textContent = html || ''; }, _forgetEditorUndo: () => {}, previewBody: el(),
    replyText: el('textarea'), replyBody: el(),
    chipForwardTo: chips(), chipReplyCc: chips(), chipReplyBcc: chips(),
    replyCcBccRows: el(), replyFromRow: el(), previewPanel: el(), _updateNavButtons: noop,
    doAction: noop, _syncPreviewReadButton: noop,
    _renderRecipients: noop, _renderLabelsAndFolders: noop, _renderPreviewActions: noop, _renderAttachmentList: noop,
    _detectCalendarInvite: noop, _renderPreviewBody: noop, _resolveInlineImages: noop,
    replyPicker,
    composePanel: Object.assign(el(), { className: 'hidden' }), _leftReply: noop, _linkWindowDone: noop,
    btnReplyMode: btns.reply, btnReplyAllMode: btns.replyAll, btnForwardMode: btns.forward,
    browser: {
      runtime: { sendMessage: (m) => {
        sent.push(m.type + ':' + (m.messageId || m.accountId) + (m.addressId ? '/' + m.addressId : ''));
        return answers[m.type](m);
      } },
      tabs: { create: noop },
    },
    ...overrides,
  };
  const names = ['openPreview', 'fetchAndShowBody', '_populateReplyFrom', '_isOwnAddress', '_prefillReplyRecipients',
    '_wantReplyFrom', '_applyReplyFromWant', 'displayDecryptedBody', '_setReplyActionsEnabled'];
  const src = "let _selectedMsg = null, _readWhileOpenId = null, _externalContentLoaded = false, _replyMode = 'reply', "
    + "_replyEditorOpen = false, _replyBaseline = '', _replyRecipientsBaseline = '', _rawPreviewBody = null, _previewMode = 'html', "
    + "_replyAddresses = [], _replyDeliveredTo = '', _replyFromWant = '', _inlineImages = new Map(), _openSeq = 0;\n"
    + 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + names.map(lift).join('\n\n')
    + '\nreturn { ' + names.join(', ') + ', state: () => ({ _selectedMsg, _replyAddresses, _replyDeliveredTo, _rawPreviewBody }),'
    + ' closePreview: () => { _selectedMsg = null; },'
    + ' replyAll: () => { _replyMode = "replyAll"; _prefillReplyRecipients(); } };';
  const api = new Function('__env', src)(env);
  // The real listener calls requirePremium, then _handleReplyModeClick; here a
  // click only records that it got through, which is what the gate is about.
  btns.replyAll.addEventListener('click', () => clicks.push('replyAll'));
  return { ...api, env, btns, clicks, sent };
}

const to = (s) => s.env.chipForwardTo.getChips().map((c) => c.address);
const cc = (s) => s.env.chipReplyCc.getChips().map((c) => c.address);
const disabled = (s) => [s.btns.reply.disabled, s.btns.replyAll.disabled, s.btns.forward.disabled];
const ALL_DISABLED = [true, true, true];
const ALL_ENABLED = [false, false, false];

describe('Reply, Reply all and Forward wait until the message can be answered', () => {
  it('stay disabled while the account\'s addresses load, and a click does not get through', async () => {
    const list = deferred();
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: () => list.p });
    await s.openPreview({ ...M1 });
    await flush();
    expect(disabled(s)).toEqual(ALL_DISABLED);
    s.btns.replyAll.click();
    expect(s.clicks).toEqual([]);
  });

  it('come back once the addresses land, and reply-all then leaves out the own +alias the mail was sent to', async () => {
    const list = deferred();
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: () => list.p });
    await s.openPreview({ ...M1 });
    list.resolve(ADDR_A);
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net']);
    expect(cc(s)).toEqual(['lee@example.net']);
  });

  it('do not hold up the preview: the body is drawn while the addresses still load', async () => {
    const list = deferred();
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: () => list.p });
    await s.openPreview({ ...M1 });
    await flush();
    expect(s.state()._rawPreviewBody).toBe('<p>hi</p>');
    expect(disabled(s)).toEqual(ALL_DISABLED);
  });

  it('ask for the addresses alongside the message, not after it', async () => {
    const message = deferred();
    const s = build({ GET_MESSAGE: () => message.p, GET_ADDRESSES: async () => ADDR_A });
    const opened = s.openPreview({ ...M1 });
    await flush();
    expect(s.sent).toContain('GET_ADDRESSES:acc-a');
    message.resolve({ message: full(M1, '<p>hi</p>') });
    await opened;
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
    // One request per open: the From uses the answer already asked for.
    expect(s.sent.filter((x) => x.startsWith('GET_ADDRESSES'))).toEqual(['GET_ADDRESSES:acc-a']);
  });

  it('start another account\'s message with an empty list and wait for its own', async () => {
    const listB = deferred();
    const s = build({
      GET_MESSAGE: async (m) => ({ message: full(m.messageId === 'm1' ? M1 : M2, '<p>' + m.messageId + '</p>') }),
      GET_ADDRESSES: (m) => (m.accountId === 'acc-a' ? Promise.resolve(ADDR_A) : listB.p),
    });
    await s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M2 });
    await flush();
    expect(s.state()._replyAddresses).toEqual([]);
    expect(s._isOwnAddress('robin@example.com')).toBe(false);
    expect(disabled(s)).toEqual(ALL_DISABLED);
    listB.resolve(ADDR_B);
    await flush();
    s.replyAll();
    // B's own +alias is dropped; the other account's address is just a recipient here.
    expect(to(s)).toEqual(['kim@example.net', 'robin@example.com']);
  });

  it('the address list of the message just left does not enable the next one', async () => {
    const listA = deferred();
    const listB = deferred();
    const s = build({
      GET_MESSAGE: async (m) => ({ message: full(m.messageId === 'm1' ? M1 : M2, '<p>' + m.messageId + '</p>') }),
      GET_ADDRESSES: (m) => (m.accountId === 'acc-a' ? listA.p : listB.p),
    });
    await s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M2 });
    await flush();
    listA.resolve(ADDR_A);
    await flush();
    expect(disabled(s)).toEqual(ALL_DISABLED);
    listB.resolve(ADDR_B);
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it('the same message opened again waits for its own answers, not the first open\'s late address list', async () => {
    const list1 = deferred();
    const message2 = deferred();
    let messages = 0;
    let lists = 0;
    const s = build({
      GET_MESSAGE: () => (++messages === 1 ? Promise.resolve({ message: full(M1, '<p>hi</p>') }) : message2.p),
      GET_ADDRESSES: () => (++lists === 1 ? list1.p : Promise.resolve(ADDR_A)),
    });
    await s.openPreview({ ...M1 });
    await flush();
    const again = s.openPreview({ ...M1 });
    await flush();
    list1.resolve(ADDR_A);
    await flush();
    // The second open's message is still loading: no reply with an empty quote.
    expect(s.state()._rawPreviewBody).toBeNull();
    expect(disabled(s)).toEqual(ALL_DISABLED);
    message2.resolve({ message: full(M1, '<p>hi again</p>') });
    await again;
    await flush();
    expect(s.state()._rawPreviewBody).toBe('<p>hi again</p>');
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it('the first open\'s late message answer does not land on the same message opened again', async () => {
    const message1 = deferred();
    const message2 = deferred();
    let messages = 0;
    const s = build({
      GET_MESSAGE: () => (++messages === 1 ? message1.p : message2.p),
      GET_ADDRESSES: async () => ADDR_A,
    });
    const first = s.openPreview({ ...M1 });
    await flush();
    const again = s.openPreview({ ...M1 });
    await flush();
    message1.resolve({ message: full(M1, '<p>first</p>') });
    await first;
    await flush();
    expect(s.state()._rawPreviewBody).toBeNull();
    expect(disabled(s)).toEqual(ALL_DISABLED);
    message2.resolve({ message: full(M1, '<p>second</p>') });
    await again;
    await flush();
    expect(s.state()._rawPreviewBody).toBe('<p>second</p>');
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it('a late failure of the first open\'s address list does not hide the From of the same message opened again', async () => {
    const list1 = deferred();
    let lists = 0;
    const s = build({
      GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }),
      GET_ADDRESSES: () => (++lists === 1 ? list1.p : Promise.resolve(ADDR_A)),
    });
    await s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M1 });
    await flush();
    expect(s.env.replyFromRow.classList.contains('hidden')).toBe(false);
    list1.reject(new Error('message channel closed'));
    await flush();
    expect(s.env.replyFromRow.classList.contains('hidden')).toBe(false);
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it('the first open\'s late address list does not undo the From picked on the same message opened again', async () => {
    const list1 = deferred();
    let lists = 0;
    const s = build({
      GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }),
      GET_ADDRESSES: () => (++lists === 1 ? list1.p : Promise.resolve(ADDR_A)),
    });
    await s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M1 });
    await flush();
    s.env.replyPicker.setValue('robin.work@example.org');
    list1.resolve(ADDR_A);
    await flush();
    expect(s.env.replyPicker.value()).toBe('robin.work@example.org');
  });

  it('a late failure of the first open\'s message does not land on the same message opened again', async () => {
    const message1 = deferred();
    let messages = 0;
    const s = build({
      GET_MESSAGE: () => (++messages === 1 ? message1.p : Promise.resolve({ message: full(M1, '<p>second</p>') })),
      GET_ADDRESSES: async () => ADDR_A,
    });
    const first = s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M1 });
    await flush();
    message1.reject(new Error('NetworkError'));
    await first;
    await flush();
    expect(s.env.previewBody.textContent).not.toBe('failedToLoadPreview');
    expect(s.state()._rawPreviewBody).toBe('<p>second</p>');
  });

  it('reply-all leaves out an own address only the loaded list knows, which is why the buttons wait for it', async () => {
    const list = deferred();
    // Neither the account's address nor a +alias of it: only the list says it is ours.
    const M = { ...M1, CCList: [...M1.CCList, { Name: 'Robin W', Address: 'robin.work@example.org' }] };
    const s = build({ GET_MESSAGE: async () => ({ message: full(M, '<p>hi</p>') }), GET_ADDRESSES: () => list.p });
    await s.openPreview({ ...M });
    await flush();
    expect(s._isOwnAddress('robin.work@example.org')).toBe(false);
    expect(disabled(s)).toEqual(ALL_DISABLED);
    list.resolve(ADDR_A);
    await flush();
    expect(s._isOwnAddress('robin.work@example.org')).toBe(true);
    expect(disabled(s)).toEqual(ALL_ENABLED);
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net']);
    expect(cc(s)).toEqual(['lee@example.net']);
  });

  // Delivered to an own address that cannot send (a free plan's pm.me address
  // in real life), so the loaded list does not have it: the reply asks the
  // background for it by the message's AddressID, as Proton removes it.
  const FREE = { ...M1, AddressID: 'a3', ToList: [{ Name: '', Address: 'robin.free@example.net' },
    { Name: '', Address: 'Robin.Free+club@example.net' }, { Name: 'Lou', Address: 'lou@example.net' }] };
  const freeEmail = async (m) => ({ email: m.addressId === 'a3' ? 'robin.free@example.net' : '' });

  it('reply-all leaves out the address the mail was delivered to, and its +alias, also one that cannot send', async () => {
    const s = build({ GET_MESSAGE: async () => ({ message: full(FREE, '<p>hi</p>') }),
      GET_ADDRESSES: async () => ADDR_A, GET_ADDRESS_EMAIL: freeEmail });
    await s.openPreview({ ...FREE });
    await flush();
    expect(s.sent).toContain('GET_ADDRESS_EMAIL:acc-a/a3');
    expect(s.state()._replyAddresses.map((a) => a.Email)).not.toContain('robin.free@example.net');
    expect(s._isOwnAddress('robin.free@example.net')).toBe(true);
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net', 'lou@example.net']);
    expect(cc(s)).toEqual(['lee@example.net']);
  });

  it('the buttons wait for that address, the preview does not', async () => {
    const lookup = deferred();
    const s = build({ GET_MESSAGE: async () => ({ message: full(FREE, '<p>hi</p>') }),
      GET_ADDRESSES: async () => ADDR_A, GET_ADDRESS_EMAIL: () => lookup.p });
    await s.openPreview({ ...FREE });
    await flush();
    expect(s.state()._rawPreviewBody).toBe('<p>hi</p>');
    expect(disabled(s)).toEqual(ALL_DISABLED);
    lookup.resolve({ email: 'robin.free@example.net' });
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
    expect(s._isOwnAddress('robin.free@example.net')).toBe(true);
  });

  it.each([
    ['refused', () => Promise.resolve({ error: 'PREMIUM_REQUIRED', feature: 'GET_ADDRESS_EMAIL' })],
    ['failed', () => Promise.reject(new Error('NetworkError'))],
  ])('a %s lookup still brings the buttons back, and reply-all leaves out the listed addresses', async (_, answer) => {
    const s = build({ GET_MESSAGE: async () => ({ message: full(FREE, '<p>hi</p>') }),
      GET_ADDRESSES: async () => ADDR_A, GET_ADDRESS_EMAIL: answer });
    await s.openPreview({ ...FREE });
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
    expect(s.env.replyFromRow.classList.contains('hidden')).toBe(false);
    expect(s.state()._replyDeliveredTo).toBe('');
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net', 'robin.free@example.net', 'robin.free+club@example.net', 'lou@example.net']);
  });

  it('the lookup of a message just left does not land on the next one', async () => {
    const lookup = deferred();
    const s = build({
      GET_MESSAGE: async (m) => ({ message: full(m.messageId === 'm1' ? FREE : M2, '<p>' + m.messageId + '</p>') }),
      GET_ADDRESSES: (m) => Promise.resolve(m.accountId === 'acc-a' ? ADDR_A : ADDR_B),
      GET_ADDRESS_EMAIL: () => lookup.p,
    });
    await s.openPreview({ ...FREE });
    await flush();
    await s.openPreview({ ...M2 });
    await flush();
    lookup.resolve({ email: 'robin.free@example.net' });
    await flush();
    expect(s.state()._selectedMsg.ID).toBe('m2');
    expect(s.state()._replyDeliveredTo).toBe('');
    expect(s._isOwnAddress('robin.free@example.net')).toBe(false);
  });

  it('the next message does not inherit it: there that address is just a recipient', async () => {
    const M = { ...M2, ToList: [...M2.ToList, { Name: '', Address: 'robin.free@example.net' }] };
    const s = build({
      GET_MESSAGE: async (m) => ({ message: full(m.messageId === 'm1' ? FREE : M, '<p>' + m.messageId + '</p>') }),
      GET_ADDRESSES: (m) => Promise.resolve(m.accountId === 'acc-a' ? ADDR_A : ADDR_B),
      GET_ADDRESS_EMAIL: freeEmail,
    });
    await s.openPreview({ ...FREE });
    await flush();
    expect(s.state()._replyDeliveredTo).toBe('robin.free@example.net');
    await s.openPreview({ ...M });
    await flush();
    expect(s.state()._replyDeliveredTo).toBe('');
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net', 'robin@example.com', 'robin.free@example.net']);
  });

  it('an address outside the list that the mail was not delivered to stays (a disabled one can be a colleague\'s)', async () => {
    const M = { ...M1, CCList: [{ Name: 'Lee', Address: 'lee@example.net' }, { Name: '', Address: 'robin.old@example.org' }] };
    const s = build({ GET_MESSAGE: async () => ({ message: full(M, '<p>hi</p>') }), GET_ADDRESSES: async () => ADDR_A });
    await s.openPreview({ ...M });
    await flush();
    // Delivered to a1, which the list has: nothing more to ask.
    expect(s.sent.filter((x) => x.startsWith('GET_ADDRESS_EMAIL'))).toEqual([]);
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net']);
    expect(cc(s)).toEqual(['lee@example.net', 'robin.old@example.org']);
  });

  it('on Proton\'s own domains an own address is left out in any spelling Proton reads as it, as Proton\'s reply-all does', async () => {
    const ADDR_P = [{ ID: 'p1', Email: 'firstlast@proton.me', DisplayName: 'Robin', Order: 1, CanAlias: true }];
    const M = { ...M1, AddressID: 'p2',
      ToList: [{ Name: '', Address: 'First.Last@proton.me' }, { Name: '', Address: 'first_last+news@pm.me' },
        { Name: 'Lou', Address: 'lou@example.net' }],
      CCList: [{ Name: '', Address: 'f.i.r.s.t-l.a.s.t@pm.me' }, { Name: 'Lee', Address: 'lee@example.net' }] };
    const s = build({ GET_MESSAGE: async () => ({ message: full(M, '<p>hi</p>') }), GET_ADDRESSES: async () => ADDR_P,
      GET_ADDRESS_EMAIL: async () => ({ email: 'firstlast@pm.me' }) });
    await s.openPreview({ ...M });
    await flush();
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net', 'lou@example.net']);
    expect(cc(s)).toEqual(['lee@example.net']);
  });

  it('on any other domain a dotted spelling of an own address stays: there it can be someone else', async () => {
    const M = { ...M1, CCList: [{ Name: '', Address: 'ro.bin@example.com' }, { Name: 'Lee', Address: 'lee@example.net' }] };
    const s = build({ GET_MESSAGE: async () => ({ message: full(M, '<p>hi</p>') }), GET_ADDRESSES: async () => ADDR_A });
    await s.openPreview({ ...M });
    await flush();
    s.replyAll();
    expect(cc(s)).toEqual(['ro.bin@example.com', 'lee@example.net']);
  });

  it('a preview closed while the addresses load leaves the buttons as they are, without an error', async () => {
    const list = deferred();
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: () => list.p });
    await s.openPreview({ ...M1 });
    await flush();
    s.closePreview();
    list.resolve(ADDR_A);
    await flush();
    expect(disabled(s)).toEqual(ALL_DISABLED);
  });

  it.each([
    ['refused (no Pro)', () => Promise.resolve({ error: 'PREMIUM_REQUIRED', feature: 'GET_ADDRESSES' })],
    ['failed', () => Promise.reject(new Error('NetworkError'))],
  ])('come back when the address list is %s, and reply-all still drops the account address\'s +alias', async (_, answer) => {
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: answer });
    await s.openPreview({ ...M1 });
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
    s.replyAll();
    expect(to(s)).toEqual(['kim@example.net']);
  });

  it.each([
    ['answered', (d) => d.resolve({ message: full(M1, '<p>m1</p>') })],
    ['failed', (d) => d.reject(new Error('NetworkError'))],
  ])('a late request for the message just left (%s) does not land on the open one', async (_, settle) => {
    const m1 = deferred();
    const s = build({
      GET_MESSAGE: (m) => (m.messageId === 'm1' ? m1.p : Promise.resolve({ message: full(M2, '<p>m2</p>') })),
      GET_ADDRESSES: (m) => Promise.resolve(m.accountId === 'acc-a' ? ADDR_A : ADDR_B),
    });
    const first = s.openPreview({ ...M1 });
    await flush();
    await s.openPreview({ ...M2 });
    await flush();
    settle(m1);
    await first;
    await flush();
    const st = s.state();
    expect(st._selectedMsg.ID).toBe('m2');
    expect(st._selectedMsg.ToList[0].Address).toBe('sam+news@example.org');
    expect(st._rawPreviewBody).toBe('<p>m2</p>');
    expect(s.env.previewBody.textContent).not.toBe('failedToLoadPreview');
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it.each([
    ['an error answer', () => Promise.resolve({ error: 'Not found' })],
    ['a message without a body', () => Promise.resolve({ message: { ...M1, Body: '' } })],
    ['a failed request', () => Promise.reject(new Error('NetworkError'))],
  ])('stay disabled for %s, as in Proton Mail', async (_, answer) => {
    const s = build({ GET_MESSAGE: answer, GET_ADDRESSES: async () => ADDR_A });
    await s.openPreview({ ...M1 });
    await flush();
    expect(disabled(s)).toEqual(ALL_DISABLED);
  });

  it('come back for a message whose body could not be decrypted, as before', async () => {
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '') }), GET_ADDRESSES: async () => ADDR_A });
    await s.openPreview({ ...M1 });
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });

  it('come back even when drawing the body fails after the message loaded', async () => {
    const s = build({ GET_MESSAGE: async () => ({ message: full(M1, '<p>hi</p>') }), GET_ADDRESSES: async () => ADDR_A },
      { _renderPreviewBody: () => { throw new Error('render failed'); } });
    await s.openPreview({ ...M1 });
    await flush();
    expect(disabled(s)).toEqual(ALL_ENABLED);
  });
});

describe('every way into a reply goes through the three buttons', () => {
  const calls = (name) => (SRC.match(new RegExp('(?<!function )' + name + '\\(', 'g')) || []).length;

  it('only the mode-button click pre-fills the recipients', () => {
    expect(calls('_prefillReplyRecipients')).toBe(1);
    expect(lift('_handleReplyModeClick')).toMatch(/_prefillReplyRecipients\(/);
    expect(calls('_handleReplyModeClick')).toBe(3);
    for (const btn of ['btnReplyMode', 'btnReplyAllMode', 'btnForwardMode']) {
      expect(SRC).toMatch(new RegExp(btn + "\\.addEventListener\\('click'"));
    }
  });

  it('the r shortcut presses the Reply button itself, so it waits while the button does; a restored draft never pre-fills', () => {
    const at = SRC.indexOf("case 'r':");
    expect(at).toBeGreaterThan(-1);
    const block = SRC.slice(at, SRC.indexOf('break;', at));
    expect(block).not.toMatch(/_prefillReplyRecipients|_handleReplyModeClick/);
    expect(block).toMatch(/if \(!_replyEditorOpen\) btnReplyMode\.click\(\);/);
    expect(lift('_restoreDraft')).not.toMatch(/_prefillReplyRecipients/);
  });

  it('a mode button does nothing while a send runs, the keyboard included', () => {
    expect(lift('_handleReplyModeClick')).toMatch(/^function _handleReplyModeClick\(mode\) \{[\s\S]*?if \(previewReply\.classList\.contains\('reply-sending'\)\) return;\s*_scheduleDraftSave\(\);/);
  });
});

describe('the greyed-out look', () => {
  it('a disabled mode button is greyed and gets no hover, and the active one keeps its look on hover', () => {
    expect(CSS).toMatch(/\.reply-mode-btn:disabled \{\s*opacity: 0\.5;/);
    // :where() adds no specificity, so the later .active rule still wins on hover.
    const hover = CSS.indexOf('.reply-mode-btn:hover:where(:not(:disabled)) {');
    const active = CSS.indexOf('.reply-mode-btn.active {');
    expect(hover).toBeGreaterThan(-1);
    expect(active).toBeGreaterThan(hover);
    expect(CSS).not.toMatch(/\.reply-mode-btn:hover:not\(:disabled\)/);
  });
});
