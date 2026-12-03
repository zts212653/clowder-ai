import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { it } from 'vitest';

const legacyPicker = [
  'act',
  'args',
  'items',
  'auto',
  'autoTip',
  'check',
  'disabled',
  'icon',
  'label',
  'parts',
  'prefix',
  'tip',
  'when',
  'who',
];
const currentPicker = [...legacyPicker, 'keepValue'];

function registerReplacement(type: string, props: string[], componentOwner = 'test-picker') {
  const context = createContext({
    A: {},
    DIALOGS: {},
    EDGE_DRAG: [],
    ENGINE_PARTS: { pluginPublic: { acts: [], data: [] } },
    ENT: {},
    PDL_THEME_SYNC: [],
    RESETS: {},
    S: { plugins: { 'test-picker': { installed: true, on: true } } },
    beforeRender: () => {},
    onRender: () => {},
    onStart: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    pdlReads: () => ({}),
    pdlTrack: (value: object) => value,
    plugOn: (key: string) => key === 'test-picker',
    renderForget: () => {},
    treeMatch: () => {},
    viewState: () => '',
    document: {
      createElement: (tagName: string) => ({ tagName, textContent: '' }),
      addEventListener: () => {},
      head: {
        appendChild(node: { tagName: string; textContent: string }) {
          if (node.tagName === 'script') runInContext(node.textContent, context);
        },
      },
    },
  });
  for (const source of ['engine/pdl-view.js', 'engine/pdl.js', 'engine/pdl-doc.js', 'library/blocks.js']) {
    runInContext(readFileSync(`public/pdl/${source}`, 'utf8'), context, { filename: source });
  }

  const use = `plugin:${componentOwner}/replacement`;
  const fragment = {
    components: { css: [], js: [`PDL_COMPONENTS[${JSON.stringify(use)}] = () => 'plugin replacement';`] },
    replaces: { [type]: { use, props } },
    views: { 'plugin:test-picker/panel': { blocks: [] } },
    templates: [{ id: 'entry', slot: 'test-slot' }],
  };
  return JSON.parse(
    runInContext(
      `
    const fragment = ${JSON.stringify(fragment)};
    pdlRegister(fragment, 'test-picker');
    JSON.stringify({
      guard: pdlReplacesWhy(fragment, 'test-picker'),
      rejects: (PDL_SLOT_REJECTS['test-picker'] || []).map(reject => reject.reason),
      registered: PDL_PLUGINS.includes('test-picker'),
      panel: !!PDL_VIEWS['plugin:test-picker/panel'],
      contribution: PDL_SLOT_ITEMS['test-slot']?.[0]?.id ?? null,
      rendered: pdlReplaced(${JSON.stringify(type)})?.() ?? null
    });
  `,
      context,
    ),
  );
}

it('registers the complete legacy picker replacement and its view', () => {
  assert.deepEqual(registerReplacement('picker', legacyPicker), {
    guard: [],
    rejects: [],
    registered: true,
    panel: true,
    contribution: 'plugin:test-picker/entry',
    rendered: 'plugin replacement',
  });
});

it('registers the current picker replacement regardless of prop order', () => {
  assert.deepEqual(registerReplacement('picker', [...currentPicker].reverse()), {
    guard: [],
    rejects: [],
    registered: true,
    panel: true,
    contribution: 'plugin:test-picker/entry',
    rendered: 'plugin replacement',
  });
});

it('rejects incomplete, unknown and duplicate props without registering the plugin view', () => {
  for (const props of [
    legacyPicker.slice(1),
    currentPicker.slice(1),
    [...legacyPicker, 'unknown'],
    [...currentPicker, 'unknown'],
    [...legacyPicker, 'act'],
    [legacyPicker.join(',')],
  ]) {
    assert.deepEqual(registerReplacement('picker', props), {
      guard: ['replaces picker: props differ'],
      rejects: ['replaces picker: props differ'],
      registered: false,
      panel: false,
      contribution: null,
      rendered: null,
    });
  }
});

it('keeps exact contracts and component ownership for all other replacements', () => {
  assert.equal(registerReplacement('grow', ['when']).registered, true);
  for (const props of [[], ['keepValue'], ['when', 'keepValue']]) {
    const result = registerReplacement('grow', props);
    assert.deepEqual(result.guard, ['replaces grow: props differ']);
    assert.equal(result.registered, false);
    assert.equal(result.panel, false);
  }
  const foreign = registerReplacement('picker', legacyPicker, 'different-plugin');
  assert.equal(foreign.registered, false);
  assert.equal(foreign.panel, false);
  assert.ok(foreign.rejects.length > 0);
});
