const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const observeEntries = require('./startup-plugin-entries');

test('the package includes the lazily loaded startup observer', () => {
  assert.ok(require('./package.json').build.files.includes('startup-plugin-entries.js'));
});

test('startup samples read-only PDL declarations, stable hit points and context-specific absence', async () => {
  const plugin = 'official.fixture';
  const keys = (name) => 'plugin:' + plugin + '/' + name;
  let samples = 0;
  const visible = {
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 50, bottom: 42 }),
    contains: (node) => node === visible,
    matches: () => samples === 1,
    closest: () => null,
  };
  const document = {
    querySelectorAll: (s) => {
      if (s.includes(keys('direct'))) return [visible];
      if (s.includes('board') && !s.includes('[data-view="ws.tasks"]')) throw new Error('unscoped block match');
      return [];
    },
    querySelector: (s) => (s.includes('ws.tasks') ? {} : null),
    elementFromPoint: () => visible,
  };
  const inserts = [
    { id: 'direct', anchor: 'nav.cafe', node: { open: {} } },
    { id: 'board', anchor: 'ws.tasks', part: 'blocks', node: { act: 'open', args: { node: 'board' } } },
    { id: 'skipped', anchor: 'absent-parent', node: { open: {} } },
    { id: 'content', anchor: 'other', node: { type: 'text' } },
  ];
  const fixture = {
    PDL_PLUGIN_FRAGS: { [plugin]: { inserts } },
    PDL_INSERT_SKIPS: { [plugin]: [{ id: 'skipped' }] },
    CSS: { escape: (v) => v },
    document,
    innerWidth: 600,
    innerHeight: 400,
  };
  const timeline = [];
  const win = {
    isDestroyed: () => samples >= 4,
    isVisible: () => true,
    isMinimized: () => false,
    webContents: {
      getURL: () => 'http://localhost:5200/thread',
      executeJavaScript: async (js, gesture) => {
        assert.equal(gesture, false);
        samples++;
        return runInNewContext(js, fixture);
      },
    },
  };
  await Promise.all([
    observeEntries(win, 'http://localhost:5200', { mark: (phase, data) => timeline.push({ phase, data }) }),
    delay(1200),
  ]);
  const first = timeline.filter((r) => r.phase === 'plugin-entry-first-visible');
  const hit = timeline.filter((r) => r.phase === 'plugin-entry-first-clickable');
  assert.deepEqual(
    first.map((r) => r.data.key),
    [keys('direct')],
  );
  assert.deepEqual(
    hit.map((r) => r.data.key),
    [keys('direct')],
  );
  const rows = timeline.at(-1).data.entries;
  assert.equal(rows.find((r) => r.key === keys('board')).last, 'parent-collapsed');
  assert.equal(rows.find((r) => r.key === keys('skipped')).last, 'skipped-by-theme');
  assert.ok(!rows.find((r) => r.key === keys('content')));
});

test('the opt-in observer arms at most once across main-window recreations', async () => {
  const phases = [];
  const timeline = { mark: (phase) => phases.push(phase) };
  const closed = { isDestroyed: () => true };
  observeEntries.startOnce(closed, 'http://localhost:5200', timeline);
  observeEntries.startOnce(closed, 'http://localhost:5200', timeline);
  assert.deepEqual(phases, ['plugin-entry-observer-armed', 'plugin-entry-observer-finished']);
});
