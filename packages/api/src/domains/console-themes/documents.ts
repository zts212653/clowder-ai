/**
 * Console theme documents (`THEME_DOCS`): validation and the member-facing entry edits.
 *
 * The browser edits a custom theme copy-on-write (pdl-doc.js `pdlDocEdit`): a read-only theme (system theme or
 * installed package) is first copied into a custom theme, the first edit of a root records its original in `base`,
 * and the edited root is stored whole in `full`.
 *
 * What a root looks like "in the theme" is only known to the console: the engine expands `$frag`, localizes texts
 * and applies built-in module inserts before it takes its baseline (`pdlRootNow`). So the console publishes that
 * baseline (slots, layout tree, tab regions, popup views, read-only themes) and the edits here work on it — the
 * copies and `base` snapshots they store are the ones the console itself would have stored.
 *
 * Entry moves / open targets / hiding are checked like the layout editor and the structure tab
 * (engine/pdl.js `pdlDropWhy`, `pdlOpenOf`, `pdlOpenRebind`; library/theme-calculator.js `calcOpenTargets`).
 * Plugin entries are inserted by the browser at runtime and are not addressable here.
 */

type JsonRecord = Record<string, unknown>;

export const PDL_BASE_VERSION = 4;
const PDL_LIMIT = { depth: 256, nodes: 65536 };
export const THEMES_MAX_BYTES = 2 * 1024 * 1024;

export interface CustomTheme extends JsonRecord {
  id: string;
  name: string;
  skin?: string;
  palette?: string;
  theme?: string;
  from?: string;
  full: JsonRecord;
  base: JsonRecord;
}
export interface ThemesState extends JsonRecord {
  active: string;
  customs: CustomTheme[];
}
export interface ReadOnlyTheme {
  id: string;
  name: string;
  skin?: string;
  palette?: string;
  theme?: string;
}
/** The console's own baseline for one theme package (published by the console after it boots). */
export interface ThemeBaseline extends JsonRecord {
  v: number;
  pack: string;
  tree: JsonRecord;
  slots: Record<string, JsonRecord>;
  tabs: string[];
  popups: string[];
  readOnly: ReadOnlyTheme[];
}

export type EntryOp =
  | { op: 'move'; id: string; toSlot: string; after?: string | null }
  | { op: 'open'; id: string; target: string | null }
  | { op: 'hide'; id: string; hidden: boolean };

export class ThemeDocError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const isRecord = (v: unknown): v is JsonRecord => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const fail = (message: string, status = 400): never => {
  throw new ThemeDocError(status, message);
};
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Same counting as pdl-doc.js `pdlLimitWhy` (a frame's content is not walked). */
function pdlLimitWhy(value: unknown): '' | 'depth' | 'nodes' {
  let nodes = 0;
  let deep = 0;
  const walk = (v: unknown, d: number) => {
    if (!v || typeof v !== 'object') return;
    if (d > deep) deep = d;
    if (deep > PDL_LIMIT.depth || nodes > PDL_LIMIT.nodes) return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, d);
      return;
    }
    nodes += 1;
    if ((v as JsonRecord).type === 'frame') return;
    for (const val of Object.values(v)) walk(val, d + 1);
  };
  walk(value, 0);
  return deep > PDL_LIMIT.depth ? 'depth' : nodes > PDL_LIMIT.nodes ? 'nodes' : '';
}

function assertPdlDoc(doc: unknown, label: string): void {
  if (!isRecord(doc)) fail(`${label} must be an object`);
  const record = doc as JsonRecord;
  if (record.place) fail(`${label} uses the retired place format`);
  const why = pdlLimitWhy(record);
  if (why === 'depth') fail(`${label} is nested deeper than ${PDL_LIMIT.depth}`);
  if (why === 'nodes') fail(`${label} has more than ${PDL_LIMIT.nodes} nodes`);
}

