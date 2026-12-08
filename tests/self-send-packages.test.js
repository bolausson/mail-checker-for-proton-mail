/**
 * A copy to the user's own address goes out end-to-end encrypted.
 *
 * Real case: a reply-all whose recipients included the user's own +alias
 * went out as one Type 1 package for the original's sender and one Type 4
 * CLEAR package for the +alias, and Proton's header on the sent copy said
 * "none" for it. _buildSendPackages asked core/v4/keys about every
 * recipient, the route answered "no key" for the own +alias, and "no key"
 * reads as external. Proton's clients never ask about their own addresses: a
 * recipient that is one of them in Proton's canonical form is encrypted to
 * that address's own key as internal, whatever Encrypted-Outside password or
 * expiry the message has (WebClients packages/mail/store/messages/
 * encryptionPreferences.ts, selfSend). One difference, on purpose: dots,
 * underscores and hyphens are ignored only on Proton's own domains, as
 * Proton's servers do; on a custom domain such a spelling can be a
 * colleague, whose mail must stay encrypted to the colleague's key.
 *
 * The crypto is real (the vendored openpgp): every key packet is opened
 * again with the key that must open it, and with one that must not.
 * House style: the functions under test are lifted out of accounts.js by
 * name and run with their dependencies injected; module-level lets come in
 * as state (the pattern of compose-sender.test.js).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf-8');
const ACCOUNTS = read('background', 'accounts.js');
const ProtonSenderAlias = new Function(read('lib', 'sender-alias.js') + '\nreturn ProtonSenderAlias;')();
const ProtonBinary = new Function(read('lib', 'binary-utils.js') + '\nreturn ProtonBinary;')();
const ProtonPqc = new Function(read('lib', 'pqc-detect.js') + '\nreturn ProtonPqc;')();

function lift(name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(ACCOUNTS);
  if (!m) throw new Error('function not found in accounts.js: ' + name);
  let depth = 0;
  for (let i = ACCOUNTS.indexOf('{', m.index); i < ACCOUNTS.length; i++) {
    if (ACCOUNTS[i] === '{') depth++;
    else if (ACCOUNTS[i] === '}') { depth--; if (depth === 0) return ACCOUNTS.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

/** The named functions with `env` as their constants and `state` as module-level lets. */
function sandbox(names, env, state = {}) {
  const vars = Object.keys(state);
  const src = [
    'const { ' + Object.keys(env).join(', ') + ' } = __env;',
    vars.length ? 'let ' + vars.map((v) => v + ' = __state.' + v).join(', ') + ';' : '',
    ...names.map(lift),
    'return { ' + names.join(', ') + ' };',
  ].join('\n');
  return new Function('__env', '__state', src)(env, state);
}

let openpgp;
const KEYS = {}; // one private key per address, its user ID the address

beforeAll(async () => {
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  // eslint-disable-next-line no-eval
  (0, eval)(read('lib', 'openpgp.min.js'));
  openpgp = globalThis.openpgp;
  for (const email of ['me@example.com', 'second@example.org', 'first.last@proton.me', 'friend@example.net',
    'quiet@example.org', 'm.e@example.com']) {
    KEYS[email] = (await openpgp.generateKey({
      type: 'ecc', curve: 'curve25519', userIDs: [{ email }], format: 'object',
    })).privateKey;
  }
});

// Proton's own Address fields, as core/v4/addresses returns them and
// _resolveSenderInfo hands them on.
const address = (ID, Email, more = {}) => ({
  ID, Email, Status: 1, Send: 1, Receive: 1, Type: 1, HasKeys: 1,
  Keys: [{ ID: 'key-' + ID, Primary: 1, Active: 1, Flags: 3 }],
  ...more,
});
const MAIN = address('main', 'Me@example.com');
const SECOND = address('second', 'second@example.org', { Type: 3 });
const PROTON = address('proton', 'first.last@proton.me');
const QUIET = address('quiet', 'quiet@example.org', { Status: 0, Receive: 0 });
const OWN = [MAIN, SECOND, PROTON, QUIET];

