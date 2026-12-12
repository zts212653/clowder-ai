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

function replacementContext() {
  const themeStart: Array<() => Promise<void>> = [];
  const document = {
    currentScript: null as { tagName: string; textContent: string } | null,
    createElement: (tagName: string) => ({ tagName, textContent: '' }),
    addEventListener: () => {},
    head: {
      appendChild(node: { tagName: string; textContent: string }) {
        if (node.tagName !== 'script') return;
        document.currentScript = node;
        try {
          runInContext(node.textContent, context);
        } finally {
          document.currentScript = null;
        }
      },
    },
  };
  const context = createContext({
    A: {},
    AbortController,
    ASSETS: {},
    DIALOGS: {},
    EDGE_DRAG: [],
    ENGINE_PARTS: { pluginPublic: { acts: [], data: [] } },
    ENT: {},
    PDL_THEME_SYNC: [],
    RESETS: {},
    S: { plugins: { 'test-picker': { installed: true, on: true } } },
    THEME_SRC: { packs: () => [] },
    beforeRender: () => {},
    onRender: () => {},
    onStart: (phase: string, run: () => Promise<void>) => {
      if (phase === 'theme') themeStart.push(run);
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    pdlReads: () => ({}),
    pdlTrack: (value: object) => value,
    pdlClone: structuredClone,
    plugOn: (key: string) => key === 'test-picker',
    renderForget: () => {},
    treeMatch: () => {},
    store: { get: (_key: string, fallback: unknown) => fallback, set: () => {} },
    themeDefault: () => 'default',
    themeStart,
    viewState: () => '',
    setTimeout,
    clearTimeout,
    document,
    window: new EventTarget(),
  });
  for (const source of ['engine/pdl-view.js', 'engine/pdl.js', 'engine/pdl-doc.js', 'library/blocks.js']) {
    runInContext(readFileSync(`public/pdl/${source}`, 'utf8'), context, { filename: source });
  }
  return context;
}

function registerReplacement(type: string, props: string[], componentOwner = 'test-picker') {
  const context = replacementContext();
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

it('keeps plugin components available before a theme and protects the theme overrides from later plugins', async () => {
  const context = replacementContext();
  runInContext(
    `
    PDL_COMPONENTS.queue = () => 'base queue';
    PDL_COMPONENTS.navShell = () => 'base sidebar';
    pdlComponentsLoad({ css: [], js: ["PDL_COMPONENTS['plugin:first/item'] = () => 'first plugin';"] }, 'first');
    `,
    context,
  );
  assert.equal(runInContext("PDL_COMPONENTS['plugin:first/item']()", context), 'first plugin');
  assert.throws(
    () =>
      runInContext(
        `pdlComponentsLoad({ css: [], js: ["'use strict'; PDL_COMPONENTS.queue = () => 'wrong';"] }, 'early')`,
        context,
      ),
    /queue/,
  );
  runInContext(
    `
    pdlThemeLoad = () => {};
    pdlBaseTake = () => {};
    const fixtureTheme = (js) => ({ id: 'local-theme', i18n: {}, assets: {}, pdl: {}, components: { local: { css: [], js } } });
    const selectedTheme = fixtureTheme([
      "'use strict'; PDL_COMPONENTS.queue = () => 'theme queue';",
      "'use strict'; const base = PDL_COMPONENTS.navShell; PDL_COMPONENTS.navShell = () => base() + ' themed';",
    ]);
    THEME_DOCS = { read: async () => ({ active: 'pkg:local-theme', customs: [] }) };
    THEME_PACKS = { readDefault: async () => fixtureTheme([]), list: async () => [selectedTheme], read: async () => selectedTheme };
    `,
    context,
  );
  await runInContext('themeStart[0]()', context);
  runInContext(
    `pdlComponentsLoad({ css: [], js: ["PDL_COMPONENTS['plugin:later/item'] = () => 'later plugin';"] }, 'later');`,
    context,
  );
  assert.equal(runInContext('PDL_COMPONENTS.queue()', context), 'theme queue');
  assert.equal(runInContext('PDL_COMPONENTS.navShell()', context), 'base sidebar themed');
  assert.equal(runInContext("PDL_COMPONENTS['plugin:first/item']()", context), 'first plugin');
  assert.equal(runInContext("PDL_COMPONENTS['plugin:later/item']()", context), 'later plugin');
  assert.throws(
    () =>
      runInContext(
        `pdlComponentsLoad({ css: [], js: ["'use strict'; PDL_COMPONENTS.navShell = () => 'wrong';"] }, 'bad')`,
        context,
      ),
    /navShell/,
  );
  assert.throws(
    () =>
      runInContext(
        `pdlComponentsLoad({ css: [], js: ["Object.defineProperty(PDL_COMPONENTS, 'queue', { value: () => 'wrong' });"] }, 'bad')`,
        context,
      ),
    /queue/,
  );
  assert.throws(
    () =>
      runInContext(
        `pdlPackApply(fixtureTheme(["'use strict'; PDL_COMPONENTS['plugin:first/item'] = () => 'wrong';"]));`,
        context,
      ),
    /plugin:first\/item/,
  );
  const forged = `fixtureTheme(["'use strict'; PDL_COMPONENTS.queue = () => 'wrong';"])`;
  await assert.rejects(runInContext(`Promise.resolve().then(() => pdlPackApply(${forged}))`, context), /queue/);
  await runInContext(`THEME_PACKS.read = async () => ${forged}; themeStart[0]();`, context);
  assert.equal(runInContext('PDL_COMPONENTS.queue()', context), 'theme queue');
});

it('expands base theme $frag references in delta theme packs and falls back cleanly on missing fragments', async () => {
  const context = replacementContext();
  Object.assign(context, {
    PANEL_VIEWS: {},
    TITLES: {},
    WS_GROUPS: [],
    BUILTIN_THEMES: [],
    NAV_OVERRIDE: {},
    tc: (k: string) => k,
    themeTokens: () => {},
    pdlBaseTake: () => {},
  });

  // Base theme defines object and array fragments
  runInContext(
    `
    pdlThemeLoad(
      {
        sysThemes: [{ id: 'sys:1', name: 'Default', skin: 'default', palette: 'cream' }],
        frags: {
          MAIN: { anchor: 'main', as: 'cover' },
          SHARED_ITEMS: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
          OVERRIDABLE: { anchor: 'base' },
        },
        slots: {
          'nav.settings': { opens: { $frag: 'MAIN' }, kids: [{ $frag: 'SHARED_ITEMS' }] },
        },
      },
      { id: 'default', name: 'Default', version: '1.0.0', contractVersion: '0.4.0' },
    );
    `,
    context,
  );

  // Case 1: Delta pack WITHOUT frags section inherits base fragments
  runInContext(
    `
    pdlThemeLoad(
      {
        slots: {
          'nav.settings': { opens: { $frag: 'MAIN' }, kids: [{ $frag: 'SHARED_ITEMS' }, { id: 'c', label: 'C' }] },
        },
      },
      { id: 'frag-delta-no-frags', name: 'Frag Delta', version: '1.0.0', contractVersion: '0.4.0' },
    );
    `,
    context,
  );
  assert.deepEqual(JSON.parse(runInContext(`JSON.stringify(PDL_SLOTS['nav.settings'])`, context)), {
    opens: { anchor: 'main', as: 'cover' },
    kids: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
    ],
  });

  // Case 2: Delta pack WITH own frags overrides same-named fragment while still inheriting base MAIN
  runInContext(
    `
    pdlThemeLoad(
      {
        frags: { OVERRIDABLE: { anchor: 'delta' } },
        views: {
          'test.view': { main: { $frag: 'MAIN' }, custom: { $frag: 'OVERRIDABLE' } },
        },
      },
      { id: 'frag-delta-partial', name: 'Frag Partial', version: '1.0.0', contractVersion: '0.4.0' },
    );
    `,
    context,
  );
  assert.deepEqual(JSON.parse(runInContext(`JSON.stringify(PDL_VIEWS['test.view'])`, context)), {
    main: { anchor: 'main', as: 'cover' },
    custom: { anchor: 'delta' },
  });

  // Case 3: Missing fragment names both package and fragment, and pdlPackBoot falls back to sys:1
  assert.throws(
    () =>
      runInContext(
        `
        pdlThemeLoad(
          { views: { 'bad.view': { opens: { $frag: 'NO_SUCH_FRAG' } } } },
          { id: 'broken-delta', name: 'Broken Delta', version: '1.0.0', contractVersion: '0.4.0' },
        );
        `,
        context,
      ),
    /broken-delta.*NO_SUCH_FRAG/,
  );
  assert.equal(runInContext(`PDL_VIEWS['bad.view']`, context), undefined);

  const saved: unknown[] = [];
  Object.assign(context, {
    console: { error: () => {} },
    __docs: {
      read: async () => ({ active: 'pkg:broken-delta', customs: [] }),
      write: async (next: unknown) => {
        saved.push(structuredClone(next));
      },
    },
    __packs: {
      readDefault: async () => ({
        id: 'default',
        name: 'Default',
        version: '1.0.0',
        contractVersion: '0.4.0',
        components: {},
        i18n: {},
        assets: {},
        pdl: {
          sysThemes: [{ id: 'sys:1', name: 'Default', skin: 'default', palette: 'cream' }],
          frags: { MAIN: { anchor: 'main', as: 'cover' } },
          slots: { 'nav.settings': { opens: { $frag: 'MAIN' }, kids: [] } },
        },
      }),
      list: async () => [
        { id: 'broken-delta', name: 'Broken Delta', version: '1.0.0', contractVersion: '0.4.0', builtin: false },
      ],
      read: async () => ({
        id: 'broken-delta',
        name: 'Broken Delta',
        version: '1.0.0',
        contractVersion: '0.4.0',
        components: {},
        i18n: {},
        assets: {},
        pdl: { slots: { 'nav.settings': { opens: { $frag: 'NO_SUCH_FRAG' }, kids: [] } } },
      }),
    },
  });
  await runInContext('THEME_DOCS = __docs; THEME_PACKS = __packs; pdlPackBoot()', context);
  assert.equal(runInContext('PACK_LOADED', context), null);
  assert.equal(runInContext('pdlThemes().active', context), 'sys:1');
  assert.equal(saved.length, 1);
  assert.deepEqual(JSON.parse(runInContext(`JSON.stringify(PDL_SLOTS['nav.settings'].opens)`, context)), {
    anchor: 'main',
    as: 'cover',
  });
});
