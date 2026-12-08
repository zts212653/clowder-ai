#!/usr/bin/env node
// Graphite is a delta over the default theme. A theme package replaces a layout tree or a slot as a whole,
// so the parts graphite restructures or rewords are derived from the default theme's own declarations instead
// of being copied by hand: run this again after the default theme changes.
//   node test/browser/theme-preview/derive-graphite.mjs [--check]
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const themes = new URL('../../../public/pdl/themes/', import.meta.url);
const { parse, stringify } = createRequire(new URL('../../../../api/package.json', import.meta.url))('yaml');
const base = parse(await readFile(new URL('default/theme.yaml', themes), 'utf8')).pdl;

// A package cannot reference the default theme's fragments, so a copied declaration carries them inline
// (same rule as the engine: a fragment that is a list is spliced into the list it is referenced from).
const inline = (value) => {
  if (Array.isArray(value))
    return value.flatMap((entry) => {
      const result = inline(entry);
      return entry?.$frag && Array.isArray(result) ? result : [result];
    });
  if (!value || typeof value !== 'object') return value;
  if (value.$frag) return inline(base.frags[value.$frag]);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, inline(entry)]));
};
const slot = (id, kids) => ({ ...inline(base.slots[id]), kids });
const entry = (slotId, id, change = (found) => found) => {
  const found = base.slots[slotId].kids.find((kid) => kid.id === id);
  if (!found) throw new Error(`The default theme no longer has ${id} in ${slotId}`);
  return change(inline(found));
};

// One sidebar: no rail. Its entries move into the sidebar, and settings gets a way back as its first row.
const back = entry('rail.mark', 'cafe', ({ asset: _asset, move: _move, ...rest }) => ({ ...rest, icon: 'left' }));
// Settings: the same entries under three headings (the default theme already names them: pdlDoc.heads.*),
// what a person reaches for first on top and system configuration last. An entry the default theme adds later
// lands at the end of the last group instead of disappearing.
const groups = {
  team: ['members', 'profiles', 'accounts'],
  collab: ['rules', 'skills', 'mcp', 'ext', 'market'],
  system: ['appearance', 'voice', 'system'],
};
const placed = new Set(Object.values(groups).flat());
const unplaced = base.slots['nav.settings'].kids.map((kid) => kid.id).filter((id) => !placed.has(id));
if (unplaced.length) console.warn(`New settings entries, appended to the last group: ${unplaced.join(', ')}`);
groups.system.push(...unplaced);
const settings = Object.entries(groups).flatMap(([head, ids]) => [
  { id: `#${head}` },
  ...ids.map((id) => entry('nav.settings', id)),
]);
// Quota is called 猫粮 in graphite. Most of the wording lives in the i18n pack (graphite overrides those keys);
// a few section titles are written into the view itself, so that view is copied with the titles reworded.
// A title the default theme no longer has stops the run, so a silent leftover is not possible.
const reworded = (viewId, words) => {
  const left = new Set(Object.keys(words));
  const walk = (value) => {
    if (typeof value === 'string' && value in words) {
      left.delete(value);
      return words[value];
    }
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
  };
  const view = walk(inline(base.views[viewId]));
  if (left.size) throw new Error(`The default theme's ${viewId} no longer says: ${[...left].join(' / ')}`);
  return view;
};
// Panel titles and descriptions are translated once, while the default theme loads, so this package's
// wording cannot reach them through i18n alone. Declaring the entry again here translates it a second
// time, after this package's strings are in place.
const panel = (id, key) => {
  const entry = base.panels[id];
  if (!entry?.includes(`t:${key}`)) throw new Error(`The default theme's ${id} panel no longer uses ${key}`);
  return entry;
};
const delta = {
  panels: { ops: panel('ops', 'workbench.panels.operationsHelp') },
  views: {
    ynOpsQuota: reworded('ynOpsQuota', {
      实时额度池: '各账号的猫粮',
      '已登记账号组（未回传实时额度）': '没有回传猫粮的账号',
    }),
  },
  layout: {
    background: { image: 'none', veil: 100 },
    tree: { ...inline(base.layout.tree), kids: inline(base.layout.tree.kids).filter((kid) => kid.key !== 'rail') },
  },
  slots: {
    'rail.mark': slot('rail.mark', []),
    'rail.bottom': slot('rail.bottom', []),
    'nav.cafe': slot('nav.cafe', [
      entry('nav.cafe', 'home'),
      entry('rail.bottom', 'inbox'),
      entry('nav.cafe', 'works', ({ hidden: _hidden, ...rest }) => rest),
      entry('nav.cafe', 'memory'),
      entry('rail.bottom', 'settings'),
    ]),
    // No rail to pin an entry to, so the per-row pin action goes too.
    'nav.settings': { ...slot('nav.settings', [back, ...settings]), itemActions: [] },
  },
};

const file = new URL('graphite/theme.yaml', themes);
const begin = '  # >>> derived from the default theme: node test/browser/theme-preview/derive-graphite.mjs';
const end = '  # <<< derived';
const current = await readFile(file, 'utf8');
const from = current.indexOf(begin);
const to = current.indexOf(end);
if (from < 0 || to < from) throw new Error(`${fileURLToPath(file)} has no derived block`);
const block = stringify(delta, { lineWidth: 0 })
  .trimEnd()
  .split('\n')
  .map((line) => `  ${line}`)
  .join('\n');
const next = `${current.slice(0, from)}${begin}\n${block}\n${current.slice(to)}`;
if (next === current) console.log('graphite/theme.yaml is up to date');
else if (process.argv.includes('--check')) {
  console.error('graphite/theme.yaml is behind the default theme: run derive-graphite.mjs');
  process.exitCode = 1;
} else {
  await writeFile(file, next);
  console.log('graphite/theme.yaml updated');
}
