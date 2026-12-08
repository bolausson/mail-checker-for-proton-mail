#!/usr/bin/env node
/**
 * Build background/calendar-tz-data.js: time zone names found in
 * invitations, mapped to IANA zones that Proton's calendar API accepts. The
 * API refuses any other name ("Invalid event data (Invalid timezone)",
 * measured 2026-11-09), and it accepts only a curated list.
 *
 *   node scripts/build-windows-zones.js <windowsZones.xml> <allowed.json> [<backward>] [--list-date=YYYY-MM-DD]
 *
 * <windowsZones.xml>: common/supplemental/windowsZones.xml of the Unicode
 *   CLDR (https://github.com/unicode-org/cldr), Unicode License V3
 *   (lib/licenses/Unicode-3.0.txt).
 * <allowed.json>: the Timezones array of Proton's GET calendar/v1/timezones,
 *   read with any signed-in account; --list-date says when (for the header).
 * <backward>: optional, the tzdata "backward" file (public domain,
 *   https://github.com/eggert/tz): old and alias names such as US/Eastern.
 *
 * Two tables:
 *  - windows: a Windows zone name (what Outlook, Exchange and Teams write)
 *    or its display name ("(UTC+01:00) Amsterdam, Berlin, ..."), lower case
 *    without dots, to accepted zones with the same rules as CLDR's preferred
 *    zone for it (territory 001).
 *  - iana: an IANA zone or alias the API does not list (Asia/Singapore,
 *    US/Eastern, GMT) to accepted zones with the same rules.
 * "Same rules" is checked, not assumed: every pick must have the same UTC
 * offset as its reference at 00:00 and 12:00 UTC on every day of 2026-2029
 * (Node's Intl time zone data). CLDR's grouping is only where candidates
 * come from (it still files Antarctica/Vostok, Antarctica/Casey and
 * America/Scoresbysund under zones whose rules they no longer share). A name
 * with no checked pick takes any accepted zone with the same rules, from its
 * own area first. ProtonCalendarTZ checks every pick against the server's
 * live list again at run time.
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const listDate = (args.find((a) => a.startsWith('--list-date=')) || '').slice('--list-date='.length);
const [xmlPath, allowedPath, backwardPath] = args.filter((a) => !a.startsWith('--'));
if (!xmlPath || !allowedPath) {
  console.error('usage: node scripts/build-windows-zones.js <windowsZones.xml> <allowed.json> [<backward>] [--list-date=YYYY-MM-DD]');
  process.exit(2);
}
if (listDate && !/^\d{4}-\d{2}-\d{2}$/.test(listDate)) throw new Error('--list-date must be YYYY-MM-DD');
const xml = fs.readFileSync(xmlPath, 'utf8');
const allowed = new Set(JSON.parse(fs.readFileSync(allowedPath, 'utf8')));
if (allowed.size < 100) throw new Error('the allowed list looks wrong: ' + allowed.size + ' zones');

// tzdata renames: either spelling may be the one the API accepts. Must match
// ProtonCalendarTZ's RENAMES.
const RENAMES = [
  ['Asia/Calcutta', 'Asia/Kolkata'], ['Asia/Katmandu', 'Asia/Kathmandu'], ['Asia/Rangoon', 'Asia/Yangon'],
  ['Asia/Saigon', 'Asia/Ho_Chi_Minh'], ['Europe/Kiev', 'Europe/Kyiv'], ['America/Godthab', 'America/Nuuk'],
  ['Pacific/Truk', 'Pacific/Chuuk'], ['Pacific/Ponape', 'Pacific/Pohnpei'], ['Pacific/Enderbury', 'Pacific/Kanton'],
  ['Atlantic/Faeroe', 'Atlantic/Faroe'], ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
  ['America/Indianapolis', 'America/Indiana/Indianapolis'], ['America/Louisville', 'America/Kentucky/Louisville'],
  ['America/Coral_Harbour', 'America/Atikokan'], ['Asia/Dacca', 'Asia/Dhaka'], ['Asia/Thimbu', 'Asia/Thimphu'],
  ['Asia/Ulan_Bator', 'Asia/Ulaanbaatar'], ['Asia/Macao', 'Asia/Macau'], ['Asia/Ujung_Pandang', 'Asia/Makassar'],
  ['Africa/Asmera', 'Africa/Asmara'], ['Europe/Istanbul', 'Asia/Istanbul'], ['America/Montreal', 'America/Toronto'],
  ['Etc/UTC', 'UTC'], ['Etc/GMT', 'UTC'], ['GMT', 'UTC'],
];
const partners = new Map();
for (const [a, b] of RENAMES) {
  partners.set(a, (partners.get(a) || []).concat(b));
  partners.set(b, (partners.get(b) || []).concat(a));
}

// Names tzdata keeps outside "backward" (etcetera, the old POSIX-style US
// zones), as [target, alias] like a Link line.
const EXTRA_LINKS = [
  ['Etc/GMT', 'GMT'], ['Etc/GMT', 'Greenwich'], ['Etc/UTC', 'UCT'], ['Etc/UTC', 'Universal'], ['Etc/UTC', 'Zulu'],
  ['America/New_York', 'EST5EDT'], ['America/Chicago', 'CST6CDT'], ['America/Denver', 'MST7MDT'],
  ['America/Los_Angeles', 'PST8PDT'], ['America/Panama', 'EST'], ['America/Phoenix', 'MST'], ['Pacific/Honolulu', 'HST'],
];

// ---- Rules: a zone's offset on 2026-01-01 and every change over 2026-2029,
// each pinned to the hour (Cuba changes on the US days, at another hour). ----
const HOUR = 3600 * 1000;
const START = Date.UTC(2026, 0, 1, 12);
const END = Date.UTC(2030, 0, 1, 12);
const signatures = new Map();
function signature(zone) {
  if (!zone) return null;
  if (signatures.has(zone)) return signatures.get(zone);
  let sig = null;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    const offset = (t) => {
      const p = {};
      for (const x of fmt.formatToParts(new Date(t))) p[x.type] = x.value;
      return Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second) - t;
    };
    const parts = [String(offset(START))];
    let prev = offset(START);
    for (let day = START + 24 * HOUR; day <= END; day += 24 * HOUR) {
      const now = offset(day);
      if (now === prev) continue;
      // The change happened in the 24 hours before `day`: find its hour.
      let at = day - 24 * HOUR;
      for (let h = at + HOUR; h <= day; h += HOUR) { if (offset(h) !== prev) { at = h; break; } }
      parts.push(at + ':' + now);
      prev = now;
    }
    sig = parts.join(',');
  } catch (e) { /* unknown to this Node */ }
  signatures.set(zone, sig);
  return sig;
}
const sameRules = (a, b) => !!signature(a) && signature(a) === signature(b);
const area = (z) => (z.includes('/') ? z.split('/')[0] : '');
/** Accepted zones with exactly the rules of `ref`, its own area first. */
function lookalikes(ref) {
  if (!signature(ref)) return [];
  return [...allowed].filter((z) => sameRules(z, ref))
    .sort((a, b) => (area(b) === area(ref)) - (area(a) === area(ref)) || (a < b ? -1 : a > b ? 1 : 0));
}

