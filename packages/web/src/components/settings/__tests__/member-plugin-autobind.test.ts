import { describe, expect, it } from 'vitest';
import type { AgentClientLibrary } from '@/hooks/useAgentClientLibraries';
import type { CatData } from '@/hooks/useCatData';
import { initialState } from '../../hub-cat-editor.model';
import { buildCatPayload, buildMemberPatchPayload } from '../../hub-cat-editor.payload';
import { runtimeDefaults, switchMemberRuntime } from '../members/member-runtime-draft';
import { memberRuntimeTools } from '../members/member-runtime-tools';

describe('Phase 3B member editor official plugin binding', () => {
  it('keeps an implicit native Codex OAuth account when the payload context knows the mode', () => {
    const ref = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
    const form = {
      ...initialState(),
      clientId: 'openai' as const,
      carrier: 'app_server' as const,
      acpAgentProvider: ref,
      configurationSource: 'native_tool' as const,
      mcpSupport: true,
    };
    const payload = buildCatPayload(form, null, { accountAuthType: 'oauth' });
    expect(payload).toMatchObject({ agentProvider: ref, mcpSupport: true });
    expect(payload).not.toHaveProperty('accountRef');
  });

  it('matches native transport metadata from the available declaration', () => {
    const ref = 'plugin:fixture.native/agent';
    const form = {
      ...initialState(),
      clientId: 'acp' as const,
      carrier: 'acp' as const,
      acpAgentProvider: ref,
      acpCommand: 'fixture-native',
    };
    const adapter = { ref, clientId: 'acp' as const, carriers: ['acp'] as const, isFirstParty: true };
    expect(buildCatPayload(form, null, { adapter })).toMatchObject({ acp: { command: 'fixture-native' } });
    expect(buildCatPayload(form, null, { adapter: { ...adapter, carriers: ['cli'] } })).toMatchObject({
      acp: { command: 'plugin-agent' },
    });
    expect(buildCatPayload(form, null, { adapter: { ...adapter, isFirstParty: false } })).toMatchObject({
      acp: { command: 'plugin-agent' },
    });
  });

  it('edits a saved member without rewriting its unavailable adapter binding', () => {
    const cat: CatData = {
      id: 'fixture',
      name: 'Fixture',
      displayName: 'Fixture',
      avatar: '',
      color: { primary: '#112233', secondary: '#ddeeff' },
      mentionPatterns: ['@fixture'],
      roleDescription: '',
      personality: '',
      clientId: 'acp',
      carrier: 'acp',
      configurationSource: 'native_tool',
      defaultModel: '',
      agentProvider: 'plugin:fixture.native/agent',
      acp: { command: 'fixture-native', startupArgs: ['serve'], transport: 'stdio' },
    };
    const patch = buildMemberPatchPayload({ ...initialState(cat), nickname: 'Renamed' }, cat);
    expect(patch).toMatchObject({ nickname: 'Renamed' });
    expect(patch).not.toHaveProperty('agentProvider');
    expect(patch).not.toHaveProperty('acp');
  });

  it('preserves V1 official agentProvider on cli carrier across create and switch payloads', () => {
    const form = {
      ...initialState(),
      catId: 'kimi-cli',
      name: 'Kimi CLI',
      clientId: 'kimi' as const,
      carrier: 'cli' as const,
      configurationSource: 'native_tool' as const,
      defaultModel: 'kimi-k2',
      acpAgentProvider: 'plugin:official.agent-kimi/kimi',
    };
    const created = buildCatPayload(form) as Record<string, unknown>;
    expect(created.agentProvider).toBe('plugin:official.agent-kimi/kimi');

    const claudeCliForm = {
      ...initialState(),
      catId: 'claude-cli',
      name: 'Claude CLI',
      clientId: 'anthropic' as const,
      carrier: 'cli' as const,
      configurationSource: 'native_tool' as const,
      defaultModel: 'claude-sonnet-4-5',
      acpAgentProvider: 'plugin:official.agent-claude-code/claude-code',
    };
    expect((buildCatPayload(claudeCliForm) as Record<string, unknown>).agentProvider).toBe(
      'plugin:official.agent-claude-code/claude-code',
    );

    const existingKimi: CatData = {
      id: 'kimi-cli',
      name: 'Kimi CLI',
      displayName: 'Kimi CLI',
      avatar: '/avatars/kimi.png',
      color: { primary: '#112233', secondary: '#eef2f6' },
      mentionPatterns: ['@kimi-cli'],
      roleDescription: 'Helper',
      personality: 'Calm',
      clientId: 'kimi',
      carrier: 'cli',
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-kimi/kimi',
      defaultModel: 'kimi-k2',
    };
    const switchedToCodex = buildMemberPatchPayload(
      {
        ...initialState(existingKimi),
        clientId: 'openai',
        carrier: 'cli',
        acpAgentProvider: 'plugin:official.agent-codex/codex',
        defaultModel: 'gpt-5.4',
      },
      existingKimi,
    ) as Record<string, unknown>;
    expect(switchedToCodex.agentProvider).toBe('plugin:official.agent-codex/codex');

    const leftStale = buildCatPayload(
      {
        ...initialState(existingKimi),
        clientId: 'openai',
        carrier: 'cli',
      },
      existingKimi,
    ) as Record<string, unknown>;
    expect(leftStale.agentProvider).toBeNull();
  });

  it('memberRuntimeTools deduplicates and enriches official plugins with clientId and memberCarriers', () => {
    const libraries: AgentClientLibrary[] = [
      {
        pluginId: 'official.agent-kimi',
        configurationKey: null,
        clients: [
          {
            id: 'kimi',
            ref: 'plugin:official.agent-kimi/kimi',
            name: 'Kimi Code',
            available: true,
            clientId: 'kimi',
            carriers: ['cli', 'acp'],
            isFirstParty: true,
          },
        ],
      },
      {
        pluginId: 'official.agent-codex',
        configurationKey: null,
        clients: [
          {
            id: 'codex-app-server',
            ref: 'plugin:official.agent-codex/codex-app-server',
            name: 'Codex App Server',
            available: true,
            clientId: 'openai',
            carriers: ['app_server'],
            isFirstParty: true,
          },
        ],
      },
      {
        pluginId: 'local.third-party',
        configurationKey: null,
        clients: [{ id: 'agent', ref: 'plugin:local.third-party/agent', name: 'Third Party ACP', available: true }],
      },
    ];
    const discovered = [
      {
        id: 'plugin:official.agent-kimi/kimi',
        label: 'Kimi Code',
        clientId: 'acp' as const,
        installed: true,
        models: [],
        acp: { agentProvider: 'plugin:official.agent-kimi/kimi', command: 'plugin-agent', startupArgs: [] },
      },
    ];
    const tools = memberRuntimeTools(discovered, libraries);
    const kimiEntries = tools.filter((item) => item.id === 'plugin:official.agent-kimi/kimi');
    expect(kimiEntries).toHaveLength(1);
    expect(kimiEntries[0]).toMatchObject({
      clientId: 'kimi',
      memberCarriers: ['cli', 'acp'],
      isFirstParty: true,
    });
    const codexV2 = tools.find((item) => item.id === 'plugin:official.agent-codex/codex-app-server');
    expect(codexV2).toMatchObject({
      clientId: 'openai',
      memberCarrier: 'app_server',
      memberCarriers: ['app_server'],
      isFirstParty: true,
    });
    expect(codexV2?.acp).toBeUndefined();
    const thirdParty = tools.find((item) => item.id === 'plugin:local.third-party/agent');
    expect(thirdParty).toMatchObject({
      clientId: 'acp',
      acp: { agentProvider: 'plugin:local.third-party/agent' },
    });
    expect(thirdParty?.isFirstParty).toBeUndefined();
    const untrusted = memberRuntimeTools(
      [],
      [{ ...libraries[1]!, clients: [{ ...libraries[1]!.clients[0]!, isFirstParty: false }] }],
    );
    expect(untrusted.find((row) => row.id === codexV2?.id)?.isFirstParty).toBeUndefined();
    const disabledKimi = { ...libraries[0]!, clients: [{ ...libraries[0]!.clients[0]!, available: false }] };
    expect(memberRuntimeTools(discovered, [disabledKimi]).find((row) => row.id === discovered[0]?.id)).toBeUndefined();
    expect(memberRuntimeTools(discovered, []).find((row) => row.id === discovered[0]?.id)).toBeUndefined();

    const switched = switchMemberRuntime(
      { version: 1, form: initialState(), baseline: null, section: 'runtime', templateId: null },
      kimiEntries[0]!,
    );
    expect(switched.form.clientId).toBe('kimi');
    expect(switched.form.carrier).toBe('cli');
    expect(switched.form.acpAgentProvider).toBe('plugin:official.agent-kimi/kimi');
    expect(runtimeDefaults(kimiEntries[0]!).acpAgentProvider).toBe('plugin:official.agent-kimi/kimi');

    const existingAcp = {
      ...initialState(),
      clientId: 'kimi' as const,
      carrier: 'acp' as const,
      defaultModel: 'saved-kimi-model',
      accountRef: 'saved-kimi-account',
      acpCommand: 'existing-command',
    };
    const rebound = switchMemberRuntime(
      { version: 1, form: existingAcp, baseline: null, section: 'runtime', templateId: null },
      kimiEntries[0]!,
    );
    expect(rebound.form).toEqual({ ...existingAcp, acpAgentProvider: 'plugin:official.agent-kimi/kimi' });
  });
});

it('persists a deliberately selected third-party CLI adapter', () => {
  const form = {
    ...initialState(),
    clientId: 'kimi' as const,
    carrier: 'cli' as const,
    acpAgentProvider: 'plugin:dev.kimi/cli',
  };
  expect(buildCatPayload(form)).toMatchObject({ agentProvider: 'plugin:dev.kimi/cli' });
});