/** The stored shape the console reads back (`pdlThemes()`); a broken document is refused instead of stored. */
export function validateThemesState(input: unknown): ThemesState {
  if (!isRecord(input)) fail('themes must be an object');
  const record = input as JsonRecord;
  if (typeof record.active !== 'string' || !record.active.trim()) fail('themes.active must be a non-empty string');
  if (!Array.isArray(record.customs)) fail('themes.customs must be an array');
  const seen = new Set<string>();
  const customs = (record.customs as unknown[]).map((item, idx) => {
    if (!isRecord(item)) fail(`customs[${idx}] must be an object`);
    const c = item as JsonRecord;
    if (typeof c.id !== 'string' || !c.id.trim()) fail(`customs[${idx}].id must be a non-empty string`);
    if (seen.has(c.id as string)) fail(`customs[${idx}].id is duplicated`);
    seen.add(c.id as string);
    if (typeof c.name !== 'string') fail(`customs[${idx}].name must be a string`);
    for (const key of ['full', 'base'] as const) {
      if (c[key] !== undefined && !isRecord(c[key])) fail(`customs[${idx}].${key} must be an object`);
    }
    for (const key of ['skin', 'palette', 'theme', 'from'] as const) {
      if (c[key] !== undefined && typeof c[key] !== 'string') fail(`customs[${idx}].${key} must be a string`);
    }
    if (c.full !== undefined) assertPdlDoc(c.full, `customs[${idx}].full`);
    return c as CustomTheme;
  });
  return { ...record, active: record.active as string, customs };
}

export function validateBaseline(input: unknown): ThemeBaseline {
  if (!isRecord(input)) fail('baseline must be an object');
  const b = input as JsonRecord;
  if (b.v !== PDL_BASE_VERSION) fail(`baseline.v must be ${PDL_BASE_VERSION}`);
  if (typeof b.pack !== 'string' || !b.pack) fail('baseline.pack must be a non-empty string');
  if (!isRecord(b.tree)) fail('baseline.tree must be an object');
  if (!isRecord(b.slots) || !Object.values(b.slots).every(isRecord))
    fail('baseline.slots must map slot ids to objects');
  if (!strings(b.tabs) || !strings(b.popups)) fail('baseline.tabs and baseline.popups must be string lists');
  if (
    !Array.isArray(b.readOnly) ||
    !b.readOnly.every((t) => isRecord(t) && typeof t.id === 'string' && typeof t.name === 'string')
  )
    fail('baseline.readOnly must list { id, name } themes');
  assertPdlDoc({ tree: b.tree, slots: b.slots }, 'baseline');
  return b as ThemeBaseline;
}

export function themesSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** The theme package a theme renders with (pdl-doc.js `pdlDesiredPack`); the bundled base package is `default`. */
export function themePack(state: ThemesState, id: string): string {
  const custom = state.customs.find((c) => c.id === id);
  const pack = custom ? custom.theme : id.startsWith('pkg:') ? id.slice(4) : undefined;
  return pack || 'default';
}

/* ── the effective structure: the console's baseline → the custom theme's own roots ── */

/** pdlId: an entry or heading id. A plugin placeholder (`{ ref }` only) has none and is not an entry. */
function entryId(x: unknown): string | null {
  if (!isRecord(x)) return null;
  const id = x.id ?? x.key;
  return typeof id === 'string' ? id : null;
}
/** pdlNodeId: what placement compares against (a placeholder is known by its ref). */
function nodeId(x: unknown): string | null {
  if (!isRecord(x)) return null;
  const id = x.type ? x.key : (x.id ?? x.key ?? x.ref);
  return typeof id === 'string' ? id : null;
}
function walkTree(
  node: unknown,
  visit: (n: JsonRecord, parent: JsonRecord | null) => void,
  parent: JsonRecord | null = null,
) {
  if (!isRecord(node)) return;
  visit(node, parent);
  if (Array.isArray(node.kids)) for (const kid of node.kids) walkTree(kid, visit, node);
}
const ownRoots = (custom: CustomTheme | undefined, kind: 'slots' | 'views'): JsonRecord => {
  const roots = custom?.full?.[kind];
  return isRecord(roots) ? roots : {};
};
function layoutTree(b: ThemeBaseline, custom: CustomTheme | undefined): JsonRecord {
  const layout = custom?.full?.layout;
  return isRecord(layout) && isRecord(layout.tree) ? layout.tree : b.tree;
}
function effectiveSlots(b: ThemeBaseline, custom: CustomTheme | undefined): Record<string, JsonRecord> {
  const out: Record<string, JsonRecord> = {};
  const own = ownRoots(custom, 'slots');
  for (const [sid, def] of Object.entries(b.slots)) out[sid] = isRecord(own[sid]) ? (own[sid] as JsonRecord) : def;
  for (const [sid, def] of Object.entries(own)) if (!(sid in out) && isRecord(def)) out[sid] = def;
  return out;
}

