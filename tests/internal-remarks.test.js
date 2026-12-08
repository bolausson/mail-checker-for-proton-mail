/**
 * The published source says what the code does and why, without remarks only
 * this project's private notes could explain: the number of an item in its
 * private tracker (MC- and three digits), or who decided, asked for or
 * reported a change and when ("owner, <date>", "settled ..., <date>",
 * "reported <date>", "owner report"). Such remarks reached the public source
 * once; the sentences read complete without them.
 *
 * The paths are the ones the public source snapshot takes from this
 * repository, every text file among them. Third-party code and licence texts
 * are left as their authors wrote them, and package-lock.json is generated.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, basename } from 'path';

const ROOT = join(__dirname, '..');
const PUBLIC = ['.gitattributes', '.gitignore', 'README.md', 'LICENSE.md', 'manifest.json', 'package.json',
  'eslint.config.js', 'background', 'popup', 'options', 'captcha', 'fido2', 'offscreen', 'preview', 'icons', 'lib',
  'tests', 'docs/permissions.md', 'scripts/build-chrome.js', 'scripts/build-windows-zones.js', 'scripts/lint-amo.sh'];
const TEXT = /\.(js|mjs|html|css|md|json|sh)$|^\.git(ignore|attributes)$/;
const THIRD_PARTY = /\.min\.js$|[\\/]licenses[\\/]/;
const SELF = basename(__filename);

function files(p) {
  const abs = join(ROOT, p);
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs).flatMap((name) => files(join(p, name)));
}
const SOURCES = PUBLIC.flatMap(files)
  .filter((f) => TEXT.test(basename(f)) && !THIRD_PARTY.test(f) && basename(f) !== SELF)
  .map((f) => ({ file: relative(ROOT, f).replace(/\\/g, '/'), text: readFileSync(f, 'utf-8') }));

/** Lines where a pattern matches, also across a line break: each line is read
 *  joined with the next, the next one's comment leader dropped. */
function offenders(...res) {
  const found = [];
  for (const { file, text } of SOURCES) {
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      const next = (lines[i + 1] || '').replace(/^\s*(?:\/\/+|\*(?!\/)|#)?\s*/, '');
      if (res.some((re) => re.test(line) || re.test(line + ' ' + next))) {
        found.push(file + ':' + (i + 1) + ': ' + line.trim().slice(0, 100));
      }
    });
  }
  return found;
}

describe('remarks that only the private notes could explain', () => {
  it('reads every text file the snapshot publishes', () => {
    expect(SOURCES.length).toBeGreaterThan(150);
    for (const f of ['.gitignore', '.gitattributes', 'LICENSE.md', 'README.md', 'lib/THIRD-PARTY-NOTICES.md',
      'background/background.js', 'popup/popup.js', 'captcha/captcha-inject.js', 'scripts/build-chrome.js',
      'scripts/build-windows-zones.js', 'tests/scribe.test.js']) {
      expect(SOURCES.some((s) => s.file === f), f).toBe(true);
    }
  });

  it('names no private tracker item', () => {
    expect(offenders(/\bMC-\d{3}\b/)).toEqual([]);
  });

  it('says nowhere who decided, asked for or reported a change, or when', () => {
    // A decider, a decision or a report with a date close by, and the owner's
    // words. The calendar's owner fields (an Owner.Email compared with a
    // member's) are code, not remarks, and carry no date.
    // A dot followed by a digit (a version, 2.1.2) does not end the sentence.
    expect(offenders(
      /\b(?:owner|user|decision|decided|settled|agreed|reported)\b(?:[^.;\n]|\.(?=\d)){0,25}\b20\d\d-\d\d-\d\d\b/i,
      /\b20\d\d-\d\d-\d\d\b[^.;\n]{0,25}\b(?:owner|decision|decided|settled|agreed|reported)\b/i,
      /\breport\b(?:[^.;\n]|\.(?=\d)){0,25}\b20\d\d-\d\d-\d\d\b/i,
      /\bowner(?:['’]s)? (?:report\w*|confirm\w*|ask\w*|decid\w*|sa(?:id|ys))\b/i,
    )).toEqual([]);
  });
});