/**
 * _buildSendPackages for one account. `published` is what core/v4/keys
 * answers, by address (anything else: no key); `mapped` the addresses whose
 * key the unlock put in addressKeyMap.
 */
function builder({ published = {}, answers = {},
  mapped = ['me@example.com', 'second@example.org', 'first.last@proton.me', 'quiet@example.org'] } = {}) {
  const world = { lookups: [], cacheModes: [], modulus: 0, invalidated: [] };
  const addressKeyMap = Object.fromEntries(mapped.map((e) => [e, KEYS[e]]));
  const account = { id: 'acc1', addressKeyMap, decryptedKeys: Object.values(addressKeyMap) };
  const { _buildSendPackages } = sandbox(['_mailEncryptionKeys', '_buildSendPackages'], {
    request: async (accountId, method, path, opts) => {
      if (path === 'core/v4/keys') {
        world.lookups.push(opts.params.Email);
        world.cacheModes.push(opts.cache);
        // A listed answer goes back as it is, null included.
        if (Object.prototype.hasOwnProperty.call(answers, opts.params.Email.toLowerCase())) return answers[opts.params.Email.toLowerCase()];
        const key = published[opts.params.Email.toLowerCase()];
        return { Code: 1000, RecipientType: key ? 1 : 2, Keys: key ? [{ Flags: 3, PublicKey: key.toPublic().armor() }] : [] };
      }
      if (path === 'core/v4/auth/modulus') { world.modulus++; return { Modulus: 'm', ModulusID: 'mid' }; }
      throw new Error('unexpected request ' + path);
    },
    openpgp, ProtonBinary, ProtonPqc, ProtonSenderAlias,
    ProtonAuth: { buildEoAuthFromModulus: async () => ({ Version: 4, ModulusID: 'mid', Salt: 's', Verifier: 'v' }) },
    invalidateKeys: (id) => world.invalidated.push(id),
  }, { _lastBodyEncrypt: null });
  const build = (to, { sendOptions, attachments = [], own = OWN } = {}) => _buildSendPackages('acc1', account,
    to.map((Address) => ({ Address, Name: '' })), '<div>hello</div>', KEYS['me@example.com'], attachments, sendOptions, own);
  return { build, world };
}

const types = (packages) => packages.map((p) => p.Type + ':' + Object.keys(p.Addresses).join('|'));
const pkg = (packages, type) => packages.find((p) => p.Type === type);

async function sessionKey(b64, key) {
  const message = await openpgp.readMessage({ binaryMessage: ProtonBinary.base64ToUint8(b64) });
  const [sk] = await openpgp.decryptSessionKeys({ message, decryptionKeys: [key] });
  return sk;
}
const opens = (b64, key) => sessionKey(b64, key).then(() => true, () => false);

