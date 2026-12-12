#!/usr/bin/env node
// Graphite is a delta over the default theme. A theme package replaces a layout tree or a slot as a whole,
// so the parts graphite restructures or rewords are derived from the default theme's own declarations instead
// of being copied by hand: run this again after the default theme changes.
//   node test/browser/theme-preview/derive-graphite.mjs [--check]
import { readdir, readFile, writeFile } from 'node:fs/promises';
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
const MEMORY_PLUGIN_ENTRY = 'plugin:official.memory/workbench';
const slot = (id, kids) => ({ ...inline(base.slots[id]), kids });
const entry = (slotId, id, change = (found) => found) => {
  const found = base.slots[slotId].kids.find((kid) => kid.id === id);
  if (!found) throw new Error(`The default theme no longer has ${id} in ${slotId}`);
  return change(inline(found));
};

// One sidebar: no rail. Its entries move into the sidebar, and settings gets a way back as its first row.
// The way back runs graphite's own action (g1-return.js): it reopens the conversation that was open before
// settings, where the default theme's space switch would land on the new-conversation page.
const back = entry('rail.mark', 'cafe', ({ asset: _asset, move: _move, ...rest }) => ({
  ...rest,
  icon: 'left',
  open: { action: 'gReturn' },
}));
// Settings: the same entries, in the default theme's order, under four headings named after what is set up there:
// the team (who works, what each is good at, which login it runs on), what every cat is told and remembers,
// what can be added to them (Skill, MCP, plugins, and the store that offers all three), and this app itself.
// The default theme has one heading, collab, over the middle two; everything in the product is collaboration, so
// it told those pages apart from nothing. Team and system keep the default theme's names (pdlDoc.heads.*); the
// other two headings are graphite's own words, in its i18n. An entry the default theme adds later lands at the
// end of the last group instead of disappearing.
const groups = {
  team: ['members', 'profiles', 'accounts'],
  context: ['rules', 'memory'],
  abilities: ['skills', 'mcp', 'ext', 'market'],
  system: ['appearance', 'voice', 'system'],
};
// Memory is a settings page in graphite, next to the rules: what the cats were told, then what they remember.
// The default theme keeps it as the sidebar's fourth row and opens it as a tab of the workbench panel, beside
// whatever the main area shows: a narrow column for a page with seven tabs (records, library, graph, health...),
// and a second "current" row in a list whose rows otherwise replace one another. It is a place to manage things,
// visited rarely, so it sits with the other such places and gets the main column. The entry is the default
// theme's own, minus where to open it: the settings menu opens its entries over the main area.
// The Host follows this declaration when a memory is opened from elsewhere (pdl-app/project.js,
// memoryDestination); g1-memory.js makes those jumps land here, in settings.
const memory = () =>
  entry('nav.cafe', 'memory', ({ open, ...rest }) => {
    if (open?.page !== 'memory' || open.node !== 'mem' || open.anchor !== 'panel')
      throw new Error("The default theme's memory entry no longer opens the memory page as a tab of the panel");
    return { ...rest, open: { page: open.page } };
  });
