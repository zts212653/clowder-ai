// @vitest-environment node

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { chatModels } from '../chat-models';
import { scriptSources } from '../runtime';
import type { ChatPort } from '../types';
import { builtinThemes, defaultThemePdl } from './builtin-theme';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from './chat-fixture';
import { environmentSummaryFixture, settingsInput, systemSummaryFixture } from './owner-fixtures';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

async function bootPdl(options?: {
  threads?: ReturnType<typeof fixtureData>['threads'];
  projectNames?: Map<string, string>;
}) {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://pdl.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const errors = vi.spyOn(w.console, 'error').mockImplementation(() => {});
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  w.document.timeline = { currentTime: 0 };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { escape: (s: string) => s, supports: () => true };
  w.HTMLElement.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.showPopover = () => {};
  w.HTMLElement.prototype.hidePopover = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() };
  w.document.documentElement.style.setProperty('--hold-toast', defaultThemePdl().tokens.base['--hold-toast']);
  const context = dom.getInternalVMContext();
  {
    const appendToHead = w.document.head.appendChild.bind(w.document.head);
    w.document.head.appendChild = (node: Node) => {
      if (node.nodeName === 'STYLE') return node;
      const appended = appendToHead(node);
      if (node.nodeName === 'SCRIPT' && node.textContent) runInContext(node.textContent, context);
      return appended;
    };
  }
  for (const source of scriptSources) {
    runInContext(readFileSync(path.join(process.cwd(), 'public', source), 'utf8'), context, { filename: source });
  }
  const data = fixtureData();
  if (options?.threads) data.threads = options.threads;
  if (options?.projectNames) data.projectNames = options.projectNames;
  const ui = fixtureUi();
  Object.assign(data.cats[0], { clientId: 'openai', carrier: 'app_server' });

  const get = vi.fn<ChatPort['get']>(async (name) => {
    if (name === '/api/config/env-summary?surface=system') return systemSummaryFixture();
    if (name === '/api/config/env-summary') return environmentSummaryFixture();
    if (name === '/api/config/console-themes') return { themes: { active: 'sys:1', customs: [] } };
    if (name === '/api/console-themes/packages') return { packages: await builtinThemes.list() };
    if (name.startsWith('/api/console-themes/packages/'))
      return builtinThemes.read(name.slice('/api/console-themes/packages/'.length));
    if (name === '/api/config/chat-background') return { threads: {} };
    if (name === '/api/config/chat-background/images') return { images: [] };
    if (name === '/api/plugin-manager/plugins') return { plugins: [] };
    if (name === '/api/plugin-manager/pdl') return { fragments: {} };
    if (name === '/api/concierge/work/decisions')
      return { status: 'available', items: [], page: { offset: 0, limit: 20, hasMore: false } };
    if (name === '/api/concierge/confirmations') return { confirmations: [] };
    if (name === '/api/concierge/thread') return { threadId: null };
    if (name === '/api/concierge/work/mentions/last-handling') return { receipt: null };
    if (name === '/api/capabilities') return { items: [], allCats: [], knownProjectPaths: ['/workspace/main'] };
    if (name === '/api/skills') return { skills: [] };
    if (name === '/api/mount-rules') return { rules: null };
    if (name.startsWith('/api/rules/skill/')) return { path: 'cat-cafe-skills/skill-one/SKILL.md', content: '# Skill' };
    throw new Error('Unexpected read: ' + name);
  });
  const post = vi.fn<(name: string, params: Record<string, unknown>, body: unknown) => Promise<unknown>>(
    async (name, _params, body) =>
      name === '/api/drift/check'
        ? { projectRoot: (body as { projectPath?: string }).projectPath || '/workspace/main', result: { issues: [] } }
        : {},
  );
  const action = vi.fn<(name: string, args: Record<string, string>, element?: HTMLElement) => Promise<unknown>>(
    async () => undefined,
  );
  let input = fixtureInput(data) as Record<string, unknown>;
  const port = {
    needed: vi.fn(),
    threadId: data.threadId,
    exportReady: Promise.resolve(),
    state: ui,
    get data() {
      return input;
    },
    set data(value: Record<string, unknown>) {
      const project = value.project as Record<string, object>;
      input = {
        ...value,
        project: {
          ...project,
          ...('settings' in project ? { settings: { ...settingsInput(), ...project.settings } } : {}),
        },
      };
    },
    sidebarData: fixtureSidebar(data),
    models: vi.fn(() => {
      throw new Error('Settings VMs must read held data');
    }),
    get,
    post,
    action,
    file: (s: string) => s,
    richRender: async () => '',
    navResize: { width: () => 240, min: 160, max: () => 400 },
    attach() {},
    live: () => '',
  };
  await w.clowderChat.start(port, chatModels);
  await w.__settled();
  action.mockClear();
  return { dom, w, data, get, post, action, errors, port };
}

