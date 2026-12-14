import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import { apiFetch } from '@/utils/api-client';
import { MEMBER_SETUP_ACCOUNTS_PATH } from '../hub-cat-editor.agy';
import { initialState } from '../hub-cat-editor.model';
import { MemberSettingsPage } from '../settings/members/MemberSettingsPage';
import type { RuntimeChoice } from '../settings/members/member-runtime-draft';
import { writeShellLanguage } from '../shell/shell-language';

const language = vi.hoisted(() => ({ value: 'zh' }));
vi.mock('@/utils/api-client', () => ({
  apiFetch: vi.fn(),
  sendMemberSaveDiagnostics: vi.fn(async () => new Response(null, { status: 204 })),
  API_URL: 'isolated-agy-settings',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(`lang=${language.value}`),
}));
const profile = {
  enabled: true,
  carrier: 'native' as const,
  profileId: 'argon-isolated',
  homeRoot: '/isolated/profiles',
  model: 'gemini-4-argon-high',
  autoApprove: false,
};
const nativeCat = {
  id: 'gemini-argon',
  displayName: '暹罗猫 Argon',
  avatar: '/avatars/default.png',
  roleDescription: 'isolated fixture',
  personality: '',
  clientId: 'google',
  carrier: 'cli',
  configurationSource: 'native_tool',
  defaultModel: profile.model,
  agyProfile: profile,
  color: { primary: '#123456', secondary: '#abcdef' },
  mentionPatterns: ['@gemini-argon'],
  configurationRevision: 'before',
} as CatData;
let host: HTMLDivElement, root: Root, stored: CatData;
const saved = vi.fn(async () => {});
const writes: Record<string, unknown>[] = [];
let providers: Record<string, unknown>[] = [];
let runtimes: RuntimeChoice[] = [];
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  language.value = 'zh';
  writeShellLanguage('zh');
  writes.length = 0;
  providers = [];
  runtimes = [{ id: 'codex', label: 'Codex', clientId: 'openai', installed: true, models: [] }];
  stored = nativeCat;
  saved.mockClear();
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats/runtime-models') return Response.json({ status: 'configured', models: [] });
    if (init?.method === 'PATCH' || init?.method === 'POST') {
      expect(path).toBe(init.method === 'POST' ? '/api/cats' : '/api/cats/gemini-argon');
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push(body);
      stored = { ...stored, ...body, configurationRevision: 'after' } as CatData;
      return Response.json({ cat: stored });
    }
    expect(init?.method ?? 'GET').toBe('GET');
    return Response.json(
      path === MEMBER_SETUP_ACCOUNTS_PATH
        ? { providers, projectPath: '/isolated' }
        : path === '/api/session'
          ? { userId: 'fixture' }
          : path === '/api/cat-templates'
            ? { templates: [] }
            : path === '/api/cats/native-runtimes'
              ? { runtimes }
              : { status: 'configured', models: [], cats: [] },
    );
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

it.each([
  ['custom-login', []],
  ['gemini', [{ id: 'gemini', clientId: 'google', authType: 'oauth', models: [profile.model] }]],
])('creates a manual AGY Native member using %s and an explicit model', async (accountRef, builtins) => {
  providers = [
    { id: 'overrides', clientId: 'google', authType: 'oauth', envVars: { EXAMPLE: 'fixture' } },
    {
      id: 'custom-login',
      clientId: 'google',
      authType: 'oauth',
      displayName: 'Personal login',
      models: [profile.model],
    },
    ...builtins,
  ];
  await render(null);
  const name = Array.from(host.querySelectorAll('label'))
    .find((label) => label.textContent === '名字')
    ?.querySelector('input');
  expect(name).toBeDefined();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(name, 'AGY teammate');
    name?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await select('使用工具', 'manual:google');
  expect(host.querySelector('select[aria-label="AGY 登录方式"]')).toHaveProperty('value', 'local');
  await select('AGY 登录方式', 'isolated');
  const connection = host.querySelector<HTMLSelectElement>('select[aria-label="使用连接"]');
  expect(connection).toHaveProperty('value', accountRef);
  if (accountRef === 'gemini') {
    expect(connection?.selectedOptions[0]?.textContent).toBe('使用隔离 Profile 的个人登录');
  }
  expect(host.querySelector('option[value="overrides"]')).toBeNull();
  expect(host.textContent).toContain('思考强度可留空');
  await click('添加伙伴');
  expect(host.textContent).toContain('模型需填写实际模型 ID');
  expect(writes).toHaveLength(0);
  await act(async () => host.querySelector<HTMLButtonElement>('[role="combobox"]')?.click());
  await click(profile.model);
  await click('添加伙伴');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    clientId: 'google',
    carrier: 'cli',
    configurationSource: 'managed_account',
    accountRef,
    defaultModel: profile.model,
    agyProfile: { carrier: 'native', model: profile.model, autoApprove: false },
  });
  expect(writes[0].agyProfile).not.toHaveProperty('trustedWorkspaces');
  expect(writes[0]).not.toHaveProperty('cli.effort');
});

