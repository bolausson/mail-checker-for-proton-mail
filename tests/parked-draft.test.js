/**
 * Files and Drive links parked by the file picker belong to the mail they
 * were picked for.
 *
 * The paperclip and "Share via Proton Drive" close the popup: the picker tab
 * parks the files (or the finished share links) in storage, and the next
 * popup with an editor open picks them up. They used to be tied to no mail,
 * so when the draft they were picked for had been replaced meanwhile (another
 * compose, or a reply elsewhere), the next editor took them in. Now each
 * carries the popup's draft id, and a pick-up takes only what was picked for
 * the open mail; the rest is dropped. Items stored before draft ids, or
 * without one, still go to any mail, as before, except to a strict pick-up
 * (for a compose the user did not start, such as one a web page addressed).
 *
 * House style: functions are lifted out of their source files by name.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const BACKGROUND = read('background/background.js');
const DRIVE = read('background/drive.js');
const POPUP = read('popup/popup.js');
const PICKER = read('popup/filepicker.js');

function lift(src, name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(src);
  if (!m) throw new Error('not found: ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', src.indexOf(')', m.index)); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}
const fn = (src, name) => new Function(lift(src, name) + '\nreturn ' + name + ';')();

describe('a pick-up takes only what was picked for the open mail', () => {
  const files = fn(BACKGROUND, '_parkedAttachmentsFor');
  const links = fn(DRIVE, '_linksFor');
  const F = [{ name: 'a.pdf' }];

  it('files: for the mail they were picked for, and for no other', () => {
    expect(files({ draftId: 'A', attachments: F }, 'A')).toEqual(F);
    expect(files({ draftId: 'A', attachments: F }, 'B')).toBeNull();
    expect(files({ draftId: 'A', attachments: F }, '')).toBeNull();
    expect(files({ draftId: 'A', attachments: F }, undefined)).toBeNull();
  });

  it('files stored before draft ids, or without one, still go to any mail', () => {
    expect(files(F, 'B')).toEqual(F);
    expect(files({ draftId: '', attachments: F }, 'B')).toEqual(F);
    expect(files(null, 'A')).toBeNull();
    expect(files({ draftId: 'A' }, 'A')).toBeNull();
  });

  it('a strict pick-up takes only files picked for its own mail', () => {
    expect(files({ draftId: 'A', attachments: F }, 'A', true)).toEqual(F);
    expect(files({ draftId: 'A', attachments: F }, 'B', true)).toBeNull();
    expect(files(F, 'B', true)).toBeNull();
    expect(files({ draftId: '', attachments: F }, 'B', true)).toBeNull();
    expect(files({ attachments: F }, '', true)).toBeNull();
  });

  it('Drive links: those made for this mail, and old ones without an id', () => {
    const list = [{ url: 'u1', draftId: 'A' }, { url: 'u2', draftId: 'B' }, { url: 'u3' }];
    expect(links(list, 'A').map((e) => e.url)).toEqual(['u1', 'u3']);
    expect(links(list, 'C').map((e) => e.url)).toEqual(['u3']);
    expect(links([{ url: 'u2', draftId: 'B' }], 'A')).toBeNull();
    expect(links(null, 'A')).toBeNull();
  });

  it('Drive links for a strict pick-up: only those made for this mail', () => {
    const list = [{ url: 'u1', draftId: 'A' }, { url: 'u2', draftId: 'B' }, { url: 'u3' }, { url: 'u4', draftId: '' }];
    expect(links(list, 'A', true).map((e) => e.url)).toEqual(['u1']);
    expect(links(list, 'C', true)).toBeNull();
    expect(links(list, '', true)).toBeNull();
  });

  it('the background stores the id with the files and asks with the open mail\'s', () => {
    expect(BACKGROUND).toMatch(/case 'SAVE_PENDING_ATTACHMENTS':[\s\S]*?JSON\.stringify\(\{\s*draftId: String\(message\.draftId \|\| ''\), attachments: message\.attachments \|\| \[\],\s*\}\)/);
    const take = BACKGROUND.slice(BACKGROUND.indexOf("case 'TAKE_PENDING_ATTACHMENTS':"), BACKGROUND.indexOf("case 'DRIVE_START_UPLOAD':"));
    // The plaintext list of the oldest versions goes through the same rule.
    expect(take).toMatch(/if \(Array\.isArray\(p\)\) return _parkedAttachmentsFor\(p, message\.draftId, !!message\.strict\);/);
    expect(take).toMatch(/return _parkedAttachmentsFor\(parked, message\.draftId, !!message\.strict\);/);
    expect(take).not.toMatch(/return p;/);
    expect(BACKGROUND).toMatch(/ProtonDrive\.takePendingLinks\(message\.draftId, !!message\.strict\)/);
    // Removed from storage whether or not they are handed out.
    expect(lift(DRIVE, 'takePendingLinks')).toMatch(/await browser\.storage\.local\.remove\('pendingDriveLinks'\);[\s\S]*return _linksFor\(list, draftId, strict\);/);
  });
});

describe('a Drive upload parks each link with the id of the mail it was started for', () => {
  /** startJob and _processJob as they are, over an in-memory storage.local;
   *  the upload and the share are stubs. */
  function drive() {
    const store = new Map();
    const env = {
      getSettings: async () => ({}),
      DEFAULT_FOLDER: 'shared',
      ensureFolder: async () => ({ id: 'folder' }),
      _customLinkPassword: () => {},
      ProtonDiag: { record: () => {} },
      ExtEncryption: { encrypt: async (s) => 'enc:' + s, decrypt: async (s) => s.slice(4) },
      browser: { storage: { local: {
        get: async (k) => (store.has(k) ? { [k]: store.get(k) } : {}),
        set: async (o) => { for (const [k, v] of Object.entries(o)) store.set(k, v); },
        remove: async (k) => { store.delete(k); },
      } } },
      uploadFile: async (_acc, _folder, meta) => ({ name: meta.name }),
      createShareUrl: async (_acc, _up, o) => ({ url: 'https://drive.example/urls/X#y', permission: o.permission, expirationTime: null, hasCustomPassword: false, editorDenied: false }),
      _requestChunk: async () => new Uint8Array(0),
      _friendlyError: (e) => ({ code: 'E', message: e.message }),
    };
    const names = ['_enqueuePendingWork', '_appendPendingLink', 'takePendingLinks', '_linksFor', 'startJob', '_post', '_processJob'];
    return new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + 'let _pendingChain = Promise.resolve();\nconst _jobs = {};\nlet _jobSeq = 0;\n'
      + names.map((n) => lift(DRIVE, n)).join('\n') + '\nreturn { startJob, _processJob, takePendingLinks, _jobs };')(env);
  }
  async function uploadFor(options) {
    const d = drive();
    const { uploadId } = await d.startJob('acc', options);
    const job = d._jobs[uploadId];
    job.files = [{ name: 'a.pdf', size: 3, type: 'application/pdf', modTime: 1, phase: 'queued' }];
    await d._processJob(job);
    return d;
  }

  it('the options the popup sent, its draft id among them, reach the parked link', async () => {
    const links = await (await uploadFor({ permission: 'viewer', expirationDays: 7, draftId: 'A' })).takePendingLinks('A');
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ draftId: 'A', name: 'a.pdf', url: 'https://drive.example/urls/X#y' });
  });

  it('so another mail gets nothing, also with a strict pick-up', async () => {
    expect(await (await uploadFor({ permission: 'viewer', draftId: 'A' })).takePendingLinks('B')).toBeNull();
    expect(await (await uploadFor({ permission: 'viewer', draftId: 'A' })).takePendingLinks('B', true)).toBeNull();
    expect(await (await uploadFor({ permission: 'viewer', draftId: 'A' })).takePendingLinks('A', true)).toHaveLength(1);
  });

  it('the background hands the popup\'s options to startJob as they are', () => {
    expect(BACKGROUND).toMatch(/case 'DRIVE_START_UPLOAD':\s*ProtonDrive\.startJob\(message\.accountId, message\.options \|\| \{\}\)/);
  });
});