// Same normalisation as ProtonCalendarTZ._key.
const key = (s) => String(s).toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
const stripOffset = (s) => String(s).replace(/^\((?:UTC|GMT)[^)]*\)\s*/i, '');
const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const zones = new Map(); // Windows name -> { display, preferred: [], others: [] }
let comment = null;
for (const line of xml.split(/\r?\n/)) {
  const c = line.match(/<!--\s*(.*?)\s*-->/);
  if (c) { comment = unxml(c[1]); continue; }
  const m = line.match(/<mapZone other="([^"]+)" territory="([^"]+)" type="([^"]+)"\s*\/>/);
  if (!m) continue;
  const [, other, territory, type] = m.map((x) => unxml(x));
  if (!zones.has(other)) zones.set(other, { display: comment, preferred: [], others: [] });
  const z = zones.get(other);
  (territory === '001' ? z.preferred : z.others).push(...type.split(/\s+/).filter(Boolean));
}
if (zones.size < 100) throw new Error('parsed only ' + zones.size + ' Windows zones');

const accepted = (zone) => [zone, ...(partners.get(zone) || [])].filter((z) => allowed.has(z));
const dropped = [];

/** Up to 3 accepted picks for `ref` among `candidates`, rules checked; else lookalikes. */
function picksFor(ref, candidates, label) {
  const list = [];
  for (const zone of candidates) {
    for (const cand of accepted(zone)) {
      if (list.includes(cand)) continue;
      if (signature(ref) && !sameRules(cand, ref)) { dropped.push(label + ': ' + cand); continue; }
      list.push(cand);
    }
  }
  if (!list.length) list.push(...lookalikes(ref));
  return list.slice(0, 3);
}

