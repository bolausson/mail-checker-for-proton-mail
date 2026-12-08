/**
 * Proton's session limit (Code 10406) at sign-in, where the user sees it.
 *
 * The background turns the code into SESSION_LIMIT_REACHED and never passes
 * Proton's text on (tests/error-handling.test.js, tests/captcha-flow.test.js).
 * Here: the popup shows our own translated message for the code word on every
 * sign-in form, and the security-key page on account.proton.me, which has no
 * translations of its own, shows the text the background already translated
 * and ends the attempt there with Close only (the CAPTCHA page, which has no
 * buttons, stops offering its puzzle; tests/captcha-flow.test.js).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf-8');
const POPUP = read('popup/popup.js');
const FIDO2 = read('fido2/fido2-inject.js');

function lift(src, name) {
  let start = src.indexOf('function ' + name + '(');
  if (start === -1) throw new Error('not found: ' + name);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  let i = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces reading ' + name);
}

describe('the popup', () => {
  const I18n = new Function(read('lib/i18n.js') + '\nreturn ProtonI18n;')();
  const localize = new Function('ProtonI18n', lift(POPUP, '_localizeError') + '\nreturn _localizeError;')(I18n);

  it('shows our own message for the code word, in the chosen language', () => {
    I18n.setLanguage('de');
    const text = localize('SESSION_LIMIT_REACHED');
    expect(text).toBe(I18n.t('sessionLimitReached'));
    expect(text).not.toBe('sessionLimitReached');
    I18n.setLanguage('en');
    expect(localize('SESSION_LIMIT_REACHED')).not.toBe(text);
  });

  it('still translates PREMIUM_REQUIRED and passes any other text through', () => {
    I18n.setLanguage('en');
    expect(localize('PREMIUM_REQUIRED')).toBe(I18n.t('premiumRequired'));
    expect(localize('Incorrect login credentials')).toBe('Incorrect login credentials');
  });

  it('every sign-in form shows its error through _localizeError', () => {
    // The add-account (and re-login) form, the 2FA form, the mailbox-password form.
    expect(POPUP.match(/_localizeError\(result\.error\)/g)).toHaveLength(3);
  });
});

describe('the security-key page', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function statusAfter(completeReply) {
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>',
      { url: 'https://account.proton.me/login#ext-fido2', runScripts: 'outside-only' });
    const w = dom.window;
    const b64 = (s) => Buffer.from(s).toString('base64');
    w.browser = {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === 'GET_FIDO2_OPTIONS') {
            return { AuthenticationOptions: { publicKey: { challenge: [1, 2, 3], rpId: 'proton.me', allowCredentials: [] } } };
          }
          if (m.type === 'FIDO2_PAGE_WEBAUTHN') {
            return { rawIdB64: b64('id'), clientDataJSONB64: b64('{}'), authenticatorDataB64: b64('a'), signatureB64: b64('s') };
          }
          if (m.type === 'FIDO2_COMPLETE') return completeReply;
          return undefined;
        },
      },
    };
    // As at document_start: no <body> yet; the page takeover runs when it appears.
    w.document.documentElement.removeChild(w.document.body);
    w.eval(FIDO2);
    w.document.documentElement.appendChild(w.document.createElement('body'));
    for (let i = 0; i < 6; i++) await tick();
    const status = w.document.getElementById('status');
    const text = status ? status.textContent : null;
    const shown = (id) => { const el = w.document.getElementById(id); return !!el && !el.classList.contains('hidden'); };
    const buttons = { retry: shown('btn-retry'), close: shown('btn-close') };
    w.close();
    return { text, buttons };
  }

  it('shows the text the background translated, as it is', async () => {
    expect((await statusAfter({ error: 'SESSION_LIMIT_REACHED', errorText: 'Made-up translated text' })).text)
      .toBe('Made-up translated text');
  });

  it('offers only Close after a session limit: the user signs in again from the extension', async () => {
    // The background has dropped the pending sign-in (_fido2ErrorReply,
    // tests/captcha-flow.test.js), so there is nothing to retry.
    const { buttons } = await statusAfter({ error: 'SESSION_LIMIT_REACHED', errorText: 'Made-up translated text' });
    expect(buttons).toEqual({ retry: false, close: true });
  });

  it('offers only Close after the Pro check, which leaves no challenge to retry', async () => {
    const after = await statusAfter({ error: 'PREMIUM_REQUIRED', errorText: 'Made-up premium text' });
    expect(after.text).toBe('Made-up premium text');
    expect(after.buttons).toEqual({ retry: false, close: true });
  });

  it('keeps its own prefix (English here: no texts arrived) and Try again for any other failure', async () => {
    const after = await statusAfter({ error: 'Incorrect code' });
    expect(after.text).toBe('Security key verification failed: Incorrect code');
    expect(after.buttons).toEqual({ retry: true, close: true });
  });
});