interface Structure {
  slots: Record<string, JsonRecord>;
  tree: JsonRecord;
  b: ThemeBaseline;
  custom: CustomTheme | undefined;
}
function structure(b: ThemeBaseline, custom: CustomTheme | undefined): Structure {
  return { slots: effectiveSlots(b, custom), tree: layoutTree(b, custom), b, custom };
}
const isEntryId = (id: string) => id[0] !== '#';

function slotOf(s: Structure, id: string): string | null {
  for (const [sid, slot] of Object.entries(s.slots)) {
    if (Array.isArray(slot.kids) && slot.kids.some((k) => entryId(k) === id)) return sid;
  }
  return null;
}
/** pdlEntry: a reference button behaves like the entry it points at (its own position, cell and hiding). */
function entryDecl(s: Structure, id: string, seen = new Set<string>()): JsonRecord | null {
  const sid = slotOf(s, id);
  if (!sid || seen.has(id)) return null;
  seen.add(id);
  const n = (s.slots[sid]!.kids as unknown[]).find((k) => entryId(k) === id) as JsonRecord;
  if (typeof n.ref !== 'string') return n;
  const target = entryDecl(s, n.ref, seen);
  return target ? { ...target, id: n.id, ref: n.ref, cell: n.cell, hidden: n.hidden, move: null } : null;
}
function slotBox(tree: JsonRecord, slot: string): JsonRecord | null {
  let at: JsonRecord | null = null;
  walkTree(tree, (n) => {
    if (Array.isArray(n.slots) && n.slots.includes(slot)) at = n;
  });
  return at;
}
function slotWithin(tree: JsonRecord, slot: string, container: string): boolean {
  let hit = false;
  walkTree(tree, (n) => {
    if (n.key !== container) return;
    walkTree(n, (x) => {
      if (Array.isArray(x.slots) && x.slots.includes(slot)) hit = true;
    });
  });
  return hit;
}
/** pdlOpenOf without the runtime data: where an entry opens, and whether its container forces it. */
function openOf(s: Structure, id: string): (JsonRecord & { as: string; forced: boolean }) | null {
  const e = entryDecl(s, id);
  if (!e || !isRecord(e.open)) return null;
  let o: JsonRecord = { ...e.open };
  let owner = id;
  if (typeof o.ref === 'string') {
    const t = entryDecl(s, o.ref);
    if (!t || !isRecord(t.open)) return null;
    owner = o.ref;
    const args = isRecord(o.args) ? { args: { ...(isRecord(t.open.args) ? t.open.args : {}), ...o.args } } : {};
    o = { ...t.open, ...args };
  }
  if (o.action || o.space) return { ...o, as: String(o.as ?? ''), forced: false };
  const slot = slotOf(s, owner);
  const box = slot ? slotBox(s.tree, slot) : null;
  const slotRule = slot ? s.slots[slot]?.opens : null;
  const rule = isRecord(slotRule) ? slotRule : isRecord(box?.opens) ? (box!.opens as JsonRecord) : null;
  const own = o.as || o.anchor ? { as: o.as } : null;
  const use = rule?.force ? rule : (own ?? rule ?? { as: 'cover' });
  return { ...o, as: typeof use.as === 'string' && use.as ? use.as : 'cover', forced: !!rule?.force };
}
/** calcOpenTargets: the containers the structure tab offers as open locations. */
function openTargets(tree: JsonRecord): string[] {
  const out: string[] = [];
  walkTree(tree, (n) => {
    const kids = Array.isArray(n.kids) ? n.kids : [];
    const slots = Array.isArray(n.slots) ? n.slots : [];
    if (n.flat || (kids.length && !n.pages && !n.space && !n.tabs && !slots.length)) return;
    if (typeof n.key === 'string') out.push(n.key);
  });
  return out;
}
/** pdlDropWhy (+ movable, + brand slots): why an entry cannot go to slot `to`, or ''. */
function dropWhy(s: Structure, id: string, from: string, to: string): string {
  const e = entryDecl(s, id);
  const target = s.slots[to];
  if (!e) return `unknown entry ${id}`;
  if (!target || !Array.isArray(target.kids)) return `slot ${to} does not hold entries`;
  if (e.movable === false) return `entry ${id} cannot be moved`;
  if (e.move) {
    const allowed = ([] as unknown[]).concat(e.move);
    if (!allowed.some((c) => typeof c === 'string' && (c === to || slotWithin(s.tree, to, c))))
      return `entry ${id} can only move within ${allowed.join(', ')}`;
  }
  if ((e.scope === 'row') !== (target.scope === 'row')) return `entry ${id} and slot ${to} differ in row scope`;
  if (target.accepts === 'page') {
    const o = openOf(s, id);
    if (!o || !(o.page || o.node)) return `slot ${to} only takes entries that open a page or view`;
  }
  if (target.accepts === 'brand' && from !== to) return `slot ${to} only holds the brand mark`;
  return '';
}

