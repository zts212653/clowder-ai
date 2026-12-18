import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  activateTheme,
  describeStructure,
  editThemes,
  parseEntryOps,
  type ThemeBaseline,
  ThemeDocError,
  type ThemesState,
  validateBaseline,
  validateThemesState,
} from '../../../src/domains/console-themes/documents.js';

// What the console publishes: localized, $frag-expanded slots with built-in inserts, as pdlRootNow returns them.
const baseline: ThemeBaseline = {
  v: 4,
  pack: 'default',
  readOnly: [
    { id: 'sys:1', name: '系统主题1', skin: 'default', palette: 'cream' },
    { id: 'sys:2', name: '系统主题2', skin: 'classic', palette: 'graphite' },
  ],
  tabs: ['panel'],
  popups: ['memory.view'],
  tree: {
    key: 'window',
    kids: [
      { key: 'rail', slots: ['rail.mark', 'rail.top', 'rail.bottom'] },
      {
        key: 'shell',
        flat: true,
        kids: [
          { key: 'main', pages: true },
          { key: 'panel', tabs: true, slots: ['panel.tools'] },
          { key: 'locked', opens: { anchor: 'main', force: true }, slots: ['locked.slot'] },
        ],
      },
    ],
  },
  slots: {
    'rail.mark': { accepts: 'brand', kids: [{ id: 'cafe', open: { space: 'cafe' }, move: 'rail.mark' }] },
    'rail.top': { accepts: '*', opens: { anchor: 'main', as: 'cover' }, kids: [] },
    'rail.bottom': {
      accepts: '*',
      kids: [
        { id: 'inbox', title: '待办', open: { action: 'inboxToggle' }, essential: true },
        { id: 'memory', title: '记忆', open: { node: 'memory.view' } },
        { id: 'docs', title: '文档', open: { page: 'docs' } },
        { id: 'pinned-doc', title: '固定', movable: false, open: { page: 'pinned-doc' } },
        { id: '#group', head: '分组' },
        { ref: 'plugin:demo/banner' },
        { id: 'docs-copy', ref: 'docs' },
      ],
    },
    'panel.tools': { accepts: 'page', kids: [] },
    'locked.slot': { accepts: '*', kids: [{ id: 'pinned', open: { page: 'pinned' } }] },
  },
};
const empty: ThemesState = { active: 'sys:1', customs: [] };
const rejects = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof ThemeDocError && pattern.test(e.message));
type Slots = Record<string, { kids: { id?: string; title?: string; open?: Record<string, unknown> }[] }>;
const edit = (ops: unknown[], state = empty, now = 1) =>
  editThemes(state, baseline, { entryOps: parseEntryOps(ops) }, now);