describe('a strict pick-up takes nothing parked before draft ids', () => {
  /** The popup's two pick-ups as they are, with compose open, answered by the
   *  background's real rules over items an older version parked. */
  function pickUps({ draftId = 'LINK', reply = false } = {}) {
    const dom = new JSDOM('<!DOCTYPE html><body></body>');
    const doc = dom.window.document;
    const files = fn(BACKGROUND, '_parkedAttachmentsFor');
    const links = fn(DRIVE, '_linksFor');
    const asked = [];
    const toasts = [];
    const env = {
      document: doc,
      composePanel: Object.assign(doc.createElement('div'), { className: reply ? 'hidden' : '' }),
      composeBody: doc.createElement('div'),
      replyBody: doc.createElement('div'),
      replyText: { value: '' },
      ProtonI18n: { t: (k) => k },
      showToast: (t) => toasts.push(t),
      _saveDraft: () => {},
      _renderComposeAttachments: () => {},
      _renderReplyAttachments: () => {},
      _imageAttachPlan: () => ({ embed: false, list: true }),
      _insertInlineImage: () => {},
      console,
      browser: { runtime: { sendMessage: async (m) => {
        asked.push(m);
        // An older version's items: a bare file list, and a Drive link without an id.
        if (m.type === 'TAKE_PENDING_ATTACHMENTS') return files([{ name: 'old.pdf', type: 'application/pdf', size: 1, data: 'AA==' }], m.draftId, m.strict);
        if (m.type === 'TAKE_PENDING_DRIVE_LINKS') return links([{ name: 'old.zip', url: 'https://drive.example/urls/OLD' }], m.draftId, m.strict);
        return null;
      } } },
    };
    const src = 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
      + 'let _replyEditorOpen = ' + reply + ', _selectedMsg = ' + (reply ? "{ ID: 'M' }" : 'null') + ', _draftId = ' + JSON.stringify(draftId)
      + ", _composeAttachments = [], _replyAttachments = [], _settings = { composeFormat: 'html', replyFormat: 'html' };\n"
      + lift(POPUP, '_pickUpPendingAttachments') + '\n' + lift(POPUP, '_pickUpPendingDriveLinks')
      + '\nreturn { files: _pickUpPendingAttachments, links: _pickUpPendingDriveLinks, attached: () => _composeAttachments };';
    return { ...new Function('__env', src)(env), env, asked, toasts };
  }

  it('strict: neither the old files nor the old Drive link land in it', async () => {
    const p = pickUps();
    await p.files(true);
    await p.links(true);
    expect(p.attached()).toEqual([]);
    expect(p.env.composeBody.textContent).toBe('');
    expect(p.toasts).toEqual([]);
    expect(p.asked.map((m) => [m.type, m.draftId, m.strict])).toEqual([
      ['TAKE_PENDING_ATTACHMENTS', 'LINK', true], ['TAKE_PENDING_DRIVE_LINKS', 'LINK', true]]);
  });

  it('any other compose still takes them, as before', async () => {
    const p = pickUps();
    await p.files();
    await p.links();
    expect(p.attached().map((a) => a.file.name)).toEqual(['old.pdf']);
    expect(p.env.composeBody.textContent).toBe('old.zip');
    expect(p.toasts).toEqual(['driveLinksInserted']);
  });

  it('an editor with no id yet (opened while the load restored another mail) takes nothing: what was picked stays parked', async () => {
    // A compose or a reply, picked up as in the toolbar popup or strictly.
    for (const reply of [false, true]) {
      for (const strict of [false, true]) {
        const p = pickUps({ draftId: '', reply });
        await p.files(strict);
        await p.links(strict);
        expect(p.asked, 'reply ' + reply + ', strict ' + strict).toEqual([]);
        expect(p.attached()).toEqual([]);
      }
    }
    // With an id, the same reply takes what is its own (the old items here go to any mail).
    const own = pickUps({ draftId: 'R1', reply: true });
    await own.files();
    expect(own.asked.map((m) => m.type)).toEqual(['TAKE_PENDING_ATTACHMENTS']);
  });

  it('with no editor open, neither pick-up takes anything: both stay parked for their mail', async () => {
    // A reply kept while its message cannot be fetched (offline) opens no
    // editor; taking would delete its files and links, bound to it, for good.
    const p = pickUps();
    p.env.composePanel.classList.add('hidden');
    await p.files();
    await p.links();
    expect(p.asked).toEqual([]);
    expect(p.toasts).toEqual([]);
  });
});