/** A summary of the effective structure, for members to pick ids from (theme_inspect). */
export function describeStructure(b: ThemeBaseline, state: ThemesState, themeId = state.active) {
  const s = structure(
    b,
    state.customs.find((c) => c.id === themeId),
  );
  const containers: JsonRecord[] = [];
  walkTree(s.tree, (n, parent) => {
    containers.push({
      key: n.key,
      ...(n.label ? { label: n.label } : {}),
      parent: parent?.key ?? null,
      slots: Array.isArray(n.slots) ? n.slots : [],
      ...(n.opens ? { opens: n.opens } : {}),
      ...(s.b.tabs.includes(String(n.key)) ? { tabs: true } : {}),
      ...(n.pages ? { pages: true } : {}),
    });
  });
  const slots: Record<string, JsonRecord> = {};
  for (const [sid, slot] of Object.entries(s.slots)) {
    const kids = (Array.isArray(slot.kids) ? slot.kids : []).flatMap((k) => {
      const id = entryId(k);
      if (!id || !isEntryId(id) || !isRecord(k)) return [];
      const out: JsonRecord = { id };
      for (const key of ['title', 'ref', 'hidden', 'move', 'movable', 'essential', 'scope']) {
        if (k[key] !== undefined) out[key] = k[key];
      }
      const o = openOf(s, id);
      if (o) out.open = { ...o };
      return [out];
    });
    if (!kids.length && slot.accepts !== '*' && slot.accepts !== 'page') continue;
    slots[sid] = {
      label: slot.label ?? null,
      accepts: slot.accepts ?? '*',
      ...(slot.scope ? { scope: slot.scope } : {}),
      ...(slot.opens ? { opens: slot.opens } : {}),
      kids,
    };
  }
  return { containers, openTargets: ['float', ...openTargets(s.tree)], slots };
}

/* ── edits ── */

/** Same placement as engine/tree.js `pdlKidsPlace`: after = sibling id, null = first, undefined = last. */
function placeKid(list: unknown[], n: unknown, after: string | null | undefined): void {
  if (after === null) {
    list.unshift(n);
    return;
  }
  if (after === undefined) {
    list.push(n);
    return;
  }
  let i = list.findIndex((x) => nodeId(x) === after);
  if (i < 0) {
    const id = String(nodeId(n));
    i = list.findIndex((x) => String(nodeId(x)) > id);
    list.splice(i < 0 ? list.length : i, 0, n);
    return;
  }
  list.splice(i + 1, 0, n);
}

/** pdlBaseFill: every root the document edits keeps the console's original in the base snapshot. */
function fillBase(b: ThemeBaseline, custom: CustomTheme): void {
  const base = custom.base;
  if (typeof base.v !== 'number') base.v = PDL_BASE_VERSION;
  const baseSlots = isRecord(base.slots) ? base.slots : (base.slots = {});
  if (!isRecord(base.views)) base.views = {};
  const layout = custom.full.layout;
  if (isRecord(layout) && layout.tree && !base.tree) base.tree = clone(b.tree);
  for (const rid of Object.keys(ownRoots(custom, 'slots'))) {
    if (!(rid in baseSlots)) baseSlots[rid] = b.slots[rid] ? clone(b.slots[rid]) : null;
  }
}

