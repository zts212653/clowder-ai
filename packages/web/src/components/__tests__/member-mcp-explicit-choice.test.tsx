/**
 * Pre-parity members store `mcpSupport: false` without provenance. The service
 * factory fails closed until a human records the decision, so the member
 * settings page must offer a visible explicit choice, and an ordinary edit must
 * still send only the changed field (Astra 6.3 review, 2026-12-12).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import { apiFetch } from '@/utils/api-client';
import { MemberSettingsPage } from '../settings/members/MemberSettingsPage';
import { writeShellLanguage } from '../shell/shell-language';

vi.mock('@/utils/api-client', () => ({
  apiFetch: vi.fn(),
  sendMemberSaveDiagnostics: vi.fn(async () => new Response(null, { status: 204 })),
  API_URL: 'isolated-mcp-choice-test',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('lang=zh'),
}));

const legacyQoder = {
  id: 'qoder-legacy',
  name: '银线',
  displayName: '俄罗斯蓝猫 Qwen4-Max',
  variantLabel: '4.1',
  breedId: 'russian-blue',
  breedDisplayName: '俄罗斯蓝猫',
  clientId: 'qoder',
  carrier: 'cli',
  configurationSource: 'native_tool',
  defaultModel: 'Auto',
  avatar: '/avatars/default.png',
  mentionPatterns: ['@qoder'],
  color: { primary: '#123456', secondary: '#abcdef' },
  mcpSupport: false,
} as CatData;

let cat: CatData;
let host: HTMLDivElement;
let root: Root;
const saved = vi.fn<(cat: CatData) => Promise<void>>().mockResolvedValue(undefined);
let patches: Record<string, unknown>[];

beforeEach(() => {
  writeShellLanguage('zh');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  saved.mockClear();
  patches = [];
  cat = { ...legacyQoder };
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/cats/qoder-legacy' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push(body);
      cat = { ...cat, ...body };
      return new Response(JSON.stringify({ cat }));
    }
    const body =
      path === '/api/accounts'
        ? { providers: [], projectPath: '/isolated-mcp-choice-test' }
        : path === '/api/session'
          ? { userId: 'test' }
          : path === '/api/cat-templates'
            ? { templates: [] }
            : path === '/api/cats/native-runtimes'
              ? {
                  runtimes: [
                    { id: 'qoder-native', label: 'Qoder', clientId: 'qoder', installed: true, models: [] },
                    {
                      id: 'zcode-native',
                      label: 'ZCode',
                      clientId: 'acp',
                      installed: true,
                      models: [],
                      acp: { command: 'zcode', startupArgs: cat.acp?.startupArgs ?? [], transport: 'stdio' },
                    },
                  ],
                }
              : path === '/api/cats/runtime-models'
                ? { status: 'configured', models: [], defaultModel: 'Auto' }
                : { cats: [] };
    return new Response(JSON.stringify(body));
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  writeShellLanguage('zh');
  await act(async () => root.unmount());
  host.remove();
});

async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find((item) => item.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => button?.click());
}
function field(label: string) {
  const input = [...host.querySelectorAll('label')].find((item) => item.textContent === label)?.querySelector('input');
  expect(input, label).toBeTruthy();
  return input!;
}
async function fill(label: string, value: string) {
  await act(async () => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function editor() {
  await act(async () => root.render(<MemberSettingsPage cat={cat} cats={[cat]} onSaved={saved} onBack={() => {}} />));
}

it('a legacy member shows the MCP decision and "keep off" is one explicit PATCH', async () => {
  await editor();
  await click('高级接入');
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')?.textContent).toContain('尚未明确选择');
  // Leaving the stored value alone is not a decision and must not be a change.
  expect(host.querySelector('[data-testid=member-save-bar]')?.textContent).toContain('没有改动');

  await click('确认保持关闭');
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')).toBeNull();
  expect(host.querySelector('[data-testid=member-save-bar]')?.textContent).not.toContain('没有改动');
  await click('保存');
  expect(patches).toEqual([{ mcpSupport: false }]);
  expect(saved).toHaveBeenCalledTimes(1);
});

it('an ordinary nickname edit on the same legacy member never writes mcpSupport', async () => {
  await editor();
  await click('身份与职责');
  await fill('昵称', '新昵称');
  await click('保存');
  expect(patches).toEqual([{ nickname: '新昵称' }]);
  expect(patches[0]).not.toHaveProperty('mcpSupport');
  expect(saved).toHaveBeenCalledTimes(1);
});

async function chooseRuntime(value: string) {
  const select = [...host.querySelectorAll('select')].find((item) =>
    [...item.options].some((option) => option.value === 'qoder-native'),
  );
  expect(select, 'runtime select').toBeTruthy();
  await act(async () => {
    select!.value = value;
    select!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const confirm = [...host.querySelectorAll('button')].find((item) => item.textContent === '切换工具');
  if (confirm) await act(async () => confirm.click());
}

it('another client never shows the previous binding legacy decision', async () => {
  await editor();
  await click('高级接入');
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')).not.toBeNull();

  await click('模型与工具');
  await chooseRuntime('manual:openai');
  await click('高级接入');
  // Codex carries its own on-by-default pair; the Qoder seed is not this draft's.
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')).toBeNull();

  await click('模型与工具');
  await chooseRuntime('qoder-native');
  await click('高级接入');
  // Returning to the binding restores its undecided pair, not the Codex choice.
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')).not.toBeNull();
  expect(host.querySelector('[data-testid=member-save-bar]')?.textContent).toContain('没有改动');
});

it('keeps a newly confirmed off when switching to Codex before saving', async () => {
  await editor();
  await click('高级接入');
  await click('确认保持关闭');
  await click('模型与工具');
  await chooseRuntime('manual:openai');
  await click('保存');
  expect(patches[0]).toMatchObject({ clientId: 'openai', mcpSupport: false });
});

it('sends the off shown on screen when switching a confirmed member to ZCode', async () => {
  cat.mcpSupportExplicit = true;
  await editor();
  await click('模型与工具');
  await chooseRuntime('zcode-native');
  await click('高级接入');
  expect(field('MCP').checked).toBe(false);
  await click('保存');
  expect(patches[0]).toMatchObject({ clientId: 'acp', acp: { command: 'zcode' }, mcpSupport: false });
});

it('summarizes confirming an unchanged on as one decision', async () => {
  cat.mcpSupport = true;
  await editor();
  await click('高级接入');
  await act(async () => field('MCP').click());
  await act(async () => field('MCP').click());
  const summary = host.querySelector('[data-testid=member-save-bar]')?.textContent;
  expect(summary).toContain('1 处修改未保存');
  expect(summary).toContain('开启（未确认） → 开启（已确认）');
  await click('保存');
  expect(patches).toEqual([{ mcpSupport: true }]);
});

it('keeps off when switching clients reuses the entire ACP connection', async () => {
  cat = {
    ...cat,
    clientId: 'opencode',
    carrier: 'acp',
    acp: { command: 'zcode', startupArgs: ['acp'] },
    mcpSupportExplicit: true,
  };
  await editor();
  await click('模型与工具');
  await chooseRuntime('zcode-native');
  await click('高级接入');
  expect(field('MCP').checked).toBe(false);
  await click('保存');
  expect(patches[0]).not.toHaveProperty('acp');
  expect(patches[0]).toMatchObject({ clientId: 'acp', mcpSupport: false });
});

it.each([true, false])('does not confirm an untouched Qoder seed (%s) on a switch to ZCode', async (seed) => {
  cat.mcpSupport = seed;
  await editor();
  await click('模型与工具');
  await chooseRuntime('zcode-native');
  await click('高级接入');
  expect(field('MCP').checked).toBe(true);
  const summary = host.querySelector('[data-testid=member-save-bar]')?.textContent;
  expect(summary).not.toContain('开启（已确认）');
  if (seed) expect(summary).not.toContain('MCP 工具');
  await click('保存');
  expect(patches[0]).toMatchObject({ clientId: 'acp' });
  expect(patches[0]).not.toHaveProperty('mcpSupport');
});

it('editing only the process limit leaves the old ZCode opt-out undecided', async () => {
  cat = {
    ...cat,
    clientId: 'acp',
    carrier: 'acp',
    acp: { command: 'zcode', startupArgs: [], mcpWhitelist: ['cat-cafe-collab'] },
  };
  await editor();
  await click('高级接入');
  await fill('最大进程数', '2');
  expect(host.querySelector('[data-testid=member-mcp-legacy-decision]')).not.toBeNull();
  await click('保存');
  expect(patches[0]).toMatchObject({
    acp: { pool: { maxLiveProcesses: 2 } },
    mcpSupport: false,
    mcpSupportExplicit: false,
  });
});

it('switching an undecided Qoder to Codex sends its on default without confirming it', async () => {
  await editor();
  await click('模型与工具');
  await chooseRuntime('manual:openai');
  expect(host.querySelector('[data-testid=member-save-bar]')?.textContent).toContain('关闭（未确认） → 开启（未确认）');
  await click('保存');
  expect(patches[0]).toMatchObject({ clientId: 'openai', mcpSupport: true, mcpSupportExplicit: false });
});
