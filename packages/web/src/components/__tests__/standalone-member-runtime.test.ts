import { describe, expect, it } from 'vitest';
import type { CatData } from '@/hooks/useCatData';
import {
  initialState,
  isManagedStandaloneClaudeSdkRole,
  standaloneMemberRuntime,
  validateStandaloneMemberRuntime,
} from '../hub-cat-editor.model';
import { buildCatPayload } from '../hub-cat-editor.payload';

const canonical = {
  claude: 'plugin:official.agent-claude-code/claude-code',
  codex: 'plugin:official.agent-codex/codex',
  opencode: 'plugin:official.agent-opencode/opencode',
} as const;

const legacy = [
  ['plugin:local.agent-claude-code-sdk-candidate/claude-sdk', { clientId: 'anthropic', carrier: 'sdk' }],
  ['plugin:official.agent-claude-code/claude-sdk', { clientId: 'anthropic', carrier: 'sdk' }],
  ['plugin:local.agent-codex-app-server-candidate/codex-app-server', { clientId: 'openai', carrier: 'app_server' }],
  ['plugin:official.agent-codex/codex-app-server', { clientId: 'openai', carrier: 'app_server' }],
  ['plugin:local.agent-opencode-run-json-candidate/opencode-run-json', { clientId: 'opencode', carrier: 'cli' }],
  ['plugin:official.agent-opencode/opencode-run-json', { clientId: 'opencode', carrier: 'cli' }],
] as const;

const declarations = {
  claude: { ref: canonical.claude, clientId: 'anthropic', carriers: ['sdk', 'cli'], isFirstParty: true },
  codex: { ref: canonical.codex, clientId: 'openai', carriers: ['app_server', 'cli'], isFirstParty: true },
  opencode: { ref: canonical.opencode, clientId: 'opencode', carriers: ['acp', 'cli'], isFirstParty: true },
} as const;

const forgedIds = [
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'prototype',
] as const;

function member(overrides: Partial<CatData> = {}): CatData {
  return {
    id: 'member',
    displayName: 'Member',
    color: { primary: '#000000', secondary: '#ffffff' },
    mentionPatterns: [],
    clientId: 'anthropic',
    carrier: 'sdk',
    configurationSource: 'managed_account',
    accountRef: 'api-one',
    accountBindingMode: 'override',
    agentProvider: canonical.claude,
    defaultModel: 'claude-sonnet-4-5',
    avatar: '',
    roleDescription: 'role',
    personality: '',
    mcpSupport: false,
    executionApproval: 'auto',
    ...overrides,
  };
}