function applyEntryOps(b: ThemeBaseline, custom: CustomTheme, ops: EntryOp[]): void {
  const ownSlots = isRecord(custom.full.slots) ? custom.full.slots : (custom.full.slots = {});
  const own = (sid: string): JsonRecord => {
    if (!isRecord(ownSlots[sid])) ownSlots[sid] = clone(b.slots[sid] ?? fail(`unknown slot ${sid}`, 404));
    return ownSlots[sid] as JsonRecord;
  };
  const locate = (s: Structure, id: string) => {
    const sid = isEntryId(id) ? slotOf(s, id) : null;
    if (!sid) return fail(`unknown entry ${id} (plugin entries can only be moved in the console)`, 404);
    const kids = own(sid).kids as unknown[];
    const idx = kids.findIndex((k) => entryId(k) === id);
    return { slot: sid, kids, idx, item: kids[idx] as JsonRecord };
  };

  for (const op of ops) {
    const s = structure(b, custom);
    if (op.op === 'move') {
      const hit = locate(s, op.id);
      const why = dropWhy(s, op.id, hit.slot, op.toSlot);
      if (why) fail(why, why.startsWith('unknown') ? 404 : 400);
      const [moved] = hit.kids.splice(hit.idx, 1);
      if (!isRecord(ownSlots[op.toSlot]) && !b.slots[op.toSlot]) fail(`slot ${op.toSlot} is not part of this theme`);
      // A saved rail cell overrides the destination slot's default anchor.
      if (hit.slot !== op.toSlot && isRecord(moved)) delete moved.cell;
      placeKid(own(op.toSlot).kids as unknown[], moved, op.after);
    } else if (op.op === 'open') {
      const hit = locate(s, op.id);
      const e = entryDecl(s, op.id);
      const o = openOf(s, op.id);
      if (!e || !o || !isRecord(e.open) || e.ref || e.open.ref) fail(`entry ${op.id} has no own open declaration`);
      if (!o!.page && !o!.node) fail(`entry ${op.id} does not open a page or view`);
      if (o!.forced) fail(`the container of ${op.id} forces where its entries open`);
      const open = clone(e!.open as JsonRecord);
      delete open.depth;
      if (!op.target) {
        delete open.anchor;
        delete open.as;
      } else if (op.target === 'float') {
        const node = typeof open.node === 'string' ? open.node : '';
        const ownView = ownRoots(custom, 'views')[node];
        const popup = isRecord(ownView) ? !!ownView.popup : s.b.popups.includes(node);
        if ((e!.open as JsonRecord).as !== 'float' && !popup) fail(`the view of ${op.id} declares no popup`);
        delete open.anchor;
        open.as = 'float';
      } else {
        if (!openTargets(s.tree).includes(op.target)) fail(`${op.target} is not a container entries can open in`);
        open.anchor = op.target;
        open.as = s.b.tabs.includes(op.target) ? 'beside' : o!.as === 'float' || o!.as === 'beside' ? 'cover' : o!.as;
      }
      hit.item.open = open;
    } else {
      const hit = locate(s, op.id);
      const e = entryDecl(s, op.id);
      if (op.hidden && (e?.essential || e?.move)) fail(`entry ${op.id} cannot be hidden`);
      if (op.hidden && e?.ref) fail(`${op.id} is a reference button; remove it in the console instead`);
      if (op.hidden) hit.item.hidden = true;
      else delete hit.item.hidden;
    }
  }
}