function makeBoard(knownProjectPaths = ['/workspace/main']) {
  return {
    items: [
      {
        id: 'collaborative-thinking',
        type: 'skill',
        source: 'cat-cafe',
        enabled: true,
        globalEnabled: true,
        category: 'Collaboration',
        description: 'Collaborative thinking skill',
        cats: { codex: true },
        mountPaths: ['claude', 'codex', 'gemini', 'kimi'],
        mounts: { claude: true, codex: true, gemini: false, kimi: true },
        mountHealth: {
          enabledMountPoints: ['claude', 'codex', 'gemini', 'kimi'],
          mountedCount: 3,
          requiredCount: 4,
          allMounted: false,
        },
        requiresMcp: [],
      },
    ],
    allCats: [{ catId: 'codex', displayName: 'Codex' }],
    knownProjectPaths,
  };
}

function makeStandardRules(enabledMap: Record<string, boolean>) {
  const paths: Record<string, string> = {
    claude: '.claude/skills',
    codex: '.codex/skills',
    gemini: '.gemini/skills',
    kimi: '.kimi-code/skills',
  };
  return {
    version: 1,
    mountPoints: Object.fromEntries(
      Object.entries(enabledMap).map(([id, enabled]) => [id, { enabled, path: paths[id] || `.${id}/skills` }]),
    ),
    customPaths: [{ alias: 'opencode', path: '.opencode/skills' }],
  };
}