describe('a copy to one of the user\'s own addresses', () => {
  it('goes to an own +alias as Type 1, to a key packet the address\'s own key opens, without a key lookup', async () => {
    const { build, world } = builder();
    const packages = await build(['Me+Shop@example.com']);
    expect(types(packages)).toEqual(['1:Me+Shop@example.com']);
    const entry = pkg(packages, 1).Addresses['Me+Shop@example.com'];
    expect(Object.keys(entry).sort()).toEqual(['BodyKeyPacket', 'Signature', 'Type']);
    expect(entry.Type).toBe(1);
    expect(entry.Signature).toBe(1);
    // The key packet opens the body it came with, signed by the sender.
    const sk = await sessionKey(entry.BodyKeyPacket, KEYS['me@example.com']);
    const body = await openpgp.decrypt({
      message: await openpgp.readMessage({ binaryMessage: ProtonBinary.base64ToUint8(pkg(packages, 1).Body) }),
      sessionKeys: sk, verificationKeys: KEYS['me@example.com'].toPublic(), expectSigned: true,
    });
    expect(body.data).toBe('<div>hello</div>');
    expect(world.lookups).toEqual([]);
  });

  it('a second own address gets its own key, not the sender\'s', async () => {
    const { build } = builder();
    const packages = await build(['Second+list@example.org']);
    const kp = pkg(packages, 1).Addresses['Second+list@example.org'].BodyKeyPacket;
    expect(await opens(kp, KEYS['second@example.org'])).toBe(true);
    expect(await opens(kp, KEYS['me@example.com'])).toBe(false);
  });

  it('is recognised in any case and as any +alias, on every domain', async () => {
    const { build, world } = builder();
    for (const a of ['ME@EXAMPLE.COM', 'me+news@Example.Com', 'Me+a+b@example.com']) {
      const packages = await build([a]);
      expect(types(packages)).toEqual(['1:' + a]);
      expect(await opens(pkg(packages, 1).Addresses[a].BodyKeyPacket, KEYS['me@example.com'])).toBe(true);
    }
    expect(world.lookups).toEqual([]);
  });

  it('on Proton\'s own domains also with dots, underscores or hyphens taken out or added', async () => {
    const { build, world } = builder();
    for (const a of ['firstlast@proton.me', 'First_Last+news@Proton.Me', 'f.i.r.s.t-l.a.s.t@proton.me']) {
      const packages = await build([a]);
      expect(types(packages)).toEqual(['1:' + a]);
      expect(await opens(pkg(packages, 1).Addresses[a].BodyKeyPacket, KEYS['first.last@proton.me'])).toBe(true);
    }
    expect(world.lookups).toEqual([]);
  });

  it('on a custom domain a spelling with dots, underscores or hyphens is someone else: looked up, their key kept', async () => {
    // A colleague at the same domain publishes a key of their own: the mail
    // stays encrypted to it, and the user's key does not open it.
    const { build, world } = builder({ published: { 'm.e@example.com': KEYS['m.e@example.com'] } });
    const packages = await build(['m.e@example.com', 'm_e@example.com', 'm-e@example.com']);
    expect(types(packages)).toEqual(['1:m.e@example.com', '4:m_e@example.com|m-e@example.com']);
    const kp = pkg(packages, 1).Addresses['m.e@example.com'].BodyKeyPacket;
    expect(await opens(kp, KEYS['m.e@example.com'])).toBe(true);
    expect(await opens(kp, KEYS['me@example.com'])).toBe(false);
    expect(world.lookups).toEqual(['m.e@example.com', 'm_e@example.com', 'm-e@example.com']);
  });

  it('near misses are ordinary recipients, looked up as before', async () => {
    const { build, world } = builder();
    const near = ['mee@example.com', 'me@example.co', 'me@sub.example.com', '+me@example.com'];
    for (const a of near) expect(types(await build([a]))).toEqual(['4:' + a]);
    expect(world.lookups).toEqual(near);
  });

  it('an own address that does not receive mail is looked up like anyone else, as in Proton', async () => {
    const { build, world } = builder({ published: { 'quiet@example.org': KEYS['quiet@example.org'] } });
    const packages = await build(['quiet@example.org']);
    expect(world.lookups).toEqual(['quiet@example.org']);
    expect(types(packages)).toEqual(['1:quiet@example.org']);
  });

  it('carries attachment key packets the receiving address\'s key opens, and no other key', async () => {
    const { build } = builder({ published: { 'friend@example.net': KEYS['friend@example.net'] } });
    const att = { id: 'att-1', sessionKeyData: new Uint8Array(32).map((_, i) => i + 1), algorithm: 'aes256' };
    const packages = await build(['me+shop@example.com', 'second+files@example.org', 'friend@example.net'], { attachments: [att] });
    const entries = pkg(packages, 1).Addresses;
    // [recipient, the key that must open its packet, one that must not]
    for (const [address, right, wrong] of [
      ['me+shop@example.com', 'me@example.com', 'second@example.org'],
      ['second+files@example.org', 'second@example.org', 'me@example.com'],
      ['friend@example.net', 'friend@example.net', 'me@example.com'],
    ]) {
      const packet = entries[address].AttachmentKeyPackets['att-1'];
      const sk = await sessionKey(packet, KEYS[right]);
      expect(Array.from(sk.data), address).toEqual(Array.from(att.sessionKeyData));
      expect(await opens(packet, KEYS[wrong]), address).toBe(false);
    }
  });

  it('a send path that does not hand the account\'s addresses down is refused, not looked up', async () => {
    const { build, world } = builder();
    await expect(build(['me+shop@example.com'], { own: null })).rejects.toThrow('ownAddresses missing');
    expect(world.lookups).toEqual([]);
  });

  it('without an unlocked key for it, the send is refused, nothing is looked up, and the keys are re-read next time', async () => {
    const { build, world } = builder({ mapped: ['me@example.com'] });
    await expect(build(['second+x@example.org'])).rejects.toThrow('RECIPIENT_KEYS_UNREADABLE');
    expect(world.lookups).toEqual([]);
    expect(world.invalidated).toEqual(['acc1']);
  });
});

