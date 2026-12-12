// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { builtinThemes } from './builtin-theme';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');
const loadOrder = JSON.parse(readFileSync('public/pdl/load-order.json', 'utf8')) as { scripts: string[] };

async function bootGovernanceRuntime() {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'http://console.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  const evaluate = (source: string) => runInContext(source, dom.getInternalVMContext());
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { supports: () => true, escape: (value: string) => value };
  w.requestAnimationFrame = () => 0;
  w.document.timeline = { currentTime: 0 };
  w.document.fonts = { ready: Promise.resolve() };
  w.document.getAnimations = () => [];
  w.HTMLElement.prototype.getAnimations = () => [];
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = w.ResizeObserver;
  for (const script of loadOrder.scripts) {
    evaluate(readFileSync(path.join('public/pdl', script), 'utf8'));
  }
  evaluate(readFileSync('public/pdl-app/owner-projections.js', 'utf8'));
  const defaultPack = await builtinThemes.read('default');
  evaluate(`pdlPackApply(${JSON.stringify(defaultPack)})`);
  evaluate(
    `WHO_DATA.me = function () { return { timeZone: 'UTC' }; }; ioNow = function () { return ${Date.UTC(2026, 11, 9, 12, 0, 0)}; }; STATE_ROOTS.cs = function () { return {}; }; chatDataSnapshot = { chat: { cats: [], threadId: null }, project: {} }; sidebarSnapshot = { threads: [] };`,
  );
  return { dom, evaluate };
}

function collectAtFields(node: unknown, out = new Set<string>()): Set<string> {
  if (typeof node === 'string') {
    const match = node.match(/^!?@([A-Za-z0-9_]+)/);
    if (match) out.add(match[1]);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectAtFields(item, out);
    return out;
  }
  for (const value of Object.values(node)) collectAtFields(value, out);
  return out;
}

