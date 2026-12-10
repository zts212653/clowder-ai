import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');
const DEFAULT_THEME_DIR = path.join(PDL_DIR, 'themes/default');

function readDefaultPack() {
  const theme = parseYaml(readFileSync(path.join(DEFAULT_THEME_DIR, 'theme.yaml'), 'utf8')) as {
    id: string;
    name: string;
    version: string;
    contractVersion: string;
    pdl: Record<string, unknown>;
  };
  const { pdl, ...manifest } = theme;
  const i18n: Record<string, Record<string, unknown>> = {};
  for (const lang of ['zh', 'en'] as const) {
    const dir = path.join(DEFAULT_THEME_DIR, 'i18n', lang);
    const merged: Record<string, unknown> = {};
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      Object.assign(merged, JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as Record<string, unknown>);
    }
    i18n[lang] = merged;
  }
  return { ...manifest, pdl, i18n, components: {}, assets: {} };
}

function bootPdlEngine() {
  const loadOrder = JSON.parse(readFileSync(path.join(PDL_DIR, 'load-order.json'), 'utf8')) as {
    scripts: string[];
  };
  const sandbox: Record<string, unknown> = {
    window,
    document,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    URL,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: window.ResizeObserver,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const script of loadOrder.scripts) {
    const full = path.join(PDL_DIR, script);
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }
  return ctx;
}