describe('outside recipients are unchanged', () => {
  it('reply-all: a Proton user keeps their key, an outside address stays Type 4, the own +alias joins Type 1', async () => {
    const { build, world } = builder({ published: { 'friend@example.net': KEYS['friend@example.net'] } });
    const packages = await build(['friend@example.net', 'me+shop@example.com', 'someone@example.net']);
    expect(types(packages)).toEqual(['1:friend@example.net|me+shop@example.com', '4:someone@example.net']);
    const friend = pkg(packages, 1).Addresses['friend@example.net'].BodyKeyPacket;
    expect(await opens(friend, KEYS['friend@example.net'])).toBe(true);
    expect(await opens(friend, KEYS['me@example.com'])).toBe(false);
    expect(pkg(packages, 4).Addresses).toEqual({ 'someone@example.net': { Type: 4, Signature: 0 } });
    expect(world.lookups).toEqual(['friend@example.net', 'someone@example.net']);
  });

  it('every recipient key lookup bypasses the browser cache (key-lookup-cache.test.js)', async () => {
    const { build, world } = builder({ published: { 'friend@example.net': KEYS['friend@example.net'] } });
    await build(['friend@example.net', 'someone@example.net']);
    expect(world.lookups).toEqual(['friend@example.net', 'someone@example.net']);
    expect(world.cacheModes).toEqual(['no-cache', 'no-cache']);
  });
});