describe('external project governance list, detail, and preview row alignment (#2330)', () => {
  it('aligns ops.governProject template fields with owner-projections and opens project details on click', async () => {
    const { dom, evaluate } = await bootGovernanceRuntime();
    try {
      const projects = [
        {
          projectPath: '/external/synced-app',
          status: 'healthy',
          packVersion: '1.4.1',
          lastSyncedAt: Date.UTC(2026, 11, 9, 10, 30, 0),
          findings: [],
        },
        {
          projectPath: '/external/stale-app',
          status: 'stale',
          packVersion: '1.3.0',
          lastSyncedAt: Date.UTC(2026, 11, 8, 9, 15, 0),
          findings: [],
        },
        {
          projectPath: '/external/clean-app',
          status: 'never-synced',
          packVersion: null,
          lastSyncedAt: null,
          findings: [],
        },
      ];
      const opsKey = JSON.stringify(['gov', undefined, undefined, undefined, undefined, null, undefined, 'chat', 1]);

      const listProjection = evaluate(`
        S.ws = { opsView: 'gov', govPath: null, gov: {} };
        projectOps({ read: { key: ${JSON.stringify(opsKey)}, load: '', value: { governance: ${JSON.stringify(projects)} } } })
      `);
      const rows = listProjection.cafeWsOps.gov.rows;
      expect(rows).toHaveLength(3);

      // Every @field referenced by ops.governProject must exist on each projected row.
      const rowTemplate = JSON.parse(evaluate("JSON.stringify(PDL_ROWS['ops.governProject'])"));
      const templateFields = collectAtFields(rowTemplate);
      for (const field of templateFields) {
        for (const row of rows) {
          expect(Object.hasOwn(row, field), `missing field "${field}" on projected row`).toBe(true);
        }
      }

      // Render list rows with the real PDL engine and verify status, sync time, and govOpen args.
      const renderedRows: string[] = evaluate(`
        (function () {
          const rows = ${JSON.stringify(rows)};
          return rows.map(function (row) { return pvRowHtml('ops.governProject', row, {}); });
        })()
      `);
      expect(renderedRows[0]).toContain('/external/synced-app');
      expect(renderedRows[0]).toContain('已安装');
      expect(renderedRows[0]).toContain('1.4.1');
      expect(renderedRows[0]).toContain('10:30');
      expect(renderedRows[0]).toContain('data-act="govOpen"');
      expect(renderedRows[0]).toContain('data-v="/external/synced-app"');

      expect(renderedRows[1]).toContain('旧版本');
      expect(renderedRows[1]).toContain('1.3.0');
      expect(renderedRows[1]).toContain('09:15');

      expect(renderedRows[2]).toContain('未安装');
      expect(renderedRows[2]).not.toContain('上次同步');
      expect(renderedRows[2]).toContain('data-v="/external/clean-app"');

      // Selecting a row via the govOpen arg value resolves gov.d and renders its detail head cleanly.
      const detailProjection = evaluate(`
        S.ws = { opsView: 'gov', govPath: '/external/synced-app', gov: { guide: true } };
        projectOps({ read: { key: ${JSON.stringify(opsKey)}, load: '', value: { governance: ${JSON.stringify(projects)} } } })
      `);
      expect(detailProjection.cafeWsOps.gov.d.path).toBe('/external/synced-app');
      expect(detailProjection.cafeWsOps.gov.d.status).toBe('healthy');
      expect(detailProjection.cafeWsOps.gov.d.uninstalled).toBe(false);

      const detailHtml: string = evaluate(`pdlViewOf('cafe.ws.ops', ${JSON.stringify(detailProjection.cafeWsOps)})`);
      expect(detailHtml).toContain('/external/synced-app');
      expect(detailHtml).toContain('已安装 · 版本 1.4.1');
      expect(detailHtml).not.toContain('[object Object]');

      // Cleaned/never-synced detail marks uninstalled and omits empty version text.
      const cleanDetailProjection = evaluate(`
        S.ws = { opsView: 'gov', govPath: '/external/clean-app', gov: {} };
        projectOps({ read: { key: ${JSON.stringify(opsKey)}, load: '', value: { governance: ${JSON.stringify(projects)} } } })
      `);
      expect(cleanDetailProjection.cafeWsOps.gov.d.uninstalled).toBe(true);
      const cleanDetailHtml: string = evaluate(
        `pdlViewOf('cafe.ws.ops', ${JSON.stringify(cleanDetailProjection.cafeWsOps)})`,
      );
      expect(cleanDetailHtml).toContain('未安装');
      expect(cleanDetailHtml).not.toContain('版本 null');
    } finally {
      dom.window.close();
    }
  });

  it('translates all BootstrapAction preview operations in ops.governPatch for zh and en', async () => {
    const { dom, evaluate } = await bootGovernanceRuntime();
    try {
      const actions = [
        { file: 'AGENTS.md', action: 'created', reason: 'new guide' },
        { file: 'docs/SOP.md', action: 'updated', reason: 'updated template' },
        { file: '.claude/skills/tdd', action: 'symlinked', reason: 'linked skill' },
        { file: 'CLAUDE.md', action: 'skipped', reason: 'already exists' },
        { file: 'GEMINI.md', action: 'deleted', reason: 'removed generated file' },
      ];
      const opsKey = JSON.stringify(['gov', undefined, undefined, undefined, undefined, null, undefined, 'chat', 1]);
      const projection = evaluate(`
        S.ws = { opsView: 'gov', govPath: '/ext/repo', gov: { guide: true } };
        projectOps({
          read: { key: ${JSON.stringify(opsKey)}, load: '', value: { governance: [{ projectPath: '/ext/repo', status: 'healthy', packVersion: '1.4.1', lastSyncedAt: 1, findings: [] }] } },
          governance: { path: '/ext/repo', operation: 'install', report: { actions: ${JSON.stringify(actions)} } }
        })
      `);
      const patchRows = projection.cafeWsOps.gov.d.prev.rows;

      const zhRendered: string[] = evaluate(
        `(${JSON.stringify(patchRows)}).map(function (row) { return pvRowHtml('ops.governPatch', row, {}); })`,
      );
      expect(zhRendered[0]).toContain('将创建');
      expect(zhRendered[1]).toContain('将更新');
      expect(zhRendered[2]).toContain('将链接');
      expect(zhRendered[3]).toContain('已跳过');
      expect(zhRendered[4]).toContain('将删除');
      for (const [index, rawAction] of ['created', 'updated', 'symlinked', 'skipped', 'deleted'].entries()) {
        expect(zhRendered[index]).not.toContain(`>${rawAction}<`);
      }

      evaluate("S.lang = 'en';");
      const enRendered: string[] = evaluate(
        `(${JSON.stringify(patchRows)}).map(function (row) { return pvRowHtml('ops.governPatch', row, {}); })`,
      );
      expect(enRendered[0]).toContain('Will create');
      expect(enRendered[1]).toContain('Will update');
      expect(enRendered[2]).toContain('Will link');
      expect(enRendered[3]).toContain('Skipped');
      expect(enRendered[4]).toContain('Will delete');
    } finally {
      dom.window.close();
    }
  });
});