describe('the popup knows which mail the editor holds', () => {
  function popup() {
    const src = "let _draftId = '';\n" + lift(POPUP, '_ensureDraftId')
      + '\nreturn { ensure: _ensureDraftId, get: () => _draftId, set: (v) => { _draftId = v; } };';
    return new Function('crypto', src)(globalThis.crypto);
  }

  it('an id is made once per mail, at its first save', () => {
    const p = popup();
    const id = p.ensure();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(p.ensure()).toBe(id);
    p.set('');
    expect(p.ensure()).not.toBe(id);
  });

  it('saved with the draft, restored with it, cleared with it', () => {
    expect(lift(POPUP, '_saveDraft')).toMatch(/draft\.id = _ensureDraftId\(\);\s*browser\.runtime\.sendMessage\(\{ type: 'SAVE_DRAFT', draft \}\)/);
    expect(lift(POPUP, '_clearDraft')).toMatch(/^function _clearDraft\(onlyId\) \{\s*_draftId = '';/);
    const restore = lift(POPUP, '_restoreDraft');
    // A draft stored before draft ids gets one when it is restored.
    expect(restore).toMatch(/openCompose\(draft\.composeAccountId\);[\s\S]{0,200}?_draftId = draft\.id \|\| _ensureDraftId\(\);/);
    expect(restore).toMatch(/_replyEditorOpen = true;\s*_draftId = draft\.id \|\| _ensureDraftId\(\);/);
  });

  it('a new compose and another message start a new mail', () => {
    expect(lift(POPUP, 'openCompose')).toMatch(/_draftId = '';/);
    // Not under an open compose, whose id it is (tests/reply-discard-guard.test.js runs it).
    expect(lift(POPUP, 'openPreview')).toMatch(/const openSeq = \+\+_openSeq;[\s\S]*?if \(composePanel\.classList\.contains\('hidden'\)\) _draftId = '';/);
  });

  it('the picker and Drive carry the id; both pick-ups ask with it', () => {
    expect(lift(POPUP, '_openFilePicker')).toMatch(/_saveDraft\(\);\s*browser\.tabs\.create\(\{ url: browser\.runtime\.getURL\('popup\/filepicker\.html'\) \+ '\?draft=' \+ _ensureDraftId\(\) \}\);/);
    expect(lift(POPUP, '_startDriveShare')).toMatch(/const startedFor = _ensureDraftId\(\);[\s\S]*?type: 'DRIVE_START_UPLOAD', accountId, options: \{ \.\.\.options, draftId: startedFor \}/);
    expect(lift(POPUP, '_pickUpPendingAttachments')).toMatch(/\{ type: 'TAKE_PENDING_ATTACHMENTS', draftId: _draftId, strict \}/);
    expect(lift(POPUP, '_pickUpPendingDriveLinks')).toMatch(/\{ type: 'TAKE_PENDING_DRIVE_LINKS', draftId: _draftId, strict \}/);
    expect(PICKER).toMatch(/const draftId = urlParams\.get\('draft'\) \|\| '';/);
    expect(PICKER).toMatch(/type: 'SAVE_PENDING_ATTACHMENTS', attachments: pendingFiles, draftId,/);
  });
});

describe('a window empties the one draft slot only while it holds its own mail', () => {
  // Several popup windows share one slot. A reply left in one window used to
  // erase what another had stored meanwhile, such as a compose written in the
  // toolbar popup.
  function slot(stored) {
    const store = new Map(stored === undefined ? [] : [['popupDraft', stored]]);
    const env = {
      browser: { storage: { local: {
        get: async (k) => (store.has(k) ? { [k]: store.get(k) } : {}),
        remove: async (k) => { store.delete(k); },
      } } },
      ExtEncryption: { decrypt: async (s) => { if (!String(s).startsWith('enc:')) throw new Error('bad'); return s.slice(4); } },
    };
    const drop = new Function('__env', 'const { browser, ExtEncryption } = __env;\n'
      + lift(BACKGROUND, '_dropStoredDraft') + '\nreturn _dropStoredDraft;')(env);
    return { drop, has: () => store.has('popupDraft') };
  }
  const enc = (d) => ({ enc: 1, data: 'enc:' + JSON.stringify(d) });

  it('its own mail: emptied', async () => {
    const s = slot(enc({ type: 'reply', id: 'A' }));
    await s.drop('A');
    expect(s.has()).toBe(false);
  });

  it('another window\'s newer draft: kept', async () => {
    const s = slot(enc({ type: 'compose', id: 'B' }));
    await s.drop('A');
    expect(s.has()).toBe(true);
  });

  it('a draft from before draft ids (its window gave it an id in memory only), or an unreadable one: emptied', async () => {
    const old = slot(enc({ type: 'reply' }));
    await old.drop('A');
    expect(old.has()).toBe(false);
    const broken = slot({ enc: 1, data: 'garbage' });
    await broken.drop('A');
    expect(broken.has()).toBe(false);
  });

  it('with no id given (a draft that failed to restore), emptied whatever it holds', async () => {
    const s = slot(enc({ type: 'compose', id: 'B' }));
    await s.drop(undefined);
    expect(s.has()).toBe(false);
  });

  it('the background clears through it, in the draft chain; the popup names the mail from every exit of one mail', () => {
    expect(BACKGROUND).toMatch(/case 'SAVE_DRAFT':\s*_enqueueDraftWork\(async \(\) => \{\s*if \(!message\.draft\) \{\s*await _dropStoredDraft\(message\.onlyId\);/);
    expect(lift(POPUP, '_leftReply')).toMatch(/_clearDraft\(_draftId\);/);
    expect(lift(POPUP, 'closeCompose')).toMatch(/_clearDraft\(_draftId\);/);
    expect(lift(POPUP, 'handleSendReply')).toMatch(/_clearDraft\(_draftId\);/);
    expect(lift(POPUP, '_restoreDraft')).toMatch(/if \(got\.gone\) \{\s*_clearDraft\(draft\.id \|\| undefined\);/);
  });

  it('a mail that was never stored leaves the slot alone; no id given empties it', async () => {
    const sent = [];
    const clear = new Function('browser', '_clearSavedAt',
      "let _draftId = 'X', _draftDebounce = null;\n" + lift(POPUP, '_clearDraft') + '\nreturn { clear: _clearDraft, id: () => _draftId };')(
      { runtime: { sendMessage: async (m) => { sent.push(m); } } }, () => {});
    clear.clear('');
    expect(sent).toEqual([]);
    expect(clear.id()).toBe('');
    clear.clear('A');
    clear.clear();
    expect(sent).toEqual([{ type: 'SAVE_DRAFT', draft: null, onlyId: 'A' }, { type: 'SAVE_DRAFT', draft: null, onlyId: undefined }]);
  });
});