describe('console theme documents', () => {
  it("copies a read-only theme on the first edit with the console's own baseline", () => {
    const { state, created, theme } = edit([{ op: 'move', id: 'docs', toSlot: 'rail.top' }], empty, 42);
    assert.equal(created, true);
    assert.equal(state.active, 'c42');
    assert.equal(theme.name, '系统主题1 2', 'read-only theme names are taken, like pdlUniqueName');
    const c = state.customs[0];
    assert.deepEqual([c.from, c.skin, c.palette], ['sys:1', 'default', 'cream']);
    const slots = c.full.slots as Slots;
    assert.deepEqual(slots['rail.top'].kids, [{ id: 'docs', title: '文档', open: { page: 'docs' } }]);
    // base holds exactly what the console's pdlRootNow returns, so pdlBaseSame stays true after a reload
    const base = c.base as { v: number; slots: Record<string, unknown> };
    assert.equal(base.v, 4);
    assert.deepEqual(base.slots['rail.top'], baseline.slots['rail.top']);
    assert.deepEqual(base.slots['rail.bottom'], baseline.slots['rail.bottom']);

    const again = edit([{ op: 'move', id: 'docs', toSlot: 'rail.bottom', after: null }], state);
    assert.equal(again.created, false);
    assert.deepEqual(
      (again.state.customs[0].full.slots as Slots)['rail.bottom'].kids.map((k) => k.id ?? 'placeholder'),
      ['docs', 'inbox', 'memory', 'pinned-doc', '#group', 'placeholder', 'docs-copy'],
    );
  });

  it('drops a saved rail cell only when changing slots and preserves the source document', () => {
    const { state } = edit([{ op: 'move', id: 'memory', toSlot: 'rail.bottom', after: null }]);
    const bottom = (state.customs[0].full.slots as Slots)['rail.bottom'].kids;
    const memory = structuredClone(bottom[0]);
    const placed = { ...memory, cell: { anchor: 'end', cell: 7, t: 1 } };
    bottom[0] = placed;
    const reordered = edit([{ op: 'move', id: 'memory', toSlot: 'rail.bottom', after: 'inbox' }], state);
    const original = structuredClone(reordered.state);
    assert.deepEqual((original.customs[0].full.slots as Slots)['rail.bottom'].kids[1], placed);
    const moved = edit([{ op: 'move', id: 'memory', toSlot: 'rail.top' }], reordered.state);
    assert.deepEqual((moved.state.customs[0].full.slots as Slots)['rail.top'].kids, [memory]);
    assert.deepEqual(reordered.state, original);
  });

  it('applies open targets like the structure tab', () => {
    const open = (target: string | null, id = 'memory') =>
      (edit([{ op: 'open', id, target }]).state.customs[0].full.slots as Slots)['rail.bottom'].kids.find(
        (k) => k.id === id,
      )?.open;
    assert.deepEqual(open('float'), { node: 'memory.view', as: 'float' });
    assert.deepEqual(open('panel'), { node: 'memory.view', anchor: 'panel', as: 'beside' });
    assert.deepEqual(open('main'), { node: 'memory.view', anchor: 'main', as: 'cover' });
    assert.deepEqual(open(null), { node: 'memory.view' });
    rejects(() => open('float', 'docs'), /popup/);
    rejects(() => open('main', 'inbox'), /page or view/);
    rejects(() => open('shell'), /not a container entries can open in/);
    rejects(() => open('window'), /not a container entries can open in/);
    rejects(() => edit([{ op: 'open', id: 'pinned', target: 'main' }]), /forces/);
    rejects(() => open('main', 'docs-copy'), /no own open/);
  });

  it('refuses moves and hides the console refuses', () => {
    const move = (id: string, toSlot: string) => edit([{ op: 'move', id, toSlot }]);
    rejects(() => move('cafe', 'rail.top'), /only move within/);
    rejects(() => move('memory', 'rail.mark'), /brand mark/);
    rejects(() => move('inbox', 'panel.tools'), /page or view/);
    rejects(() => move('pinned-doc', 'rail.top'), /cannot be moved/);
    rejects(() => move('ghost', 'rail.top'), /unknown entry/);
    rejects(() => move('#group', 'rail.top'), /unknown entry/);
    rejects(() => move('plugin:demo/banner', 'rail.top'), /plugin entries/);
    assert.deepEqual(
      (move('docs-copy', 'panel.tools').state.customs[0].full.slots as Slots)['panel.tools'].kids.map((k) => k.id),
      ['docs-copy'],
      'a reference button follows the open of the entry it points at',
    );
    rejects(() => edit([{ op: 'hide', id: 'inbox' }]), /cannot be hidden/);
    rejects(() => edit([{ op: 'hide', id: 'docs-copy' }]), /reference button/);
    const hidden = edit([{ op: 'hide', id: 'docs' }]).state.customs[0].full.slots as Slots;
    assert.equal((hidden['rail.bottom'].kids[2] as { hidden?: boolean }).hidden, true);
    rejects(() => parseEntryOps([{ op: 'drop', id: 'docs' }]), /move, open or hide/);
  });

  it('does not loop on reference cycles', () => {
    const cyclic: ThemeBaseline = {
      ...baseline,
      slots: {
        ...baseline.slots,
        'rail.top': {
          accepts: '*',
          kids: [
            { id: 'a', ref: 'b' },
            { id: 'b', ref: 'a' },
          ],
        },
      },
    };
    assert.throws(
      () => editThemes(empty, cyclic, { entryOps: parseEntryOps([{ op: 'open', id: 'a', target: 'main' }]) }),
      ThemeDocError,
    );
    assert.ok(describeStructure(cyclic, empty).slots['rail.top']);
  });

  it('only edits themes whose package baseline it has', () => {
    const state = { active: 'pkg:night', customs: [] };
    rejects(() => edit([{ op: 'move', id: 'docs', toSlot: 'rail.top' }], state), /not published/);
  });

  it('validates stored documents, baselines and activation targets', () => {
    rejects(() => validateThemesState({ active: '', customs: [] }), /active/);
    rejects(
      () => validateThemesState({ active: 'c1', customs: [{ id: 'c1', name: 'a', full: { place: {} } }] }),
      /place/,
    );
    rejects(
      () =>
        validateThemesState({
          active: 'c1',
          customs: [
            { id: 'c1', name: 'a' },
            { id: 'c1', name: 'b' },
          ],
        }),
      /duplicated/,
    );
    // a frame's content is not counted (pdlLimitWhy)
    let deep: Record<string, unknown> = {};
    const frame = { type: 'frame', body: deep };
    for (let i = 0; i < 300; i += 1) deep = deep.next = {} as Record<string, unknown>;
    assert.doesNotThrow(() =>
      validateThemesState({ active: 'c1', customs: [{ id: 'c1', name: 'a', full: { views: { f: frame } } }] }),
    );
    assert.equal(validateBaseline(JSON.parse(JSON.stringify(baseline))).pack, 'default');
    rejects(() => validateBaseline({ ...baseline, v: 3 }), /baseline\.v/);
    assert.equal(activateTheme(empty, ['sys:2', 'pkg:night'], 'pkg:night').active, 'pkg:night');
    rejects(() => activateTheme(empty, ['sys:2'], 'pkg:night'), /unknown theme/);
  });
});