export function parseEntryOps(raw: unknown): EntryOp[] {
  if (!Array.isArray(raw)) fail('entryOps must be an array');
  return (raw as unknown[]).map((x, i) => {
    if (!isRecord(x) || typeof x.id !== 'string' || !x.id) fail(`entryOps[${i}].id is required`);
    const op = x as JsonRecord & { id: string };
    if (op.op === 'move') {
      if (typeof op.toSlot !== 'string' || !op.toSlot) fail(`entryOps[${i}].toSlot is required`);
      if (op.after !== undefined && op.after !== null && typeof op.after !== 'string')
        fail(`entryOps[${i}].after must be a string or null`);
      return {
        op: 'move',
        id: op.id,
        toSlot: op.toSlot as string,
        ...(op.after !== undefined ? { after: op.after as string | null } : {}),
      };
    }
    if (op.op === 'open') {
      if (op.target !== undefined && op.target !== null && typeof op.target !== 'string')
        fail(`entryOps[${i}].target must be a string or null`);
      return { op: 'open', id: op.id, target: typeof op.target === 'string' && op.target ? op.target : null };
    }
    if (op.op === 'hide') return { op: 'hide', id: op.id, hidden: op.hidden !== false };
    return fail(`entryOps[${i}].op must be move, open or hide`);
  });
}

/** pdlUniqueName: user themes never share a name with another theme in the list. */
function uniqueName(state: ThemesState, b: ThemeBaseline, name: string, self?: string): string {
  const taken = new Set([
    ...state.customs.filter((c) => c.id !== self).map((c) => c.name),
    ...b.readOnly.map((t) => t.name),
  ]);
  let candidate = name;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${name} ${n}`;
  return candidate;
}

export interface ThemeEdit {
  themeId?: string;
  createNew?: boolean;
  name?: string;
  entryOps?: EntryOp[];
}

/** The theme an edit lands on, before any copy (to pick the baseline of the right package). */
export function editTarget(state: ThemesState, edit: ThemeEdit): string {
  return edit.themeId ?? state.active;
}

/**
 * Copy-on-write edit (pdlDocEdit). A read-only active theme is copied first and the copy becomes the active
 * theme; `createNew` copies the target explicitly. `b` must be the baseline of the target's package.
 */
export function editThemes(prev: ThemesState, b: ThemeBaseline, edit: ThemeEdit, now = Date.now()) {
  const state = clone(prev);
  const targetId = editTarget(state, edit);
  if (themePack(state, targetId) !== b.pack)
    fail(`the console has not published the structure of package ${themePack(state, targetId)}`, 409);
  let target = state.customs.find((c) => c.id === targetId);
  if (edit.themeId && !target) fail(`unknown custom theme ${edit.themeId}`, 404);
  let created = false;
  if (!target || edit.createNew) {
    const src = target;
    const ro = src ? null : (b.readOnly.find((t) => t.id === targetId) ?? b.readOnly[0] ?? null);
    const name = edit.name?.trim() || src?.name || ro?.name || targetId;
    target = {
      id: `c${now}`,
      name: uniqueName(state, b, name),
      ...(src ? { skin: src.skin, palette: src.palette } : { skin: ro?.skin, palette: ro?.palette }),
      ...((src ? src.theme : ro?.theme) ? { theme: (src ? src.theme : ro?.theme) as string } : {}),
      ...(src ? {} : { from: targetId }),
      full: src ? clone(src.full ?? {}) : {},
      base: src ? clone(src.base ?? {}) : { v: PDL_BASE_VERSION, slots: {}, views: {} },
    };
    for (const key of ['skin', 'palette'] as const) if (target[key] === undefined) delete target[key];
    state.customs.push(target);
    state.active = target.id;
    created = true;
  } else if (edit.name?.trim()) {
    target.name = uniqueName(state, b, edit.name.trim(), target.id);
  }
  target.full = isRecord(target.full) ? target.full : {};
  target.base = isRecord(target.base) ? target.base : { v: PDL_BASE_VERSION, slots: {}, views: {} };
  if (edit.entryOps?.length) applyEntryOps(b, target, edit.entryOps);
  fillBase(b, target);
  return { state: validateThemesState(state), created, theme: { id: target.id, name: target.name } };
}

/** Switch the active theme to a read-only theme the console listed or to a custom theme. */
export function activateTheme(prev: ThemesState, readOnlyIds: string[], id: string): ThemesState {
  if (!readOnlyIds.includes(id) && !prev.customs.some((c) => c.id === id)) fail(`unknown theme ${id}`, 404);
  return { ...clone(prev), active: id };
}