it.each([
  'native_tool',
  'managed_account',
] as const)('restores an unbound %s AGY Native draft with the default login and its saved model', async (configurationSource) => {
  providers = [{ id: 'gemini', clientId: 'google', authType: 'oauth', models: [profile.model] }];
  sessionStorage.setItem(
    'member-draft:v1:isolated-agy-settings:fixture:/isolated:new',
    JSON.stringify({
      version: 1,
      baseline: null,
      templateId: null,
      section: 'runtime',
      form: {
        ...initialState(),
        name: 'Draft AGY',
        catId: 'draft-agy',
        clientId: 'google',
        carrier: 'cli',
        agyNativeEnabled: true,
        configurationSource,
        accountRef: '',
        defaultModel: profile.model,
      },
    }),
  );
  await render(null);
  expect(host.querySelector('select[aria-label="AGY 登录方式"]')).toHaveProperty('value', 'local');
  expect(host.querySelector('select[aria-label="使用连接"]')).toBeNull();
  await click('添加伙伴');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    name: 'Draft AGY',
    configurationSource: 'native_tool',
    defaultModel: profile.model,
    agyProfile: { loginMode: 'local' },
  });
  expect(writes[0]).not.toHaveProperty('accountRef');
});

it.each([
  'gemini',
  'personal-login',
])('restores a saved isolated login using %s after toggling back', async (accountRef) => {
  providers = ['gemini', 'personal-login'].map((id) => ({ id, clientId: 'google', authType: 'oauth' }));
  stored = { ...nativeCat, configurationSource: 'managed_account', accountRef };
  await render();
  await select('AGY 登录方式', 'local');
  expect(host.querySelector('select[aria-label="使用连接"]')).toBeNull();
  await select('AGY 登录方式', 'isolated');
  expect(host.querySelector('select[aria-label="使用连接"]')).toHaveProperty('value', accountRef);
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  expect(writes).toHaveLength(0);
});

it('shows and validates the missing connection when editing a local member to use an isolated login', async () => {
  stored = {
    ...nativeCat,
    agyProfile: { enabled: true, carrier: 'native', loginMode: 'local', model: profile.model },
  };
  providers = [{ id: 'gemini', clientId: 'google', authType: 'api_key' }];
  await render();
  await select('AGY 登录方式', 'isolated');
  expect(host.querySelector('select[aria-label="使用连接"]')).toHaveProperty('value', '');
  await click('保存');
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain(
    '请为 AGY Native 选择可用的 Google OAuth 连接。',
  );
  expect(writes).toHaveLength(0);
});

it('selects the detected AGY Native tool and never offers retired Gemini/IDE entries', async () => {
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: true,
    models: [profile.model],
  });
  await render();
  const tool = host.querySelector<HTMLSelectElement>('select[aria-label="使用工具"]')!;
  expect(tool.value).toBe('agy-native');
  expect(tool.selectedOptions[0].textContent).toBe('AGY Native · 已安装');
  expect([...tool.options].some((option) => /Gemini|Antigravity/.test(option.textContent ?? ''))).toBe(false);
  expect(writes).toHaveLength(0);
});

it('does not claim manual choices were probed and missing, or merge Native and official ACP', async () => {
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: false,
    models: [],
  });
  await render();
  const tool = host.querySelector<HTMLSelectElement>('select[aria-label="使用工具"]')!;
  expect(tool.selectedOptions[0].textContent).toBe('AGY Native · 未找到');
  expect([...tool.options].find((option) => option.value === 'manual:opencode')?.textContent).toContain('手动配置');
  await click('高级接入');
  await select('接入方式', 'agy-acp');
  await click('模型与工具');
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="使用工具"]')?.value).not.toBe('agy-native');
  expect(writes).toHaveLength(0);
});

