import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from '../../../src/pdl/__tests__/chat-fixture';
import {
  environmentSummaryFixture,
  settingsInput,
  systemSummaryFixture,
} from '../../../src/pdl/__tests__/owner-fixtures';
import { chatModels } from '../../../src/pdl/chat-models';

(async () => {
  const w = window as any,
    data = fixtureData(),
    state = fixtureUi();
  state.draft = { 'chat-input': data.input };
  const input = fixtureInput(data);
  input.project.settings = settingsInput();
  w.themeCalls = [];
  w.ownerThemes = null;
  const port = {
    threadId: data.threadId,
    data: input,
    state,
    sidebarData: fixtureSidebar(data),
    models: chatModels,
    exportReady: Promise.resolve(),
    needed() {},
    attach() {},
    live() {
      return '';
    },
    file: (p: string) => p,
    terminal: async () => ({ write() {}, reset() {}, set() {}, fit() {}, dispose() {}, onData() {}, onResize() {} }),
    richRender: async () => '',
    navResize: { width: () => 240, min: 160, max: () => 400 },
    async get(path: string, params?: Record<string, string>) {
      w.themeCalls.push(path);
      if (path.startsWith('/api/plugin-manager/') || path.startsWith('/api/plugins/')) {
        const url = new URL(path, location.origin);
        if (params && Object.keys(params).length) url.search = new URLSearchParams(params).toString();
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Plugin fixture HTTP ${response.status}`);
        return response.json();
      }
      if (path === '/api/config/console-themes') return { themes: w.ownerThemes };
      if (path.startsWith('/api/console-themes/packages')) return (await fetch(path)).json();
      if (path === '/api/config/env-summary') return environmentSummaryFixture();
      if (path === '/api/config/env-summary?surface=system') return systemSummaryFixture();
      if (path === '/api/config/chat-background/images') return { images: [] };
      if (path === '/api/config/chat-background') return { threads: {} };
      if (path === '/api/accounts') return { providers: [] };
      if (path.endsWith('/members')) return { selection: { members: [] } };
      if (path === '/api/concierge/work/decisions')
        return { status: 'available', items: [], page: { offset: 0, limit: 20, hasMore: false } };
      if (path === '/api/concierge/confirmations') return { confirmations: [] };
      if (path === '/api/concierge/thread') return { threadId: null };
      if (path === '/api/concierge/work/mentions/last-handling') return { receipt: null };
    },
    async post(path: string, _params: any, body: any) {
      if (path === '/api/config/console-themes') w.ownerThemes = body.themes;
      if (path.startsWith('/api/plugin-manager/') || path.startsWith('/api/plugins/')) {
        const response = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`Plugin fixture HTTP ${response.status}`);
        return response.json();
      }
      return {};
    },
    async action(name: string, args: any) {
      w.themeActions.push({ name, args });
      if (name === 'settingsPluginsRead') {
        const plugins = await port.get('/api/plugin-manager/plugins');
        const project = port.data.project;
        port.data = { ...port.data, project: { ...project, settings: { ...project.settings, plugins } } };
        w.clowderChat.update(port);
        return plugins;
      }
      return true;
    },
  };
  w.themeActions = [];
  w.fixturePort = port;
  await w.clowderChat.start(port, chatModels);
  w.themeReady = true;
})().catch((error) => {
  (window as any).themeError = String(error.stack || error);
  console.error(error);
});
