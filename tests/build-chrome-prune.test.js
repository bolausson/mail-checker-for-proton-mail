/**
 * The Chrome build keeps only the current CRX, and newer ones, in the repo folder.
 *
 * The folder had collected every release's package since 1.12.8; all of them
 * are on GitHub releases and in the stores, so the build now removes the CRX
 * files of earlier versions it made (owner, 2026-12-05). It touches only the
 * names it writes (mcpm-<version>-chrome.crx), never anything else, and never
 * a newer package: one kept for a release retry must survive a build of an
 * older checkout.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readdirSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { pruneOldCrx, placeCrx } = require('../scripts/build-chrome.js');

let dir = null;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

describe('pruning old Chrome packages', () => {
  it('removes the earlier versions\' CRX files and keeps the current one', () => {
    dir = mkdtempSync(join(tmpdir(), 'mcpm-prune-'));
    for (const name of ['mcpm-2.1.1-chrome.crx', 'mcpm-1.12.8-chrome.crx', 'mcpm-2.1.2-chrome.crx']) writeFileSync(join(dir, name), 'x');
    expect(pruneOldCrx(dir, 'mcpm-2.1.2-chrome.crx').sort()).toEqual(['mcpm-1.12.8-chrome.crx', 'mcpm-2.1.1-chrome.crx']);
    expect(readdirSync(dir)).toEqual(['mcpm-2.1.2-chrome.crx']);
  });

  it('keeps newer packages: a build of an older checkout leaves a release retry\'s CRX alone', () => {
    dir = mkdtempSync(join(tmpdir(), 'mcpm-prune-'));
    const newer = ['mcpm-2.1.3-chrome.crx', 'mcpm-2.2.0-chrome.crx', 'mcpm-3.0.0-chrome.crx', 'mcpm-2.1.10-chrome.crx'];
    for (const name of [...newer, 'mcpm-2.1.2-chrome.crx', 'mcpm-2.1.1-chrome.crx', 'mcpm-1.99.99-chrome.crx']) writeFileSync(join(dir, name), 'x');
    expect(pruneOldCrx(dir, 'mcpm-2.1.2-chrome.crx').sort()).toEqual(['mcpm-1.99.99-chrome.crx', 'mcpm-2.1.1-chrome.crx']);
    expect(readdirSync(dir).sort()).toEqual([...newer, 'mcpm-2.1.2-chrome.crx'].sort());
  });

  it('leaves every other file alone, signed Firefox packages and look-alikes included', () => {
    dir = mkdtempSync(join(tmpdir(), 'mcpm-prune-'));
    const others = ['mcpm-2.1.1-firefox-signed.xpi', 'mcpm-2.1.2-chrome.crx.bak', 'other-1.0.0-chrome.crx', 'mcpm-beta-chrome.crx', 'package.json'];
    for (const name of [...others, 'mcpm-2.1.2-chrome.crx']) writeFileSync(join(dir, name), 'x');
    expect(pruneOldCrx(dir, 'mcpm-2.1.2-chrome.crx')).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual([...others, 'mcpm-2.1.2-chrome.crx'].sort());
  });
});

describe('placing the signed package', () => {
  it('moves the CRX Chrome produced to its final name and prunes the older ones', () => {
    dir = mkdtempSync(join(tmpdir(), 'mcpm-place-'));
    const produced = join(dir, 'chrome.crx');
    writeFileSync(produced, 'new package');
    for (const name of ['mcpm-2.1.1-chrome.crx', 'mcpm-2.1.4-chrome.crx']) writeFileSync(join(dir, name), 'x');
    writeFileSync(join(dir, 'mcpm-2.1.3-chrome.crx'), 'an earlier build of the same version');
    const out = placeCrx(produced, '2.1.3', dir);
    expect(out).toBe(join(dir, 'mcpm-2.1.3-chrome.crx'));
    expect(readFileSync(out, 'utf-8')).toBe('new package');
    expect(readdirSync(dir).sort()).toEqual(['mcpm-2.1.3-chrome.crx', 'mcpm-2.1.4-chrome.crx']);
  });

  it('the build signs through placeCrx, so the pruning runs on every signed build', () => {
    const src = readFileSync(join(__dirname, '..', 'scripts', 'build-chrome.js'), 'utf-8');
    const sign = src.slice(src.indexOf('function signCrx('), src.indexOf('function placeCrx('));
    expect(sign).toMatch(/return placeCrx\(producedCrx, version, PROJECT_ROOT\);/);
  });
});