// A page belongs to the space that lists its route, and to settings when none does. Memory leaves the list of the
// conversation space: reloading on it keeps the settings menu, and leaving settings returns to the conversation
// that was open before (g1-return.js keeps it while the route is a settings one).
const cafeSpace = () => {
  const space = inline(base.spaces.cafe);
  if (!space.routes.includes('memory') || base.spaces.settings?.fallback !== true)
    throw new Error(
      'The default theme no longer lists memory under the conversation space, or settings is no longer the fallback space',
    );
  return { ...space, routes: space.routes.filter((route) => route !== 'memory') };
};
const moved = { memory };
const placed = new Set(Object.values(groups).flat());
const unplaced = base.slots['nav.settings'].kids.map((kid) => kid.id).filter((id) => !placed.has(id));
if (unplaced.length) console.warn(`New settings entries, appended to the last group: ${unplaced.join(', ')}`);
groups.system.push(...unplaced);
const settings = Object.entries(groups).flatMap(([head, ids]) => [
  { id: `#${head}` },
  ...ids.map((id) => (moved[id] ? moved[id]() : entry('nav.settings', id))),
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
// The inbox is a page in graphite: the same popup, laid over the main region instead of floating beside its
// entry. It keeps the popup's own way out (the close button, Esc, going somewhere else).
const popup = (id, change) => {
  if (!base.popups[id]) throw new Error(`The default theme no longer has the ${id} popup`);
  return { ...inline(base.popups[id]), ...change };
};
// A conversation's header reads like a path: its project, then its title (reading-notes / 年份筛选). The header
// already knows the project's name (the "update project index" button is labelled with it); a conversation that
// belongs to no project shows its title alone.
const chatHeader = () => {
  const view = inline(base.views['chat.header']);
  const bar = view.blocks.find((block) => block.key === 'chat.header.bar');
  const at = bar ? bar.items.findIndex((item) => item.type === 'button' && item.variant === 'title') : -1;
  if (at < 0 || !JSON.stringify(bar).includes('$.projectIndex.noProject'))
    throw new Error("The default theme's chat.header no longer has a title button or a project name");
  const crumb = { key: 'project', locked: true, type: 'text', variant: 'meta', text: '$.projectIndex.name' };
  bar.items.splice(at, 0, { ...crumb, when: '!$.projectIndex.noProject' });
  return view;
};
// A signal's row reads: its title, then where it came from and when (12/03 16:00); its tier is a short mark at the
// row's very end (T1), after the row's menu. The default row spells the tier out in the sub line and prints the timestamp as it is stored.
const signalWhere = () => ({
  parts: [
    { text: '@source', when: '@source' },
    { lit: ' · ', when: '@source' },
    { of: '@time', fmt: 'stamp' },
  ],
  sep: '',
});
const signalRow = () => {
  const row = inline(base.rows['signal.item']);
  const lead = row.sub?.parts?.[0];
  if (!lead || !JSON.stringify(lead).includes('wsSignals.tier') || !Array.isArray(row.cols))
    throw new Error("The default theme's signal.item row no longer starts its sub line with source, time and tier");
  row.sub.parts[0] = signalWhere();
  row.cols.splice(1, 0, { v: { parts: ['T', '@tier'], sep: '' }, w: 'auto' });
  return row;
};
// The study timeline's rows say the same two things in the same order and the same time format.
const signalActivityRow = () => {
  const row = inline(base.rows['signal.activity']);
  const lead = row.sub?.parts?.[0];
  if (!lead || JSON.stringify(lead.parts) !== JSON.stringify(['@time', ' · ', '@source']))
    throw new Error("The default theme's signal.activity row no longer reads time, then source");
  row.sub.parts[0] = signalWhere();
  return row;
};
// A work's row leads with its thumbnail when it has one, otherwise the default theme puts a bordered letter tile
// (PR, MD) for some types and the type's line icon for the rest. In graphite's flat lists the first thing of every
// row is a 16px line icon on the same column; a 36px box among them breaks the column and the weight. Rows
// without a thumbnail keep the type icon (it already says pull request or document); thumbnails stay.
const worksRow = () => {
  const row = inline(base.rows['works.item']);
  const lead = Array.isArray(row.lead) ? row.lead : [];
  const tile = lead.findIndex((part) => part?.tile === '@micro.label');
  const icon = lead.find((part) => part?.icon === '@type');
  if (tile < 0 || !icon || !Array.isArray(icon.when) || !icon.when.includes('!@micro'))
    throw new Error(
      "The default theme's works.item row no longer leads with a thumbnail, a letter tile or the type icon",
    );
  lead.splice(tile, 1);
  icon.when = icon.when.filter((when) => when !== '!@micro');
  return row;
};
const palette = () => {
  const view = base.views['nav.find'];
  if (!view || view.vm !== 'navFind')
    throw new Error("The default theme's nav.find view no longer reads the navFind view model");
  return { vm: 'navFind', bare: true, blocks: [{ type: 'component', use: 'gPalette' }] };
};
// The new-conversation page keeps one thing to do: the composer. The default theme puts two buttons under it.
// "Collaboration guide" leaves the page. A built-in module inserts it into the page's action slot, and by the
// time this package loads the insert is already part of the default slot; a package replaces a slot as a whole,
// so restating the slot decides what stays in it: the same entry, hidden. It has to remain an entry: the
// first-run setup dialog opens the guide through it (act: open, ref: guide), and the layout editor can show it
// again.
const GUIDE = 'guide';
const homeActions = () => {
  const insert = base.modules?.find((module) => module.id === GUIDE)?.inserts?.find((item) => item.id === GUIDE);
  if (insert?.anchor !== 'home.actions' || !insert.node?.open)
    throw new Error("The default theme's guide module no longer inserts its entry into home.actions");
  return slot('home.actions', [{ id: insert.id, ...inline(insert.node), hidden: true }]);
};
// "Attach an existing Claude Code / Codex session" adds a conversation to the list, so it is offered where the
// list is: first in the sidebar's own menu (see sidebarShell), and in the command palette (g5-palette.js). The
// button leaves the page and the menu item runs its action. The page's action row stays, for whatever a package
// inserts into the slot.
const home = (() => {
  const view = inline(base.views['cafe.home']);
  const row = view.blocks
    ?.find((block) => block.variant === 'hero')
    ?.blocks?.find((block) => block.type === 'toolbar' && block.items?.some((item) => item.slot === 'home.actions'));
  const button = row?.items.find((item) => item.label === 't:home.importSession');
  if (!button?.act)
    throw new Error(
      "The default theme's new-conversation page no longer has the attach-session button in its action row",
    );
  row.items = row.items.filter((item) => item !== button);
  return { view, attach: { act: button.act, args: button.args } };
})();
// The sidebar's footer is the house in graphite: its cats, and the way into settings at the row's end (g1-crew.js
// draws both). The default theme keeps the recycle bin there. Beside the cats, a bin reads as "remove a cat", and
// it is a place one goes to rarely: it becomes an item of the sidebar's own menu (the ⋯ beside search), which
// already holds what applies to the whole list, just before "collapse the sidebar". The item opens the very page
// the footer entry opened and carries its label.
// The menu's first item attaches an existing Claude Code / Codex session: the action of the button the default
// theme keeps on the new-conversation page (see `home` above), under graphite's own shorter label.
const sidebarShell = () => {
  const view = inline(base.views['nav.cafe.shell']);
  const shell = view.blocks?.find((block) => block.use === 'navShell');
  const menu = shell?.props.actions?.find((action) => action.type === 'more');
  const { foot, ...props } = shell?.props ?? {};
  if (!menu || foot?.to !== 'trash')
    throw new Error("The default theme's nav.cafe.shell no longer has a ⋯ menu or the recycle bin in its footer");
  const last = menu.items.findIndex((item) => item.args?.path === 'cs.navHidden');
  menu.items.splice(last < 0 ? menu.items.length : last, 0, {
    label: foot.label,
    act: 'open',
    args: { page: foot.to },
  });
  menu.items.unshift({ label: 't:graphite.sidebar.attach', ...home.attach });
  shell.props = props;
  return view;
};
// A member's card (the one that opens when a cat's avatar is hovered) also says how much 猫粮 its account has left:
// one component (g1-bowl.js) just above the card's buttons. The sidebar's cats open this same card.
const memberCard = () => {
  const view = inline(base.views['member.card']);
  const at = view.blocks?.findIndex((block) => block.type === 'toolbar') ?? -1;
  if (view.vm !== 'memberCard' || at < 0 || !JSON.stringify(view.blocks[at]).includes('$.who'))
    throw new Error("The default theme's member.card no longer ends with its buttons, or no longer names the member");
  view.blocks.splice(at, 0, { type: 'component', use: 'gBowl', props: { who: '$.who' } });
  return view;
};
// The composer's "send to" dropdown lists the cats. Graphite draws it as one component (g5-picker.js) that shows,
// beside the cats, the chosen cat's models and reasoning effort. The default theme draws every composer dropdown
// with one view (chat.pop), reached through this small wrapper: the wrapper sends the "target" kind to the
// component and leaves every other kind with the default view. The component offers the same choice the default
// rows do (set cs.target to a member of the view model's `members`).
const chatPop = () => {
  const view = inline(base.views.ynChatPop);
  const at = view.blocks?.findIndex((block) => block.type === 'view' && block.id === 'chat.pop') ?? -1;
  if (view.vm !== 'chatPop' || at < 0 || view.blocks[at].when !== '!$.browse')
    throw new Error("The default theme's ynChatPop no longer hands the chatPop view model to the chat.pop view");
  if (!JSON.stringify(base.views['chat.pop']).includes('"args":{"path":"cs.target","v":"@id"}'))
    throw new Error("The default theme's chat.pop no longer picks the recipient by setting cs.target to a member id");
  const main = view.blocks[at];
  const target = (yes) => ({ of: '$.kind', map: { target: yes, _: !yes } });
  view.blocks.splice(
    at,
    1,
    { type: 'component', use: 'gPicker', when: [main.when, target(true)] },
    { ...main, when: [main.when, target(false)] },
  );
  return view;
};
const delta = {
  panels: { ops: panel('ops', 'workbench.panels.operationsHelp') },
  popups: {
    inbox: popup('inbox', { at: 'center', within: 'main', drag: false }),
    // Search is a command palette in graphite: the same popup, in the middle of the window. Its view is one
    // component (g5-palette.js) that reads the same view model and adds what to offer before anything is typed.
    navFind: popup('navFind', { at: 'center' }),
  },
  rows: { 'signal.item': signalRow(), 'signal.activity': signalActivityRow(), 'works.item': worksRow() },
  views: {
    'chat.header': chatHeader(),
    'nav.find': palette(),
    'cafe.home': home.view,
    'nav.cafe.shell': sidebarShell(),
    'member.card': memberCard(),
    ynChatPop: chatPop(),
    ynOpsQuota: reworded('ynOpsQuota', {
      实时额度池: '各账号的猫粮',
      '已登记账号组（未回传实时额度）': '没有回传猫粮的账号',
    }),
  },
  spaces: { cafe: cafeSpace() },
  layout: {
    background: { image: 'none', veil: 100 },
    tree: { ...inline(base.layout.tree), kids: inline(base.layout.tree.kids).filter((kid) => kid.key !== 'rail') },
  },
  slots: {
    'rail.mark': slot('rail.mark', []),
    // Settings stays an entry of the slot the default theme keeps it in. With no rail the slot is not drawn:
    // the sidebar's footer opens the entry by its id (g1-crew.js), and so does the command palette.
    'rail.bottom': slot('rail.bottom', [entry('rail.bottom', 'settings')]),
    'home.actions': homeActions(),
    'nav.cafe': slot('nav.cafe', [
      // The default theme opens this entry through an action, so nothing says which page it stands for and the row
      // is never the current one. Keeping the page beside the action marks it on the new-conversation page;
      // a click still runs the action (the engine takes the action first).
      entry('nav.cafe', 'home', (found) => ({ ...found, open: { page: 'home', ...found.open } })),
      entry('rail.bottom', 'inbox'),
      entry('nav.cafe', 'works', ({ hidden: _hidden, ...rest }) => rest),
      // Memory itself is a settings page here (see `memory` above). The official memory package still inserts its
      // own row into this slot ("记忆插件", the same page: pdl-app/project.js, PAGES.memoryPlugin = PAGES.memory).
      // A node that refers to an inserted entry is where the engine puts it, keeping what the node says about it:
      // hidden here. It stays an entry (the layout editor can show it again) and is simply absent when the
      // package is off. The node carries the reference alone, the way the engine itself records a placed package
      // entry: with an id as well it would be an entry that refers to itself, and looking it up never returns
      // (the page fails).
      { ref: MEMORY_PLUGIN_ENTRY, hidden: true },
    ]),
    // No rail to pin an entry to, so the per-row pin action goes too.
    'nav.settings': { ...slot('nav.settings', [back, ...settings]), itemActions: [] },
  },
};

// Font weights and half sizes. The default theme writes in-between weights (430, 470, 520, 590, 620...) for a
// variable system font. Graphite pairs Geist with the system's CJK font, which only has a few cuts: 470 lands on
// Medium and 520 on Semibold, so the same kind of label comes out regular in one place and bold in the next.
// Graphite keeps three weights (400 text, 500 the selected or current one, 600 titles and names): every other weight
// the default theme's own stylesheets declare is restated here on the same selector, snapped to the nearest of the
// three. The same goes for the one size between two steps of graphite's scale (11.5px, which becomes the caption step).
// Index just past the `}` that closes the block opened at `open`.
const blockEnd = (text, open) => {
  let depth = 1;
  let at = open + 1;
  for (; at < text.length && depth; at++) depth += text[at] === '{' ? 1 : text[at] === '}' ? -1 : 0;
  return at;
};
const cssRules = (text, context = []) => {
  const found = [];
  for (let at = 0; at < text.length; ) {
    const open = text.indexOf('{', at);
    if (open < 0) break;
    const close = blockEnd(text, open);
    const head = text.slice(at, open).trim().replace(/\s+/g, ' ');
    const body = text.slice(open + 1, close - 1);
    if (/^@(media|container|supports|layer)\b/.test(head)) found.push(...cssRules(body, [...context, head]));
    else if (!head.startsWith('@')) found.push({ context, selector: head, body });
    at = close;
  }
  return found;
};
const selectors = (list) => {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at <= list.length; at++) {
    const char = list[at];
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth--;
    else if (at === list.length || (char === ',' && !depth)) {
      parts.push(list.slice(from, at).trim());
      from = at + 1;
    }
  }
  return parts.filter(Boolean);
};
// A control (segment, chip, button, menu row) never goes past 500: its pressed state already has a fill.
const control = /\.seg\b|\.chip\b|\.btn\b|\.menu button|\bbutton\[aria-pressed/;
const snap = (weight, selector) => (weight < 500 ? 400 : weight <= 580 || control.test(selector) ? 500 : 600);
const halfSizes = { '11.5px': 'var(--fs-xs)' };
// A declaration's value, whether it is written out or sits inside the `font` shorthand (`font: 480 12.5px/1 ...`).
const declared = (body, long, short) =>
  new RegExp(`(?:^|;)\\s*${long}:\\s*(${short})\\s*(?:;|$)`).exec(body)?.[1] ??
  new RegExp(`(?:^|;)\\s*font:\\s*(?:[^;]*?\\s)?(${short})(?=[\\s/])`).exec(body)?.[1];
const sheets = new URL('default/components/', themes);
const sheetNames = (await readdir(sheets, { recursive: true })).filter((name) => name.endsWith('.css')).sort();
const snapLines = [];
for (const name of sheetNames) {
  const text = (await readFile(new URL(name, sheets), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rule of cssRules(text)) {
    const weight = Number(declared(rule.body, 'font-weight', '\\d{3}'));
    const size = halfSizes[declared(rule.body, 'font-size', '[\\d.]+px')];
    const fixes = [
      weight && weight !== snap(weight, rule.selector) ? `font-weight: ${snap(weight, rule.selector)};` : '',
      size ? `font-size: ${size};` : '',
    ].filter(Boolean);
    if (!fixes.length) continue;
    const scoped = selectors(rule.selector)
      .map((part) => `:root[data-look="graphite"] ${part}`)
      .join(', ');
    const line = `${scoped} { ${fixes.join(' ')} }`;
    snapLines.push(rule.context.reduceRight((inner, outer) => `${outer} { ${inner} }`, line));
  }
}
const snapFile = new URL('graphite/components/graphite/g0-snap.css', themes);
const snapNext = `/* 石墨 · 字重和字号归档。由 test/browser/theme-preview/derive-graphite.mjs 从默认主题的样式表推出来，不要手改。
   默认主题写了十几种介于中间的字重（430、470、520、590、620…），中文落到系统字体上只有常规 / 中等 / 半粗三档：
   同一类字在这里是常规、到那里成了粗体。石墨只留三档（400 正文、500 选中或当前、600 标题和名字），其余的在原选择器上改回最近的一档。
   字号同理：落在石墨两档之间的 11.5px 归到最小那一档 */
${snapLines.join('\n')}
`;
const snapCurrent = await readFile(snapFile, 'utf8').catch(() => '');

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
for (const [name, target, was, now] of [
  ['graphite/theme.yaml', file, current, next],
  ['graphite/components/graphite/g0-snap.css', snapFile, snapCurrent, snapNext],
]) {
  if (now === was) console.log(`${name} is up to date`);
  else if (process.argv.includes('--check')) {
    console.error(`${name} is behind the default theme: run derive-graphite.mjs`);
    process.exitCode = 1;
  } else {
    await writeFile(target, now);
    console.log(`${name} updated`);
  }
}