describe('which published keys a mail may be encrypted to, as Proton\'s clients pick them', () => {
  // Proton's key flags: 1 not compromised, 2 not obsolete, 4 no encryption
  // for email, 8 no signature expected. An address with "No E2EE mail" has 4
  // on every key (WebClients keyFlags.ts).
  const pub = (email) => KEYS[email].toPublic().armor();
  const keysAnswer = (RecipientType, keys) => ({ Code: 1000, RecipientType, Keys: keys });

  it('an outside recipient (RecipientType 2) is external, even when keys come with the answer', async () => {
    const { build } = builder({ answers: { 'friend@example.net': keysAnswer(2, [{ Flags: 3, PublicKey: pub('friend@example.net') }]) } });
    expect(types(await build(['friend@example.net']))).toEqual(['4:friend@example.net']);
  });

  it('a Proton address with end-to-end encryption off for mail is sent to as an outside one, with a password as Encrypted-Outside', async () => {
    const answers = { 'friend@example.net': keysAnswer(1, [{ Flags: 15, PublicKey: pub('friend@example.net') }]) };
    expect(types(await builder({ answers }).build(['friend@example.net']))).toEqual(['4:friend@example.net']);
    const withPassword = await builder({ answers }).build(['friend@example.net'], { sendOptions: { eoPassword: 'correct horse' } });
    expect(types(withPassword)).toEqual(['2:friend@example.net']);
  });

  it('a key flagged "no encryption for email" is passed over for the next one', async () => {
    const { build } = builder({ answers: { 'friend@example.net': keysAnswer(1, [
      { Flags: 7, PublicKey: pub('quiet@example.org') }, { Flags: 3, PublicKey: pub('friend@example.net') }]) } });
    const packages = await build(['friend@example.net']);
    expect(types(packages)).toEqual(['1:friend@example.net']);
    const packet = pkg(packages, 1).Addresses['friend@example.net'].BodyKeyPacket;
    expect(await opens(packet, KEYS['friend@example.net'])).toBe(true);
    expect(await opens(packet, KEYS['quiet@example.org'])).toBe(false);
  });

  it('an obsolete key is never encrypted to: the next current one is used', async () => {
    const { build } = builder({ answers: { 'friend@example.net': keysAnswer(1, [
      { Flags: 1, PublicKey: pub('quiet@example.org') }, { Flags: 3, PublicKey: pub('friend@example.net') }]) } });
    const packet = pkg(await build(['friend@example.net']), 1).Addresses['friend@example.net'].BodyKeyPacket;
    expect(await opens(packet, KEYS['friend@example.net'])).toBe(true);
    expect(await opens(packet, KEYS['quiet@example.org'])).toBe(false);
  });

  it('a Proton address whose mail keys are all obsolete is refused, as Proton refuses it, never sent in clear', async () => {
    const { build } = builder({ answers: { 'friend@example.net': keysAnswer(1, [{ Flags: 1, PublicKey: pub('friend@example.net') }]) } });
    await expect(build(['friend@example.net'])).rejects.toThrow('RECIPIENT_ADDRESS_DISABLED');
  });

  // Proton reads a missing Flags as 0 (hasBit on undefined), so such a key is
  // obsolete there and not valid for sending: refused, as Proton refuses it.
  it('a key without Flags counts as obsolete, as in Proton: the send is refused, never sent in clear', async () => {
    const { build } = builder({ answers: { 'friend@example.net': keysAnswer(1, [{ PublicKey: pub('friend@example.net') }]) } });
    await expect(build(['friend@example.net'])).rejects.toThrow('RECIPIENT_ADDRESS_DISABLED');
  });

  // Type 4 carries the body key in clear: only Proton saying "no key" makes a
  // recipient external. An answer that is no object says nothing.
  it.each([['null', null], ['a string', 'oops'], ['a number', 0]])(
    'an answer that is no object (%s) is unknown: the send is refused, never sent as external', async (_, answer) => {
      const { build } = builder({ answers: { 'friend@example.net': answer } });
      await expect(build(['friend@example.net'])).rejects.toThrow('RECIPIENT_KEYS_UNAVAILABLE');
    });
});

describe('an Encrypted-Outside password and an expiry concern outside recipients only', () => {
  it('with a password the own +alias stays Type 1 and the outside recipient gets Type 2', async () => {
    const { build, world } = builder();
    const packages = await build(['me+shop@example.com', 'someone@example.net'], { sendOptions: { eoPassword: 'correct horse' } });
    expect(types(packages)).toEqual(['1:me+shop@example.com', '2:someone@example.net']);
    expect(world.modulus).toBe(1);
  });

  it('with a password and only own addresses there is no password package at all', async () => {
    const { build, world } = builder();
    const packages = await build(['me@example.com'], { sendOptions: { eoPassword: 'correct horse' } });
    expect(types(packages)).toEqual(['1:me@example.com']);
    expect(world.modulus).toBe(0);
  });

  it('expiry without a password: a copy to the own +alias is sent, as Type 1', async () => {
    const { build } = builder();
    expect(types(await build(['me+shop@example.com'], { sendOptions: { expiresIn: 3600 } }))).toEqual(['1:me+shop@example.com']);
  });

  it('expiry without a password and an outside recipient: still refused', async () => {
    const { build } = builder();
    await expect(build(['me+shop@example.com', 'someone@example.net'], { sendOptions: { expiresIn: 3600 } }))
      .rejects.toThrow('EXPIRY_REQUIRES_EO_PASSWORD');
  });
});

