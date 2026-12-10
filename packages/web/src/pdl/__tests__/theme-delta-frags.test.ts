import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { defaultThemePdl } from './builtin-theme';

function createPdlThemeContext() {
  const injectedScripts: string[] = [];
  const document = {
    currentScript: null as { tagName: string; textContent: string } | null,
    createElement: (tagName: string) => ({ tagName, textContent: '' }),
    addEventListener: () => {},
    head: {
      appendChild(node: { tagName: string; textContent: string }) {
        if (node.tagName === 'script') injectedScripts.push(node.textContent);
      },
    },
  };
  const context = createContext({
    A: {},
    AbortController,
    ASSETS: {},
    BUILTIN_THEMES: [],
    DIALOGS: {},
    EDGE_DRAG: [],
    ENGINE_PARTS: {
      panelEntries: () => [],
      pluginPublic: { acts: [], data: [] },
    },
    ENT: {},
    ICONS: {},
    NAV_OVERRIDE: {},
    PAGES: {},
    PANEL_VIEWS: {},
    PDL_THEME_SYNC: [],
    POPUPS: {},
    RESETS: {},
    S: { plugins: {}, tweaks: { skin: 'default' } },
    THEME_SRC: { packs: () => [] },
    TITLES: {},
    WS_GROUPS: [],
    beforeRender: () => {},
    clearTimeout,
    defineI18n: () => {},
    defineI18nPack: () => {},
    document,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    onRender: () => {},
    onStart: () => {},
    pdlClone: structuredClone,
    pdlReads: () => ({}),
    pdlTrack: (value: object) => value,
    plugOn: () => false,
    renderForget: () => {},
    setTimeout,
    store: { get: (_key: string, fallback: unknown) => fallback, set: () => {} },
    tc: (key: string) => key,
    themeDefault: () => 'default',
    themeTokens: () => {},
    treeMatch: () => {},
    viewState: () => '',
    window: new EventTarget(),
  });
  for (const source of ['engine/pdl-view.js', 'engine/tree.js', 'engine/pdl.js', 'engine/pdl-doc.js']) {
    runInContext(readFileSync(`public/pdl/${source}`, 'utf8'), context, { filename: source });
  }
  const defaultPack = {
    id: 'default',
    name: 'Default',
    version: '1',
    contractVersion: '0.4.0',
    components: {},
    i18n: {},
    assets: {},
    pdl: defaultThemePdl(),
  };
  runInContext(`pdlPackApply(${JSON.stringify(defaultPack)})`, context);
  return {
    evaluate: (source: string) => runInContext(source, context),
    readJson: (expr: string) => JSON.parse(runInContext(`JSON.stringify(${expr})`, context)),
    injectedScripts,
  };
}

describe('delta theme $frag expansion against default theme', () => {
  it('expands default $frag references with or without own frags, prefers own overrides, and rejects unknown fragments atomically', () => {
    const { evaluate, readJson, injectedScripts } = createPdlThemeContext();
    const defaultMain = readJson('PDL_FRAGS.MAIN');
    const defaultShellTools = readJson('PDL_FRAGS.CAFE_SHELL_TOOLS');
    expect(defaultMain).toEqual({ anchor: 'main', as: 'cover' });
    expect(Array.isArray(defaultShellTools)).toBe(true);
    expect(defaultShellTools.length).toBeGreaterThan(0);

    // 1. Delta pack with NO frags section referencing default's MAIN and array frag CAFE_SHELL_TOOLS
    const noFragsPack = {
      id: 'frag-delta',
      name: 'Frag Delta',
      version: '1',
      contractVersion: '0.4.0',
      components: {},
      i18n: {},
      assets: {},
      pdl: {
        slots: {
          'nav.settings': {
            display: 'list',
            opens: { $frag: 'MAIN' },
            kids: [],
          },
        },
        views: {
          'delta.status': { blocks: [{ $frag: 'CAFE_SHELL_TOOLS' }] },
        },
      },
    };
    evaluate(`pdlPackApply(${JSON.stringify(noFragsPack)})`);
    expect(readJson("PDL_SLOTS['nav.settings'].opens")).toEqual(defaultMain);
    expect(readJson("PDL_VIEWS['delta.status'].blocks")).toEqual(defaultShellTools);

    // 2. Delta pack with an empty frags object still resolves default's MAIN (no silent undefined)
    const emptyFragsPack = {
      ...noFragsPack,
      id: 'frag-delta-empty',
      pdl: {
        frags: {},
        slots: {
          'nav.settings': {
            display: 'list',
            opens: { $frag: 'MAIN' },
            kids: [],
          },
        },
      },
    };
    evaluate(`pdlPackApply(${JSON.stringify(emptyFragsPack)})`);
    expect(readJson("PDL_SLOTS['nav.settings'].opens")).toEqual(defaultMain);

    // 3. Delta pack's own fragment with the same name takes precedence over default's fragment
    const overrideFragPack = {
      ...noFragsPack,
      id: 'frag-delta-override',
      pdl: {
        frags: {
          MAIN: { anchor: 'side', as: 'dock' },
        },
        slots: {
          'nav.settings': {
            display: 'list',
            opens: { $frag: 'MAIN' },
            kids: [],
          },
        },
      },
    };
    evaluate(`pdlPackApply(${JSON.stringify(overrideFragPack)})`);
    expect(readJson("PDL_SLOTS['nav.settings'].opens")).toEqual({ anchor: 'side', as: 'dock' });
    expect(readJson('PDL_FRAGS.MAIN')).toEqual({ anchor: 'side', as: 'dock' });

    // 4. Unknown fragment throws with both package id and fragment name before injecting scripts or mutating registries
    const badPack = {
      id: 'frag-delta-bad',
      name: 'Bad Delta',
      version: '1',
      contractVersion: '0.4.0',
      components: { bad: { css: ['.should-not-inject {}'], js: ['window.__badInjected = true;'] } },
      i18n: {},
      assets: {},
      pdl: {
        slots: {
          'nav.settings': {
            display: 'list',
            opens: { $frag: 'NON_EXISTENT_FRAG' },
            kids: [],
          },
        },
      },
    };
    expect(() => evaluate(`pdlPackApply(${JSON.stringify(badPack)})`)).toThrow(
      /Unknown PDL fragment "NON_EXISTENT_FRAG" in theme package "frag-delta-bad"/,
    );
    expect(evaluate('PDL_THEME.id')).toBe('frag-delta-override');
    expect(readJson("PDL_SLOTS['nav.settings'].opens")).toEqual({ anchor: 'side', as: 'dock' });
    expect(injectedScripts).toEqual([]);
  });
});