describe('Delta theme pack i18n overrides (#2334)', () => {
  it('re-localizes panels, titles, panelGroups, slots, layout, palettes, contributions, and $t after a delta i18n-only pack loads', () => {
    const ctx = bootPdlEngine();
    const defaultPack = readDefaultPack();

    // Also include a $t parameterized view & panel entry on top of default to verify $t re-evaluation.
    (ctx as Record<string, unknown>).__defaultPack = defaultPack;
    vm.runInContext(
      `S.lang = 'zh';
       pdlPackApply(__defaultPack);`,
      ctx,
    );

    // Pre-verify default strings before delta override and warm PV_LOC cache on a view.
    expect(vm.runInContext(`PANEL_VIEWS.ops[0]`, ctx)).toBe('运维');
    expect(vm.runInContext(`PANEL_VIEWS.ops[4]`, ctx)).toBe('额度、观测、会话、治理与救援');
    expect(vm.runInContext(`TITLES.file`, ctx)).toBe('项目文件');

    vm.runInContext(
      `pdlThemeLoad({
         views: {
           'test.delta.view': {
             blocks: [
               { type: 'text', text: 't:workbench.opsSection.quota' },
               { type: 'text', text: { $t: 'deltaDemo.greeting', args: ['Clowder'] } }
             ]
           }
         },
         panels: {
           deltaParam: [{ $t: 'deltaDemo.greeting', args: ['Ops'] }, 'wrench', '', 'yn-home', 't:workbench.panels.operationsHelp']
         }
       }, {});
       defineI18n('zh', { deltaDemo: { greeting: '默认 {0}' } });
       pdlThemeRelocalize();`,
      ctx,
    );

    const beforeViewHtml = vm.runInContext(`pdlViewOf('test.delta.view', {})`, ctx) as string;
    expect(beforeViewHtml).toContain('默认 Clowder');
    expect(vm.runInContext(`PANEL_VIEWS.deltaParam[0]`, ctx)).toBe('默认 Ops');

    // Apply minimal i18n-only delta pack (pdl: {}) exactly as described in #2334.
    (ctx as Record<string, unknown>).__deltaPack = {
      id: 'i18n-delta',
      name: 'i18n Delta',
      version: '0.1.0',
      contractVersion: '0.4.0',
      pdl: {},
      components: {},
      assets: {},
      i18n: {
        zh: {
          workbench: {
            panels: {
              ops: 'OVERRIDDEN-TITLE',
              operationsHelp: 'OVERRIDDEN-HELP',
              files: 'OVERRIDDEN-FILES',
            },
            opsSection: {
              quota: 'OVERRIDDEN-SECTION',
            },
            groups: {
              activity: 'OVERRIDDEN-ACTIVITY',
            },
          },
          frame: {
            workbench: 'OVERRIDDEN-WORKBENCH',
          },
          home: {
            guide: 'OVERRIDDEN-GUIDE',
          },
          theme: {
            presets: {
              name: 'OVERRIDDEN-CREAM',
            },
          },
          entryLayout: {
            actions: {
              text: 'OVERRIDDEN-CONN',
            },
          },
          deltaDemo: {
            greeting: '覆盖 {0}',
          },
        },
        en: {
          workbench: {
            panels: {
              ops: 'EN-OVERRIDDEN-TITLE',
            },
          },
        },
      },
    };
    vm.runInContext(`pdlPackApply(__deltaPack);`, ctx);

    // 1. PANEL_VIEWS updated with delta i18n overrides (both t: and $t).
    expect(vm.runInContext(`PANEL_VIEWS.ops`, ctx)).toEqual([
      'OVERRIDDEN-TITLE',
      'wrench',
      '',
      'yn-home',
      'OVERRIDDEN-HELP',
    ]);
    expect(vm.runInContext(`PANEL_VIEWS.deltaParam[0]`, ctx)).toBe('覆盖 Ops');
    expect(vm.runInContext(`PANEL_VIEWS.deltaParam[4]`, ctx)).toBe('OVERRIDDEN-HELP');

    // 2. TITLES updated.
    expect(vm.runInContext(`TITLES.file`, ctx)).toBe('OVERRIDDEN-FILES');

    // 3. WS_GROUPS updated with no duplicate group IDs.
    const groups = vm.runInContext(`WS_GROUPS`, ctx) as [string, string][];
    expect(groups.find(([id]) => id === 'act')).toEqual(['act', 'OVERRIDDEN-ACTIVITY']);
    expect(new Set(groups.map(([id]) => id)).size).toBe(groups.length);

    // 4. PDL_SLOTS panel.tools entries and built-in module inserts updated without duplication.
    expect(
      vm.runInContext(`PDL_SLOTS['panel.tools'].kids.find(function(k){ return k.id === 'ws.ops'; }).title`, ctx),
    ).toBe('OVERRIDDEN-TITLE');
    expect(vm.runInContext(`PDL_SLOTS['panel.tools'].label`, ctx)).toBe('OVERRIDDEN-WORKBENCH');
    const guideEntries = vm.runInContext(
      `PDL_SLOTS['home.actions'].kids.filter(function(k){ return k.id === 'guide'; })`,
      ctx,
    ) as { id: string; title: string }[];
    expect(guideEntries).toHaveLength(1);
    expect(guideEntries[0].title).toBe('OVERRIDDEN-GUIDE');

    // 5. PDL_LAYOUT, BUILTIN_THEMES, and contributions updated without duplication.
    expect(vm.runInContext(`PDL_LAYOUT.regions.panel.label`, ctx)).toBe('OVERRIDDEN-WORKBENCH');
    const creamPalettes = vm.runInContext(`BUILTIN_THEMES.filter(function(p){ return p.id === 'cream'; })`, ctx) as {
      id: string;
      name: string;
    }[];
    expect(creamPalettes).toHaveLength(1);
    expect(creamPalettes[0].name).toBe('OVERRIDDEN-CREAM');

    const connNotices = vm.runInContext(
      `PDL_SLOT_ITEMS['chat.composer.notice'].filter(function(c){ return c.id === 'core/conn'; })`,
      ctx,
    ) as { id: string; text: string }[];
    expect(connNotices).toHaveLength(1);
    expect(connNotices[0].text).toBe('OVERRIDDEN-CONN');

    // 6. Previously cached view re-localizes after defineI18n (including $t).
    const afterViewHtml = vm.runInContext(`pdlViewOf('test.delta.view', {})`, ctx) as string;
    expect(afterViewHtml).toContain('OVERRIDDEN-SECTION');
    expect(afterViewHtml).toContain('覆盖 Clowder');

    // 7. Runtime language switch re-localizes panels/titles/groups as well.
    vm.runInContext(
      `S.lang = 'en';
       pdlThemeRelocalize();`,
      ctx,
    );
    expect(vm.runInContext(`PANEL_VIEWS.ops[0]`, ctx)).toBe('EN-OVERRIDDEN-TITLE');
    expect(vm.runInContext(`PANEL_VIEWS.board[4]`, ctx)).toBe('Feature board: progress, claiming and assignment');
  });
});