// tzdata links: an alias name -> the zone it stands for, and back. A line
// may name the zone the alias really means after "#=" (Link Africa/Abidjan
// Iceland #= Atlantic/Reykjavik): that one is taken.
const linkTarget = new Map();
const linkAliases = new Map();
const addLink = (target, name) => {
  linkTarget.set(name, target);
  linkAliases.set(target, (linkAliases.get(target) || []).concat(name));
};
if (backwardPath) {
  for (const line of fs.readFileSync(backwardPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^Link\s+(\S+)\s+(\S+)(?:\s+#=\s*(\S+))?/);
    if (m) addLink(m[3] || m[1], m[2]);
  }
}
for (const [target, name] of EXTRA_LINKS) if (!linkTarget.has(name)) addLink(target, name);

// The CLDR group (all of its zones) each zone belongs to.
const groupOf = new Map();
for (const z of zones.values()) for (const zone of [...z.preferred, ...z.others]) if (!groupOf.has(zone)) groupOf.set(zone, [...z.preferred, ...z.others]);

// IANA names the API does not list: candidates from the name itself or its
// rename, its link target, its aliases, then its CLDR group; rules checked
// against the name (or, for a name this Node does not know, its target).
const iana = {};
const names = [...new Set([...groupOf.keys(), ...linkTarget.keys(), ...linkAliases.keys()])].sort();
// Zones first, then each alias after the name it links to (by link depth:
// Australia/ACT links to Australia/Canberra, itself an alias), so that an
// alias takes its zone's picks (Singapore and Asia/Singapore alike).
const depthOf = (n, seen = new Set()) => (linkTarget.has(n) && !seen.has(n) ? 1 + depthOf(linkTarget.get(n), seen.add(n)) : 0);
const ordered = names.slice().sort((a, b) => depthOf(a) - depthOf(b) || (a < b ? -1 : a > b ? 1 : 0));
for (const name of ordered) {
  if (allowed.has(name)) continue;
  const target = linkTarget.get(name);
  const aliases = linkAliases.get(name) || [];
  const ref = signature(name) ? name : (signature(target) ? target : null);
  if (!ref) continue;
  // CLDR files some zones under an old spelling (America/Indianapolis), so the
  // groups of the target and of the aliases count too.
  const groups = [name, target, ...aliases].flatMap((z) => (z && groupOf.get(z)) || []);
  const candidates = [name, ...((target && iana[target]) || []), target, ...aliases, ...groups].filter(Boolean);
  const list = picksFor(ref, candidates, name);
  if (list.length) iana[name] = list;
}

// Windows zones: CLDR's preferred zone first, through its own accepted
// spelling or alias when the API does not list it (Singapore Standard Time:
// Asia/Kuala_Lumpur before Asia/Brunei), then the zones of its countries.
const windows = {};
const unresolved = [];
for (const [other, z] of zones) {
  const all = [...z.preferred, ...z.others];
  const ref = all.find((zone) => signature(zone)) || null;
  const preferredPicks = z.preferred.flatMap((zone) => iana[zone] || []);
  const picked = picksFor(ref, [...preferredPicks, ...all], other);
  // Nothing the API accepts today: keep CLDR's own zone, in case it does later.
  if (!picked.length) { picked.push(z.preferred[0] || z.others[0]); unresolved.push(other); }
  for (const k of [key(other), z.display ? key(stripOffset(z.display)) : null]) {
    if (k && !windows[k]) windows[k] = picked;
  }
}

const sort = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const block = (o) => JSON.stringify(sort(o), null, 2).replace(/\n/g, '\n  ');
const out = `/**
 * Generated by scripts/build-windows-zones.js: do not edit by hand.
 *
 * Time zone names found in invitations, mapped to the IANA zones Proton's
 * calendar API accepts, preferred first; every pick has the same rules as
 * its source over 2026-2029. windows: Windows zone names and display names
 * (lower case, no dots); iana: IANA zones and aliases the API does not list.
 * Built from the Unicode CLDR windowsZones.xml, Copyright (c) Unicode, Inc.,
 * Unicode License V3 (lib/licenses/Unicode-3.0.txt), the tzdata "backward"
 * links (public domain), and the ${allowed.size} zones Proton's GET calendar/v1/timezones
 * listed${listDate ? ' on ' + listDate : ''}.
 */
const ProtonCalendarTZData = Object.freeze({
  windows: ${block(windows)},
  iana: ${block(iana)},
});
`;
const outPath = path.join(__dirname, '..', 'background', 'calendar-tz-data.js');
fs.writeFileSync(outPath, out, 'utf8');
console.log('wrote', path.relative(process.cwd(), outPath), Object.keys(windows).length, 'Windows names,',
  Object.keys(iana).length, 'IANA names; picks dropped for different rules:', dropped.length,
  '; no accepted zone for:', unresolved.join(', ') || 'none');
if (dropped.length) console.log('dropped (different rules):\n  ' + [...new Set(dropped)].join('\n  '));
