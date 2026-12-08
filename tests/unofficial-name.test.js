/**
 * "(unofficial)" next to the name.
 *
 * Proton's support, after checking with their legal team, recommended that an
 * app that is not Proton's add "(unofficial)" next to its name. It belongs to
 * the name wherever the name stands as a title: the extension name the
 * browsers and the stores show, the toolbar button's own title, the name
 * Firefox offers for mailto: links, the popup header and the settings page.
 * Running text and status lines ("Mail Checker for Proton Mail: not logged
 * in", the legal notice) keep the plain name. Like the name, it is English in
 * every language.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JSDOM } from 'jsdom';

const ROOT = join(__dirname, '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf-8');
const NAME = 'Mail Checker for Proton Mail (unofficial)';

let strings;

beforeAll(() => {
  const code = read('lib/i18n.js').replace('return { setLanguage', 'return { _strings, setLanguage');
  const win = {};
  strings = new Function('window', 'self', code + '; return window.ProtonI18n || self.ProtonI18n || ProtonI18n;')(win, win)._strings;
});

describe('the name the browsers and the stores show', () => {
  const manifest = JSON.parse(read('manifest.json'));

  it('is the extension name (CWS takes its title from it)', () => {
    expect(manifest.name).toBe(NAME);
  });

  it('is the toolbar button\'s title before the background sets one', () => {
    expect(manifest.action.default_title).toBe(NAME);
  });

  it('is what Firefox offers for mailto: links', () => {
    expect(manifest.protocol_handlers.map((h) => h.name)).toEqual([NAME]);
  });

  it('is the toolbar button\'s resting title in every language, and only that title', () => {
    for (const [lang, table] of Object.entries(strings)) {
      expect(table.badgeDefaultTitle, lang).toBe(NAME);
      // The status titles are lines of text about the extension, not its name.
      for (const key of ['badgeLoggedOutTitle', 'badgeErrorTitle', 'badgeDndTitle']) {
        expect(table[key], lang + ' ' + key).not.toContain('(unofficial)');
      }
    }
  });

  it('is the title of the page that takes a mailto: link', () => {
    expect(new JSDOM(read('popup/mailto.html')).window.document.title).toBe(NAME);
  });
});

describe('the pages show it under the name', () => {
  it('in the popup header, right under the title, outside the translated text', () => {
    const doc = new JSDOM(read('popup/popup.html')).window.document;
    const title = doc.querySelector('.header .header-title');
    const note = title.nextElementSibling;
    expect(title.getAttribute('data-i18n')).toBe('protonMail');
    expect(title.textContent).toBe('Mail Checker for Proton Mail');
    expect(note.className).toBe('header-unofficial');
    expect(note.textContent).toBe('(unofficial)');
    expect(note.hasAttribute('data-i18n')).toBe(false);
    expect(title.parentElement.className).toBe('header-brand');
  });

  it('on the settings page, right under its title', () => {
    const doc = new JSDOM(read('options/options.html')).window.document;
    const h1 = doc.querySelector('h1');
    expect(h1.getAttribute('data-i18n')).toBe('settingsTitle');
    expect(h1.textContent).toBe(strings.en.settingsTitle);
    expect(h1.nextElementSibling.className).toBe('app-unofficial');
    expect(h1.nextElementSibling.textContent).toBe('(unofficial)');
  });

  // Four languages once translated the name itself (Romanian, Greek, Croatian,
  // Lithuanian, the last as 'Mail checker "Proton Mail"'), so the note stood
  // next to something that was not the name.
  it('the popup\'s title is the name itself in every language', () => {
    for (const [lang, table] of Object.entries(strings)) {
      expect(table.protonMail, lang).toBe('Mail Checker for Proton Mail');
    }
  });

  it('the settings title holds the name itself in every language', () => {
    for (const [lang, table] of Object.entries(strings)) {
      expect(table.settingsTitle, lang).toContain('Mail Checker for Proton Mail');
    }
  });
});
