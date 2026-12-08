/**
 * The own address a received mail was delivered to, by its AddressID.
 *
 * Reply all leaves out the address the mail was delivered to, as Proton's
 * reply-all does (WebClients mail-message messageDraft.ts), also when that
 * address cannot send (a free plan's pm.me address) and so is missing from
 * getAddresses(), the list the From pickers use. Only then the popup asks
 * for it (GET_ADDRESS_EMAIL), and getAddressEmailById looks the ID up in the
 * full address list: the session copy of core/v4/addresses when it is fresh
 * and knows the ID, else the API. Opening a message asks for nothing more.
 * The popup side is covered in reply-all-own-addresses.test.js.
 *
 * House style: the function under test is lifted out of accounts.js by name
 * and run with its dependencies injected. Made-up addresses only.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ACCOUNTS = readFileSync(join(__dirname, '..', 'background', 'accounts.js'), 'utf-8');

function lift(name) {
  const m = new RegExp('(async )?function ' + name + '\\(').exec(ACCOUNTS);
  if (!m) throw new Error('function not found in accounts.js: ' + name);
  let paren = 0;
  let close = -1;
  for (let i = m.index + m[0].length - 1; i < ACCOUNTS.length; i++) {
    if (ACCOUNTS[i] === '(') paren++;
    else if (ACCOUNTS[i] === ')') { paren--; if (paren === 0) { close = i; break; } }
  }
  let depth = 0;
  for (let i = ACCOUNTS.indexOf('{', close); i < ACCOUNTS.length; i++) {
    if (ACCOUNTS[i] === '{') depth++;
    else if (ACCOUNTS[i] === '}') { depth--; if (depth === 0) return ACCOUNTS.slice(m.index, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

const ALL = [
  { ID: 'main', Email: 'robin@example.com', Status: 1, Send: 1, Receive: 1 },
  { ID: 'free', Email: 'robin@example.net', Status: 1, Send: 0, Receive: 1 },
  { ID: 'off', Email: 'robin.old@example.org', Status: 0, Send: 0, Receive: 0 },
];

function setup({ cached = ALL, api = ALL } = {}) {
  const calls = [];
  const env = {
    getAccount: (id) => (id === 'acc1' ? { id: 'acc1', uid: 'u1' } : null),
    _readBootstrap: async () => (cached ? { addrResult: { Addresses: cached } } : null),
    request: async (accountId, method, path) => { calls.push(method + ' ' + path); return { Addresses: api }; },
  };
  const fn = new Function('__env', 'const { ' + Object.keys(env).join(', ') + ' } = __env;\n'
    + lift('getAddressEmailById') + '\nreturn getAddressEmailById;')(env);
  return { getAddressEmailById: fn, calls };
}

describe('getAddressEmailById', () => {
  it('finds an address that cannot send in the fresh session copy, without asking the API', async () => {
    const { getAddressEmailById, calls } = setup();
    expect(await getAddressEmailById('acc1', 'free')).toBe('robin@example.net');
    expect(calls).toEqual([]);
  });

  it('asks the API when there is no fresh copy', async () => {
    const { getAddressEmailById, calls } = setup({ cached: null });
    expect(await getAddressEmailById('acc1', 'free')).toBe('robin@example.net');
    expect(calls).toEqual(['GET core/v4/addresses']);
  });

  it('asks the API when the copy does not know the ID (an address added since)', async () => {
    const { getAddressEmailById, calls } = setup({ cached: ALL.slice(0, 1) });
    expect(await getAddressEmailById('acc1', 'off')).toBe('robin.old@example.org');
    expect(calls).toEqual(['GET core/v4/addresses']);
  });

  const BG = readFileSync(join(__dirname, '..', 'background', 'background.js'), 'utf-8');
  const handler = (type) => {
    const start = BG.indexOf("case '" + type + "':");
    expect(start, type).toBeGreaterThan(-1);
    return BG.slice(start, BG.indexOf('case ', start + 10));
  };

  it('GET_ADDRESS_EMAIL answers with it, for the ID asked', () => {
    const h = handler('GET_ADDRESS_EMAIL');
    expect(h).toMatch(/getAddressEmailById\(message\.accountId, message\.addressId\)/);
    expect(h).toMatch(/sendResponse\(\{ email \}\)/);
  });

  it('opening a message does not wait for it: GET_MESSAGE looks no address up', () => {
    expect(handler('GET_MESSAGE')).not.toMatch(/getAddressEmailById|core\/v4\/addresses|deliveredTo/);
  });

  it('answers empty for an unknown ID, a missing ID or an unknown account', async () => {
    const { getAddressEmailById, calls } = setup();
    expect(await getAddressEmailById('acc1', 'nope')).toBe('');
    expect(await getAddressEmailById('acc1', '')).toBe('');
    expect(await getAddressEmailById('acc2', 'free')).toBe('');
    expect(calls).toEqual(['GET core/v4/addresses']);
  });
});