describe('issue #2350: Skill mount counts, external project scope/drift, and Governance Project Skills', () => {
  it('reports enabled standard mount points from rules.mountPoints (4/4, 3/4, dynamic denominator, unknown on failure) in both list and detail', async () => {
    const { dom, w, get, errors } = await bootPdl({ threads: [] });
    const baseGet = get.getMockImplementation()!;
    let currentRules: unknown = makeStandardRules({ claude: true, codex: true, gemini: true, kimi: true });
    let failRules = false;

    get.mockImplementation(async (name, params) => {
      if (name === '/api/capabilities') return makeBoard();
      if (name === '/api/skills') return { skills: [] };
      if (name === '/api/mount-rules') {
        if (failRules) throw new Error('mount rules read failed');
        return { rules: currentRules };
      }
      if (name.startsWith('/api/rules/skill/'))
        return { path: 'cat-cafe-skills/collaborative-thinking/SKILL.md', content: '# Doc' };
      return baseGet(name, params);
    });

    try {
      // 1) All 4 enabled
      w.eval("go('skills')");
      await w.__settled();
      const listBtn4 = w.document.querySelector(
        '[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]',
      );
      expect(listBtn4?.textContent).toContain('已启用挂载点 4/4');
      expect(w.eval('VM.skills().items[0]')).toMatchObject({ mountCount: 3, mountTotal: 4 });

      w.eval("go('skill-0')");
      await w.__settled();
      const detailBtn4 = w.document.querySelector(
        '[data-view="page.skill"] [data-act="dialog"][data-kind="skillMounts"]',
      );
      expect(detailBtn4?.textContent).toContain('已启用挂载点 4/4');

      // 2) 3 enabled, 1 disabled
      currentRules = makeStandardRules({ claude: true, codex: true, gemini: true, kimi: false });
      w.eval("S.project='default';go('skills');api.send && null");
      await w.eval("A.setStatus({entity:'mountPoint',id:'kimi',v:'false'})");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('已启用挂载点 3/4');
      w.eval("go('skill-0')");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skill"] [data-act="dialog"][data-kind="skillMounts"]')?.textContent,
      ).toContain('已启用挂载点 3/4');

      // 3) Dynamic denominator (2 standard mount points, 1 enabled)
      currentRules = makeStandardRules({ claude: true, codex: false });
      await w.eval("A.capSkill({n:'collaborative-thinking'})");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('已启用挂载点 1/2');
      expect(
        w.document.querySelector('[data-view="page.skill"] [data-act="dialog"][data-kind="skillMounts"]')?.textContent,
      ).toContain('已启用挂载点 1/2');

      // 4) Rules read failure shows unknown (not stale count or 0/4)
      failRules = true;
      await w.eval("A.capSkill({n:'collaborative-thinking'})");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('已启用挂载点 未知');
      expect(
        w.document.querySelector('[data-view="page.skill"] [data-act="dialog"][data-kind="skillMounts"]')?.textContent,
      ).toContain('已启用挂载点 未知');

      // 5) English locale renders dynamic count and unknown cleanly
      w.eval("S.lang='en';render(true)");
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('Enabled mount points unknown');
      failRules = false;
      currentRules = makeStandardRules({ claude: true, codex: true, gemini: true, kimi: false });
      await w.eval("A.capSkill({n:'collaborative-thinking'})");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('Enabled mount points 3/4');

      // 6) Legacy rules.mounts fallback still computes enabled/total if mountPoints is absent
      w.eval("S.lang='zh'");
      currentRules = { mounts: { claude: true, codex: false, gemini: true } };
      await w.eval("A.capSkill({n:'collaborative-thinking'})");
      await w.__settled();
      expect(
        w.document.querySelector('[data-view="page.skills"] [data-act="dialog"][data-kind="mountRules"]')?.textContent,
      ).toContain('已启用挂载点 2/3');

      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('merges visible external thread projects into Skill scope, totalProjects, and global drift, isolates inaccessible paths, and keeps unconfigured projects zero-write with optional governance entry', async () => {
    const baseThread = fixtureData().threads[0];
    const threads = [
      { ...baseThread, id: 't-main', projectPath: '/workspace/main' },
      { ...baseThread, id: 't-unnamed', projectPath: '/external/alpha-app' },
      { ...baseThread, id: 't-dup', projectPath: '/other/alpha-app' },
      { ...baseThread, id: 't-mounted', projectPath: '/external/mounted-repo' },
      { ...baseThread, id: 't-gone', projectPath: '/external/gone-repo' },
      { ...baseThread, id: 't-default', projectPath: 'default' },
      { ...baseThread, id: 't-deleted', projectPath: '/external/trashed-repo', deletedAt: 1700000000000 },
    ];
    const { dom, w, get, post, action, errors } = await bootPdl({
      threads,
      projectNames: new Map([['/external/mounted-repo', 'Mounted Repo']]),
    });
    const baseGet = get.getMockImplementation()!;
    const capCalls: Array<Record<string, unknown> | undefined> = [];

    get.mockImplementation(async (name, params) => {
      if (name === '/api/capabilities') {
        capCalls.push(params as Record<string, unknown> | undefined);
        const projectPath = (params as { projectPath?: string } | undefined)?.projectPath;
        if (!projectPath || projectPath === '/workspace/main') return makeBoard(['/workspace/main']);
        if (projectPath === '/external/alpha-app') {
          return {
            status: 'absent',
            reason: 'config_missing',
            items: [],
            allCats: [{ catId: 'codex', displayName: 'Codex' }],
            knownProjectPaths: ['/workspace/main', '/external/alpha-app'],
          };
        }
        if (projectPath === '/external/mounted-repo') return makeBoard(['/workspace/main', '/external/mounted-repo']);
        if (projectPath === '/external/gone-repo') throw new Error('Invalid project path');
      }
      if (name === '/api/skills') return { skills: [] };
      if (name === '/api/mount-rules')
        return { rules: makeStandardRules({ claude: true, codex: true, gemini: true, kimi: true }) };
      return baseGet(name, params);
    });

    const driftCalls: Array<{ type: string; projectPath?: string }> = [];
    const resolveCalls: Array<{ type: string; projectPath?: string }> = [];
    post.mockImplementation(async (name, _params, body) => {
      const payload = body as { type: string; projectPath?: string };
      if (name === '/api/drift/check') {
        driftCalls.push(payload);
        if (payload.projectPath === '/external/gone-repo') throw new Error('Invalid project path');
        return {
          projectRoot: payload.projectPath || '/workspace/main',
          result: {
            issues:
              payload.projectPath === '/external/mounted-repo'
                ? [{ id: 'collaborative-thinking', issueType: 'mount-missing', message: 'gemini 未挂载' }]
                : [],
          },
        };
      }
      if (name === '/api/drift/resolve') {
        resolveCalls.push(payload);
        return { action: 'sync' };
      }
      return {};
    });

    try {
      w.eval("go('skills')");
      await w.__settled();

      const vm = w.eval('VM.skills()');
      const projectIds = vm.projects.map((p: { id: string }) => p.id);
      expect(projectIds).toEqual([
        '/workspace/main',
        '/external/alpha-app',
        '/other/alpha-app',
        '/external/mounted-repo',
        '/external/gone-repo',
      ]);
      expect(vm.totalProjects).toBe(5);
      // Scope select renders non-empty labels including unnamed and disambiguated duplicates
      const optionLabels = (Array.from(w.document.querySelectorAll('#cap-proj option')) as Element[]).map(
        (opt) => opt.textContent?.trim() || '',
      );
      expect(optionLabels).toContain('alpha-app · external');
      expect(optionLabels).toContain('alpha-app · other');
      expect(optionLabels).toContain('Mounted Repo');

      // Global drift check covers default + ALL merged projects (not just runtime root)
      const requestedProjectPaths = driftCalls.filter((c) => c.type === 'skill').map((c) => c.projectPath || 'default');
      expect(requestedProjectPaths).toEqual([
        'default',
        '/workspace/main',
        '/external/alpha-app',
        '/other/alpha-app',
        '/external/mounted-repo',
        '/external/gone-repo',
      ]);
      // Valid projects still succeeded and inaccessible project is reported separately
      expect(vm.sync.projectCount).toBe(1);
      expect(vm.sync.inaccessibleCount).toBe(1);
      expect(vm.sync.inaccessibleProjects).toMatchObject([{ path: '/external/gone-repo' }]);

      // Drift sync dialog resolves ONLY reachable projects with drift issues (never clean or inaccessible repos)
      await w.eval("A.capSync({k:'skill',all:'1'})");
      await w.__settled();
      await w.eval('dialogSubmit()');
      await w.__settled();
      expect(resolveCalls.map((c) => c.projectPath)).toEqual(['/external/mounted-repo']);
      resolveCalls.length = 0;

      // Viewing an unconfigured external project uses readOnly=1 (zero-write) and displays optional Governance install entry
      await w.eval("CHANGES.capProject({target:{value:'/external/alpha-app'}})");
      await w.__settled();
      expect(capCalls.at(-1)).toMatchObject({ projectPath: '/external/alpha-app', readOnly: '1' });
      expect(w.eval('VM.skills().unconfigured')).toBe(true);
      expect(w.eval('VM.skills().canOpenGovernance')).toBe(true);
      expect(w.document.querySelector('[data-view="page.skills"] [data-act="capOpenGov"]')).not.toBeNull();
      // Zero write actions triggered while browsing
      expect(action.mock.calls.some(([name]) => name === 'capabilitySave' || name === 'mountRulesSave')).toBe(false);
      expect(resolveCalls).toHaveLength(0);

      // Clicking optional Governance install entry opens Governance detail for that project with zero writes
      await w.eval("A.capOpenGov({path:'/external/alpha-app'})");
      await w.__settled();
      expect(w.eval('S.ws.opsView')).toBe('gov');
      expect(w.eval('S.ws.govPath')).toBe('/external/alpha-app');
      expect(action.mock.calls.some(([name]) => name === 'wsGovPrev' || name === 'wsGovApply')).toBe(false);

      // Viewing an already-mounted external project works via readOnly=1
      w.eval("go('skills')");
      await w.__settled();
      await w.eval("CHANGES.capProject({target:{value:'/external/mounted-repo'}})");
      await w.__settled();
      expect(capCalls.at(-1)).toMatchObject({ projectPath: '/external/mounted-repo', readOnly: '1' });
      expect(w.eval('VM.skills().unconfigured')).toBe(false);
      expect(w.eval('VM.skills().items')).toHaveLength(1);

      // Viewing an invalid/moved path keeps scope options usable and surfaces unavailability
      await w.eval("CHANGES.capProject({target:{value:'/external/gone-repo'}})");
      await w.__settled();
      expect(w.eval('VM.skills().projectUnavailable')).toBe(true);
      expect(w.eval('VM.skills().projects').map((p: { id: string }) => p.id)).toContain('/workspace/main');

      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('allows selecting Project Skills alone in Governance detail, wires ws-gov-sk input, validates skillId+provider, and previews/confirms exact selection', async () => {
    const { dom, w, port, action, errors } = await bootPdl();
    const opsState = {
      read: {
        key: JSON.stringify(['gov', 'overview', '', '', 7, '', null, 'chat', 1]),
        load: '',
        value: {
          governance: [
            {
              projectPath: '/external/alpha-app',
              status: 'never-synced',
              packVersion: null,
              lastSyncedAt: null,
              findings: [],
            },
          ],
          brake: { enabled: false, thresholdMinutes: 90, mode: 'gentle' },
        },
      },
      governance: null as null | {
        path: string;
        operation: 'install' | 'cleanup';
        selection: Record<string, unknown>;
        report: { previewChecksum: string; actions: Array<{ action: string; file: string; reason: string }> };
      },
      rescueRun: null,
      profiles: [],
      writing: false,
    };
    const pushOps = () => {
      const project = port.data.project as Record<string, object>;
      port.data = { ...port.data, project: { ...project, ops: { ...opsState } } };
      w.clowderChat.update(port);
    };

    try {
      w.eval("S.ws.opsView='gov';S.ws.govPath='/external/alpha-app';S.ws.gov={};");
      opsState.read.key = w.eval(
        "JSON.stringify([S.ws.opsView, S.ws.obsV, S.ws.toolCat, S.ws.toolType, S.ws.toolRange, '', S.ws.rtView, S.ws.rtTab || 'chat', S.ws.rtPage || 1])",
      );
      pushOps();
      w.eval("const html = pdlView('cafe.ws.ops'); document.getElementById('app').innerHTML = html;");

      // Project Skills row MUST expose a checkbox for ws.gov.skills AND wire #ws-gov-sk to opsGovSkills
      const skillsCheck = w.document.querySelector('[data-act="pick"][data-path="ws.gov"][data-id="skills"]');
      expect(skillsCheck).not.toBeNull();
      const skillInput = w.document.getElementById('ws-gov-sk') as HTMLInputElement | null;
      expect(skillInput).not.toBeNull();
      expect(skillInput?.dataset.input).toBe('opsGovSkills');

      const previewBtn = () =>
        (Array.from(w.document.querySelectorAll('button')) as HTMLButtonElement[]).find((b) =>
          b.textContent?.includes('预览改动'),
        ) || null;
      const isPreviewDisabled = () => {
        const b = previewBtn();
        return !!b && (b.disabled || b.getAttribute('aria-disabled') === 'true');
      };
      expect(previewBtn()).not.toBeNull();
      expect(isPreviewDisabled()).toBe(true);
      expect(previewBtn()?.dataset.tip).toContain('先勾选要安装的项');

      // Checking ONLY Project Skills without skill ID and provider keeps preview disabled with skills tip
      w.eval("A.pick({path:'ws.gov',id:'skills'})");
      w.eval("document.getElementById('app').innerHTML = pdlView('cafe.ws.ops');");
      expect(w.eval('S.ws.gov.skills')).toBe(true);
      expect(isPreviewDisabled()).toBe(true);
      expect(previewBtn()?.dataset.tip).toContain('Skill ID');

      // Typing skill ID alone (no provider) still keeps preview disabled
      const inputEl = w.document.getElementById('ws-gov-sk') as HTMLInputElement;
      inputEl.value = 'collaborative-thinking';
      inputEl.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      w.eval("document.getElementById('app').innerHTML = pdlView('cafe.ws.ops');");
      expect(w.eval('S.ws.gov.sk')).toBe('collaborative-thinking');
      expect(isPreviewDisabled()).toBe(true);

      // Checking Gemini provider enables preview with ONLY Project Skills selected
      w.eval("A.pick({path:'ws.gov',id:'pv-gemini'})");
      w.eval("document.getElementById('app').innerHTML = pdlView('cafe.ws.ops');");
      expect(isPreviewDisabled()).toBe(false);
      expect(previewBtn()?.dataset.act).toBe('wsGovPrev');
      expect(previewBtn()?.dataset.v).toBe('add');

      // Clearing skill ID disables preview again even when Gemini is checked
      const inputEl2 = w.document.getElementById('ws-gov-sk') as HTMLInputElement;
      inputEl2.value = '   ';
      inputEl2.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      w.eval("document.getElementById('app').innerHTML = pdlView('cafe.ws.ops');");
      expect(isPreviewDisabled()).toBe(true);

      // Checking guide alongside incomplete skills still disables preview
      w.eval("A.pick({path:'ws.gov',id:'guide'})");
      w.eval("document.getElementById('app').innerHTML = pdlView('cafe.ws.ops');");
      expect(isPreviewDisabled()).toBe(true);

      expect(action).toHaveBeenCalledWith('opsGovSelection', {}, undefined);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('localizes MCP drift issue types (global-new, project-orphan, config-mismatch) in zh and en while preserving raw issue values for actions', async () => {
    const baseThread = fixtureData().threads[0];
    const { dom, w, get, post, errors } = await bootPdl({
      threads: [{ ...baseThread, id: 't-mcp', projectPath: '/external/mcp-repo' }],
      projectNames: new Map([['/external/mcp-repo', 'MCP Repo']]),
    });
    const baseGet = get.getMockImplementation()!;
    get.mockImplementation(async (name, params) => {
      if (name === '/api/capabilities') return makeBoard(['/workspace/main', '/external/mcp-repo']);
      if (name === '/api/skills') return { skills: [] };
      if (name === '/api/mount-rules')
        return { rules: makeStandardRules({ claude: true, codex: true, gemini: true, kimi: true }) };
      return baseGet(name, params);
    });

    const rawIssues = [
      { id: 'mcp-added', issueType: 'global-new', message: '全局新增了 MCP「mcp-added」，项目尚未同步' },
      { id: 'mcp-orphan', issueType: 'project-orphan', message: 'MCP「mcp-orphan」在全局已不存在，疑似残留配置' },
      {
        id: 'mcp-diff',
        issueType: 'config-mismatch',
        message: 'MCP「mcp-diff」项目配置与全局不一致',
        hasOverride: true,
      },
    ];
    const resolveCalls: Array<Record<string, unknown>> = [];
    post.mockImplementation(async (name, _params, body) => {
      const payload = body as { type: string; projectPath?: string };
      if (name === '/api/drift/check') {
        return {
          projectRoot: payload.projectPath || '/workspace/main',
          result: {
            issues: payload.type === 'mcp' && payload.projectPath === '/external/mcp-repo' ? rawIssues : [],
          },
        };
      }
      if (name === '/api/drift/resolve') {
        resolveCalls.push(payload as Record<string, unknown>);
        return { action: 'sync' };
      }
      return {};
    });

    try {
      w.eval("go('mcp')");
      await w.__settled();

      // Open MCP drift dialog in Chinese (default)
      await w.eval("A.capSync({k:'mcp',all:'1'})");
      await w.__settled();

      const modalText = () => w.document.querySelector('[data-pop="dialog"]')?.textContent || '';
      const zhText = modalText();
      expect(zhText).toContain('全局新增 · 全局新增了 MCP「mcp-added」，项目尚未同步');
      expect(zhText).toContain('残留配置 · MCP「mcp-orphan」在全局已不存在，疑似残留配置');
      expect(zhText).toContain('配置不一致 · MCP「mcp-diff」项目配置与全局不一致');
      expect(zhText).not.toContain('global-new');
      expect(zhText).not.toContain('project-orphan');
      expect(zhText).not.toContain('config-mismatch');

      // Switch to English and re-render the open dialog
      w.eval("S.lang='en';render(true)");
      const enText = modalText();
      expect(enText).toContain('Added globally · 全局新增了 MCP「mcp-added」，项目尚未同步');
      expect(enText).toContain('Residual configuration · MCP「mcp-orphan」在全局已不存在，疑似残留配置');
      expect(enText).toContain('Configuration mismatch · MCP「mcp-diff」项目配置与全局不一致');
      expect(enText).not.toContain('global-new');
      expect(enText).not.toContain('project-orphan');
      expect(enText).not.toContain('config-mismatch');

      // Drift model normalizes `type` for localization while preserving raw `issue` types and raw issue objects
      const dialogItems = w.eval("S.dialog.args.nodes['/external/mcp-repo']");
      expect(dialogItems).toEqual([
        {
          dir: false,
          name: 'mcp-added',
          type: 'global_added',
          issue: 'global-new',
          text: '全局新增了 MCP「mcp-added」，项目尚未同步',
          ov: false,
        },
        {
          dir: false,
          name: 'mcp-orphan',
          type: 'residual_config',
          issue: 'project-orphan',
          text: 'MCP「mcp-orphan」在全局已不存在，疑似残留配置',
          ov: false,
        },
        {
          dir: false,
          name: 'mcp-diff',
          type: 'config_mismatch',
          issue: 'config-mismatch',
          text: 'MCP「mcp-diff」项目配置与全局不一致',
          ov: true,
        },
      ]);
      // Original raw issue objects from API must remain unmutated
      expect(rawIssues.map((i) => i.issueType)).toEqual(['global-new', 'project-orphan', 'config-mismatch']);
      // Sync VM also exposes normalized `type` + preserved raw `issue`
      expect(w.eval("VM.mcp().sync.nodes['/external/mcp-repo']")).toEqual(dialogItems);

      // Confirming the dialog still resolves the project via /api/drift/resolve
      await w.eval('dialogSubmit()');
      await w.__settled();
      expect(resolveCalls).toEqual([
        {
          type: 'mcp',
          projectPath: '/external/mcp-repo',
          action: 'sync',
          conflictPolicy: 'use-global',
        },
      ]);

      // Adversarial/unknown or Object.prototype property names pass through normalizeDriftIssueType safely
      post.mockImplementation(async (name, _params, body) => {
        const payload = body as { type: string; projectPath?: string };
        if (name === '/api/drift/check') {
          return {
            projectRoot: payload.projectPath || '/workspace/main',
            result: {
              issues:
                payload.type === 'mcp' && payload.projectPath === '/external/mcp-repo'
                  ? [
                      { id: 'mcp-proto', issueType: 'toString', message: 'proto key' },
                      { id: 'mcp-unknown', issueType: 'custom-unknown', message: 'unknown kind' },
                    ]
                  : [],
            },
          };
        }
        return {};
      });
      await w.eval("A.capSync({k:'mcp',s:'/external/mcp-repo'})");
      await w.__settled();
      const edgeItems = w.eval("S.dialog.args.nodes['/external/mcp-repo']");
      expect(edgeItems).toEqual([
        {
          dir: false,
          name: 'mcp-proto',
          type: 'toString',
          issue: 'toString',
          text: 'proto key',
          ov: false,
        },
        {
          dir: false,
          name: 'mcp-unknown',
          type: 'custom-unknown',
          issue: 'custom-unknown',
          text: 'unknown kind',
          ov: false,
        },
      ]);
      expect(typeof edgeItems[0].type).toBe('string');
      expect(modalText()).toContain('custom-unknown · unknown kind');

      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
});