it('returns from Codex to a discovered AGY Native binding without dropping profile or permission overrides', async () => {
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: true,
    models: [profile.model],
  });
  await render();
  await select('使用工具', 'codex');
  await select('使用工具', 'agy-native');
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-native');
  expect(host.querySelector('input[aria-label="隔离 Profile ID"]')).toHaveProperty('value', profile.profileId);
  expect(host.querySelector('select[aria-label="执行权限"]')).toHaveProperty('value', 'restricted');
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  expect(writes).toHaveLength(0);
});

it.each([
  'tool',
  'adapter',
])('preserves the saved Native binding when returning from Advanced ACP via %s', async (via) => {
  stored = { ...nativeCat, accountRef: 'gemini' };
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: true,
    models: [],
  });
  await render();
  await click('高级接入');
  await select('接入方式', 'agy-acp');
  if (via === 'tool') {
    await click('模型与工具');
    await select('使用工具', 'agy-native');
    await click('高级接入');
  } else await select('接入方式', 'agy-native');
  expect(host.querySelector('input[aria-label="隔离 Profile ID"]')).toHaveProperty('value', profile.profileId);
  expect(host.querySelector('input[aria-label="Profile 根目录"]')).toHaveProperty('value', profile.homeRoot);
  expect(host.querySelector('select[aria-label="执行权限"]')).toHaveProperty('value', 'restricted');
  expect(host.querySelector('textarea[aria-label="批准工作区"]')).toBeNull();
  await click('模型与工具');
  expect(host.querySelector('select[aria-label="使用连接"]')).toHaveProperty('value', 'gemini');
  expect(host.querySelector('[role="combobox"]')?.textContent).toContain(profile.model);
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  expect(writes).toHaveLength(0);
});

it('selects an actual Native binding for a member newly choosing the detected AGY tool', async () => {
  stored = { ...nativeCat, clientId: 'openai', carrier: 'app_server', agyProfile: undefined };
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: true,
    models: [profile.model],
  });
  await render();
  await select('使用工具', 'agy-native');
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-native');
  expect(host.querySelector('[data-testid="agy-native-settings"]')).not.toBeNull();
  expect(writes).toHaveLength(0);
});

it('matches a saved official AGY ACP executable separately from generic plugin/custom ACP', async () => {
  const acp = { command: '/isolated/official/agy_acp_server.par', startupArgs: [], transport: 'stdio' as const };
  stored = { ...nativeCat, carrier: 'acp', agyProfile: { ...profile, carrier: 'acp' }, acp };
  runtimes.push({
    id: 'acp:gemini-argon',
    label: 'AGY 官方 ACP',
    clientId: 'google',
    agyCarrier: 'acp',
    installed: true,
    models: [profile.model],
    acp,
  });
  await render();
  const tool = host.querySelector<HTMLSelectElement>('select[aria-label="使用工具"]')!;
  expect(tool.value).toBe('acp:gemini-argon');
  expect(tool.selectedOptions[0].textContent).toBe('AGY 官方 ACP · 已安装');
  await click('高级接入');
  await select('接入方式', 'agy-native');
  await select('接入方式', 'agy-acp');
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  await click('模型与工具');
  await select('使用工具', 'codex');
  await select('使用工具', 'acp:gemini-argon');
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-acp');
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  expect(writes).toHaveLength(0);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function render(cat: CatData | null = stored) {
  await act(async () =>
    root.render(<MemberSettingsPage cat={cat} cats={cat ? [cat] : []} onSaved={saved} onBack={() => {}} />),
  );
}
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find((element) => element.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
}
async function select(label: string, value: string) {
  const field = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  expect(field, label).not.toBeNull();
  expect([...field!.options].map((option) => option.value)).toContain(value);
  await act(async () => {
    field!.value = value;
    field!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('restores the default member page Native → official ACP → saved readback journey', async () => {
  await render();
  expect(host.querySelector('[data-testid="member-identity-summary"]')?.textContent).toContain('AGY Native');
  expect(host.textContent).toContain('隔离 Profile');
  expect(host.querySelector('select[aria-label="使用连接"]')).toBeNull();
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-native');
  expect(host.querySelector('input[aria-label="隔离 Profile ID"]')).toHaveProperty('value', profile.profileId);
  await select('接入方式', 'agy-acp');
  expect(host.querySelector('[data-testid="member-identity-summary"]')?.textContent).toContain('AGY 官方 ACP');
  expect(host.textContent).toContain('ACP 独立登录');
  expect(host.textContent).toContain('pnpm agy:acp:login --cat gemini-argon');
  expect(host.textContent).toContain('不支持精确插入');
  expect(host.textContent).not.toContain('账号凭据在“账户与密钥”管理');
  expect(host.querySelector('select[aria-label="执行权限"]')).toHaveProperty('value', 'restricted');
  expect(host.querySelector('input[aria-label="启动程序"]')).toBeNull();
  expect(writes).toHaveLength(0);
  await click('保存');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    carrier: 'acp',
    agyProfile: { ...profile, carrier: 'acp' },
    acp: { command: 'agy_acp_server.par', startupArgs: [] },
    expectedRevision: 'before',
  });
  expect(saved).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-acp');
  expect(host.querySelector('input[aria-label="Profile 根目录"]')).toHaveProperty('value', profile.homeRoot);
  await select('接入方式', 'agy-native');
  await click('保存');
  expect(writes[1]).toMatchObject({ carrier: 'cli', agyProfile: profile, acp: null });
});

it('activates the selected AGY tool for a legacy Google member instead of keeping the retired adapter', async () => {
  stored = { ...nativeCat, agyProfile: undefined, accountRef: 'gemini' };
  runtimes.push({
    id: 'agy-native',
    label: 'AGY Native',
    clientId: 'google',
    agyCarrier: 'native',
    installed: true,
    models: [profile.model],
  });
  await render();
  await select('使用工具', 'agy-native');
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-native');
  expect(host.querySelector('[data-testid="agy-native-settings"]')).not.toBeNull();
  expect(writes).toHaveLength(0);
});

it('keeps legacy Google unconfigured until explicit selection and saves restricted AGY ACP without an allowlist', async () => {
  stored = { ...nativeCat, agyProfile: undefined };
  await render();
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'retired');
  expect(host.querySelector('[data-testid="agy-native-settings"]')).toBeNull();
  await select('接入方式', 'agy-acp');
  expect(host.querySelector('select[aria-label="执行权限"]')).toHaveProperty('value', 'restricted');
  expect(host.querySelector('textarea[aria-label="批准工作区"]')).toBeNull();
  await click('保存');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    carrier: 'acp',
    agyProfile: {
      enabled: true,
      carrier: 'acp',
      profileId: nativeCat.id,
      model: profile.model,
      autoApprove: false,
    },
  });
  expect(saved).toHaveBeenCalledOnce();
});