describe('every send path hands the account\'s addresses down', () => {
  const ADDRESSES = [MAIN];

  function caller(name) {
    const seen = [];
    const fns = sandbox([name], {
      ensureKeysUnlocked: async () => true,
      getAccount: () => ({ id: 'acc1', keysUnlocked: true, decryptedKeys: [{}], messages: [] }),
      getMessage: async () => ({ ID: 'p1', Subject: 'Hi', Sender: { Address: 'friend@example.net', Name: 'F' },
        ToList: [{ Address: 'me+shop@example.com' }], CCList: [], Body: 'x', Time: 1 }),
      decryptBody: async () => '<p>original</p>',
      _resolveSenderInfo: async () => ({
        fromAddr: { ID: 'main', Email: 'Me@example.com', DisplayName: 'Me' }, defaultAddr: { ID: 'main', DisplayName: 'Me' },
        senderPrivKey: {}, senderPubKey: {}, addresses: ADDRESSES,
      }),
      _escapeHtml: (s) => s,
      _reattachQuotedImages: async (accountId, html, original, attachments) => attachments,
      _encryptAndSend: async (...args) => { seen.push(args); },
      _sendWasImmediate: () => false,
      _flagParentAfterSend: async () => {},
      ProtonBinary,
      debugLog: () => {},
    });
    return { fn: fns[name], seen };
  }

  it('reply, reply-all, forward, a new mail and a calendar reply', async () => {
    const to = [{ address: 'me+shop@example.com' }];
    const reply = caller('sendReply');
    await reply.fn('acc1', 'p1', 'text', false, false, '', [], [], [], to, {});
    await reply.fn('acc1', 'p1', 'text', false, true, '', [], [], [], to, {});
    const forward = caller('forwardMessage');
    await forward.fn('acc1', 'p1', to, 'text', false, '', [], [], [], {});
    const compose = caller('sendNewMessage');
    await compose.fn('acc1', { to, subject: 's', body: 'b' });
    const rsvp = caller('sendCalendarRsvp');
    await rsvp.fn('acc1', 'me+shop@example.com', 'Accepted', '<p>yes</p>', 'BEGIN:VCALENDAR', '', null);
    const tenth = [reply.seen[0], reply.seen[1], forward.seen[0], compose.seen[0], rsvp.seen[0]].map((args) => args[9]);
    expect(tenth.every((a) => a === ADDRESSES)).toBe(true);
  });

  it('to the first package build and to the rebuild after a 2001', async () => {
    const seen = [];
    let sends = 0;
    const { _encryptAndSend } = sandbox(['_encryptAndSend'], {
      openpgp,
      _guardSendOptions: () => {},
      request: async (accountId, method, path) => {
        if (method === 'POST' && path === 'mail/v4/messages') return { Message: { ID: 'd1' } };
        if (path === 'mail/v4/messages/d1' && sends++ === 0) { const e = new Error('signature'); e.code = 2001; throw e; }
        return {};
      },
      _uploadAttachment: async () => ({}),
      _buildSendPackages: async (...args) => { seen.push(args[7]); return []; },
      _recordSendDiag: () => {},
      ProtonDiag: { record: () => {} },
      SEND_RETRY_SIGNATURE_MAX: 3,
      debugLog: () => {},
      setTimeout: (f) => f(),
    });
    const key = KEYS['me@example.com'];
    await _encryptAndSend('acc1', { id: 'acc1' }, { Message: {} }, [], '<p>x</p>', key, key.toPublic(), [], {}, ADDRESSES);
    expect(seen).toEqual([ADDRESSES, ADDRESSES]);
  });
});