describe('standalone member runtime carriers', () => {
  it('keeps all six legacy refs and rejects prototype-chain forged IDs', () => {
    for (const [ref, expected] of legacy) expect(standaloneMemberRuntime(ref)).toEqual(expected);
    for (const forged of forgedIds) {
      expect(standaloneMemberRuntime(forged)).toBeUndefined();
      expect(
        standaloneMemberRuntime(forged, {
          clientId: 'anthropic',
          carrier: 'sdk',
          adapter: { ref: forged, clientId: 'anthropic', carriers: ['sdk'], isFirstParty: true },
        }),
      ).toBeUndefined();
      expect(() =>
        validateStandaloneMemberRuntime(
          { ...initialState(), clientId: 'anthropic', carrier: 'sdk', acpAgentProvider: forged },
          undefined,
          { ref: forged, clientId: 'anthropic', carriers: ['sdk'], isFirstParty: true },
        ),
      ).toThrow(/不兼容/);
    }
    expect(isManagedStandaloneClaudeSdkRole(member({ agentProvider: 'toString' }))).toBe(false);
  });

  it('uses public declaration metadata for canonical base refs and exact allowed carriers', () => {
    expect(standaloneMemberRuntime(canonical.claude)).toBeUndefined();
    expect(standaloneMemberRuntime(canonical.claude, { clientId: 'anthropic', carrier: 'sdk' })).toBeUndefined();
    expect(
      standaloneMemberRuntime(canonical.claude, {
        clientId: 'anthropic',
        carrier: 'sdk',
        adapter: declarations.claude,
      }),
    ).toEqual({ clientId: 'anthropic', carrier: 'sdk' });
    expect(
      standaloneMemberRuntime(canonical.claude, {
        clientId: 'anthropic',
        carrier: 'cli',
        adapter: declarations.claude,
      }),
    ).toBeUndefined();
    expect(
      standaloneMemberRuntime(canonical.codex, {
        clientId: 'openai',
        carrier: 'app_server',
        adapter: declarations.codex,
      }),
    ).toEqual({ clientId: 'openai', carrier: 'app_server' });
    expect(
      standaloneMemberRuntime(canonical.opencode, {
        clientId: 'opencode',
        carrier: 'cli',
        adapter: declarations.opencode,
      }),
    ).toEqual({ clientId: 'opencode', carrier: 'cli' });
    expect(
      standaloneMemberRuntime(canonical.claude, {
        clientId: 'anthropic',
        carrier: 'sdk',
        adapter: { ...declarations.claude, carriers: ['cli'] },
      }),
    ).toBeUndefined();
    expect(
      standaloneMemberRuntime(canonical.claude, {
        clientId: 'anthropic',
        carrier: 'sdk',
        adapter: { ...declarations.claude, isFirstParty: false },
      }),
    ).toBeUndefined();
    expect(
      standaloneMemberRuntime(canonical.claude, {
        clientId: 'anthropic',
        carrier: 'sdk',
        adapter: { ...declarations.claude, clientId: 'openai' },
      }),
    ).toBeUndefined();
  });

  it('rejects incomplete or malformed first-party declarations in the multi-carrier branch', () => {
    const malformedDeclarations = [
      { ...declarations.claude, ref: undefined },
      { ...declarations.claude, clientId: undefined },
      { ...declarations.claude, clientId: '' },
      { ...declarations.claude, carriers: 'cli-sdk' as unknown as readonly string[] },
      { ...declarations.claude, carriers: ['cli'] },
      { ...declarations.claude, ref: canonical.codex },
    ];
    for (const adapter of malformedDeclarations) {
      expect(
        standaloneMemberRuntime(canonical.claude, { clientId: 'anthropic', carrier: 'sdk', adapter }),
      ).toBeUndefined();
      expect(() =>
        validateStandaloneMemberRuntime(
          { ...initialState(), clientId: 'anthropic', carrier: 'sdk', acpAgentProvider: canonical.claude },
          undefined,
          adapter,
        ),
      ).toThrow(/不兼容/);
      expect(() =>
        buildCatPayload(
          { ...initialState(), clientId: 'anthropic', carrier: 'sdk', acpAgentProvider: canonical.claude },
          null,
          { adapter } as unknown as Parameters<typeof buildCatPayload>[2],
        ),
      ).toThrow(/不兼容/);
    }
  });

  it('allows declared canonical CLI and ACP carriers while rejecting mismatched metadata', () => {
    const claudeCli = {
      ...initialState(),
      catId: 'claude-cli',
      name: 'Claude CLI',
      clientId: 'anthropic' as const,
      carrier: 'cli' as const,
      configurationSource: 'native_tool' as const,
      defaultModel: 'claude-sonnet-4-5',
      acpAgentProvider: canonical.claude,
      mcpSupport: true,
    };
    expect(() => validateStandaloneMemberRuntime(claudeCli, undefined, declarations.claude)).not.toThrow();
    expect(buildCatPayload(claudeCli, null, { adapter: declarations.claude })).toMatchObject({
      agentProvider: canonical.claude,
      carrier: 'cli',
    });

    const codexCli = {
      ...initialState(),
      catId: 'codex-cli',
      name: 'Codex CLI',
      clientId: 'openai' as const,
      carrier: 'cli' as const,
      configurationSource: 'native_tool' as const,
      defaultModel: 'gpt-5.4',
      acpAgentProvider: canonical.codex,
    };
    expect(() => validateStandaloneMemberRuntime(codexCli, undefined, declarations.codex)).not.toThrow();

    const opencodeAcp = {
      ...initialState(),
      catId: 'opencode-acp',
      name: 'OpenCode ACP',
      clientId: 'opencode' as const,
      carrier: 'acp' as const,
      configurationSource: 'managed_account' as const,
      defaultModel: 'fixture/model',
      acpAgentProvider: canonical.opencode,
      mcpSupport: true,
    };
    expect(() => validateStandaloneMemberRuntime(opencodeAcp, 'api_key', declarations.opencode)).not.toThrow();

    for (const [clientId, carrier, declaration] of [
      ['openai', 'sdk', declarations.claude],
      ['anthropic', 'app_server', declarations.claude],
      ['openai', 'sdk', declarations.codex],
      ['opencode', 'app_server', declarations.opencode],
    ] as const) {
      expect(() =>
        validateStandaloneMemberRuntime(
          { ...initialState(), clientId, carrier, acpAgentProvider: declaration.ref },
          undefined,
          declaration,
        ),
      ).toThrow(/不兼容/);
    }
    expect(() =>
      validateStandaloneMemberRuntime(
        {
          ...initialState(),
          clientId: 'anthropic',
          carrier: 'sdk',
          acpAgentProvider: canonical.claude,
        },
        undefined,
        { ...declarations.claude, carriers: ['cli'] },
      ),
    ).toThrow(/不兼容/);
  });

  it('does not relax standalone MCP, native API-key, or native-profile checks', () => {
    const claudeSdk = {
      ...initialState(),
      clientId: 'anthropic' as const,
      carrier: 'sdk' as const,
      configurationSource: 'managed_account' as const,
      accountRef: 'api-one',
      acpAgentProvider: canonical.claude,
      mcpSupport: true,
    };
    expect(() => validateStandaloneMemberRuntime(claudeSdk, 'api_key', declarations.claude)).toThrow(
      /不支持已启用的 MCP/,
    );
    expect(() =>
      validateStandaloneMemberRuntime({ ...claudeSdk, mcpSupport: false }, 'api_key', declarations.claude),
    ).not.toThrow();
    expect(() =>
      validateStandaloneMemberRuntime(
        { ...claudeSdk, configurationSource: 'native_tool', accountRef: '', mcpSupport: false },
        'api_key',
        declarations.claude,
      ),
    ).toThrow(/需要兼容的 API Key 账户/);

    const opencode = {
      ...initialState(),
      clientId: 'opencode' as const,
      carrier: 'cli' as const,
      configurationSource: 'native_tool' as const,
      acpAgentProvider: canonical.opencode,
      mcpSupport: true,
    };
    expect(() => validateStandaloneMemberRuntime(opencode, undefined, declarations.opencode)).toThrow(
      /不支持已启用的 MCP/,
    );
    expect(() =>
      validateStandaloneMemberRuntime(
        { ...opencode, configurationSource: 'managed_account', mcpSupport: false },
        undefined,
        declarations.opencode,
      ),
    ).toThrow(/需要本机工具模式/);

    const legacyLocalClaude = {
      ...initialState(),
      clientId: 'anthropic' as const,
      carrier: 'sdk' as const,
      configurationSource: 'native_tool' as const,
      accountRef: '',
      acpAgentProvider: 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
      mcpSupport: true,
      executionApproval: 'auto' as const,
    };
    expect(() => validateStandaloneMemberRuntime(legacyLocalClaude)).not.toThrow();
    expect(() => validateStandaloneMemberRuntime({ ...legacyLocalClaude, executionApproval: 'ask_user' })).toThrow(
      /本机 Claude SDK 暂不支持逐项审批/,
    );
  });

  it('preserves canonical Claude SDK Read approval without metadata and requires explicit first-bind consent', () => {
    const saved = member();
    expect(initialState(member({ executionApproval: undefined })).executionApproval).toBeUndefined();
    expect(isManagedStandaloneClaudeSdkRole(saved, declarations.claude)).toBe(true);
    expect(
      buildCatPayload({ ...initialState(saved), nickname: 'Renamed' }, saved, { adapter: declarations.claude }),
    ).not.toHaveProperty('executionApproval');

    const firstBind = member({ agentProvider: undefined, executionApproval: undefined });
    const implicit = {
      ...initialState(firstBind),
      acpAgentProvider: canonical.claude,
    };
    expect(buildCatPayload(implicit, firstBind, { adapter: declarations.claude })).not.toHaveProperty(
      'executionApproval',
    );
    const explicit = { ...implicit, standaloneClaudeReadApproval: 'auto' as const };
    expect(buildCatPayload(explicit, firstBind, { adapter: declarations.claude })).toMatchObject({
      agentProvider: canonical.claude,
      executionApproval: 'auto',
    });

    const nativeSwitch = {
      ...initialState(saved),
      configurationSource: 'native_tool' as const,
      accountRef: '',
      accountBindingMode: undefined,
    };
    expect(() => buildCatPayload(nativeSwitch, saved, { adapter: declarations.claude })).toThrow(/请明确选择自动审批/);
    expect(() =>
      buildCatPayload({ ...nativeSwitch, nativeClaudeSdkApproval: 'auto' }, saved, {
        adapter: declarations.claude,
      }),
    ).toThrow(/需要兼容的 API Key 账户/);
  });
});