it('uses the member page language for profile labels, permissions and independent ACP login guidance', async () => {
  language.value = 'en';
  writeShellLanguage('en');
  await render();
  await click('Advanced connection');
  await select('Adapter', 'agy-acp');
  expect(host.textContent).toContain('signed in separately for ACP');
  expect(host.textContent).toContain('Precise insertion into the current generation is unsupported');
  expect(host.querySelector('input[aria-label="Isolated Profile ID"]')).toHaveProperty('value', profile.profileId);
  expect(host.querySelector('select[aria-label="Execution permissions"]')).toHaveProperty('value', 'restricted');
  expect(writes).toHaveLength(0);
});

it('offers the isolated personal identity and disables API-key accounts for AGY', async () => {
  providers = [
    {
      id: 'google-key',
      clientId: 'google',
      authType: 'api_key',
      displayName: 'API fixture',
      baseUrl: 'https://gateway.example.test',
      models: [],
    },
  ];
  await render();
  const connection = host.querySelector<HTMLSelectElement>('select[aria-label="使用连接"]');
  if (!connection) throw new Error('Connection selector missing');
  expect(connection.value).toBe('');
  expect(connection.options[0].textContent).toContain('隔离 Profile 的个人登录');
  expect(connection.querySelector<HTMLOptionElement>('option[value="google-key"]')?.disabled).toBe(true);
  expect(writes).toHaveLength(0);
});

it('returns to the exact AGY profile after switching tools without applying any changes', async () => {
  await render();
  await select('使用工具', 'codex');
  await click('高级接入');
  expect(host.querySelector('[data-testid="agy-native-settings"]')).toBeNull();
  await click('模型与工具');
  const tool = host.querySelector<HTMLSelectElement>('select[aria-label="使用工具"]')!;
  const previous = [...tool.options].find((option) => option.textContent?.includes('已保留的配置'));
  expect(previous).toBeDefined();
  await select('使用工具', previous!.value);
  await click('高级接入');
  expect(host.querySelector('select[aria-label="接入方式"]')).toHaveProperty('value', 'agy-native');
  expect(host.querySelector('input[aria-label="隔离 Profile ID"]')).toHaveProperty('value', profile.profileId);
  expect(host.querySelector('[data-testid="member-save-bar"]')?.textContent).toContain('没有改动');
  expect(writes).toHaveLength(0);
});
