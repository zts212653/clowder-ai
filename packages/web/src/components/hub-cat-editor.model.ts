import {
  builtinAccountFamilyForClient,
  type CatCarrier,
  type CliEffortPreset,
  getCatCarrierOptions,
  getCliEffortOptionsForProvider,
  type MemberClientId,
  resolveMemberIdentity,
  builtinAccountIdForClient as sharedBuiltinAccountIdForClient,
} from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import { UNKNOWN_CAT_COLOR } from '@/lib/color-defaults';
import type { BuiltinAccountClient, ProfileItem } from './hub-accounts.types';
import { defaultAcpCommandForClient, defaultAcpStartupArgsForClient, serializeCommandArgs } from './hub-cat-editor.acp';
import { defaultMcpSupportForClient } from './hub-cat-editor.protocols';
import type { CatStrategyEntry, StrategyType } from './hub-strategy-types';

export type ClientId = MemberClientId;
/** @deprecated Use ClientId instead. */
export type ClientValue = ClientId;
export type SessionChainValue = 'true' | 'false';

export interface HubCatEditorFormState {
  catId: string;
  name: string;
  displayName: string;
  variantLabel: string;
  nickname: string;
  avatar: string;
  banner?: string;
  colorPrimary: string;
  colorSecondary: string;
  mentionPatterns: string;
  roleDescription: string;
  personality: string;
  teamStrengths: string;
  caution: string;
  strengths: string;
  clientId: ClientId;
  configurationSource?: 'native_tool' | 'managed_account';
  accountRef: string;
  accountBindingMode?: 'follow' | 'override';
  defaultModel: string;
  commandArgs: string;
  cliConfigArgs: string[];
  cliEffort: string;
  /** F291: '' inherits Codex user config. Optional keeps legacy form fixtures source-compatible. */
  codexSpeed?: '' | 'standard' | 'fast';
  /** Canonical member access mode. */
  carrier: CatCarrier;
  provider: string;
  agyNativeEnabled?: boolean;
  agyAcpEnabled?: boolean;
  agyProfileEnabled?: boolean;
  agyAutoApprove?: boolean;
  agyProfileId?: string;
  agyHomeRoot?: string;
  agyTrustedWorkspaces?: string;
  acpTransport: 'stdio' | 'httpstream';
  acpCommand: string;
  acpAgentProvider?: string | null;
  acpStartupArgs: string;
  env?: Record<string, string>;
  acpMaxLiveProcesses: string;
  acpIdleTtlMinutes: string;
  executionApproval?: 'auto' | 'ask_user';
  standaloneClaudeReadApproval?: 'auto' | 'ask_user';
  nativeClaudeSdkApproval?: 'auto';
  mcpSupport: boolean;
  sessionChain: SessionChainValue;
  /** clowder-ai#1208: single context window cap; empty = Auto. */
  contextWindow: string;
  voiceVoice: string;
  voiceLangCode: string;
  voiceSpeed: string;
  voiceRefAudio: string;
  voiceRefText: string;
  voiceInstruct: string;
  voiceTemperature: string;
}

export interface HubCatEditorDraft {
  clientId: ClientId;
  accountRef?: string;
  defaultModel: string;
  commandArgs?: string;
  /** F171: template identity fields for bootcamp-guided cat creation */
  templateName?: string;
  templateNickname?: string;
  templateAvatar?: string;
  templateColorPrimary?: string;
  templateColorSecondary?: string;
  templateRoleDescription?: string;
  templatePersonality?: string;
  templateTeamStrengths?: string;
}

export interface StrategyFormState {
  overrideRevision?: string;
  strategy: StrategyType;
  /** Policy for which executionStatus was returned by the last server read. */
  statusStrategy: StrategyType;
  warnThreshold: string;
  actionThreshold: string;
  maxCompressions: string;
  source: string;
  revision: string;
  changedAt: number;
  executionStatus: NonNullable<CatStrategyEntry['executionStatus']>;
}

export const CLIENT_OPTIONS: Array<{ value: ClientId; label: string }> = [
  { value: 'anthropic', label: 'Claude' },
  { value: 'openai', label: 'Codex' },
  { value: 'google', label: 'Google / AGY Native' },
  { value: 'kimi', label: 'Kimi' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'acp', label: 'ACP Client' },
];

export const SESSION_CHAIN_OPTIONS: Array<{ value: SessionChainValue; label: string }> = [
  { value: 'true', label: 'true' },
  { value: 'false', label: 'false' },
];

export const SESSION_STRATEGY_OPTIONS: Array<{ value: StrategyType; label: string }> = [
  { value: 'handoff', label: 'handoff' },
  { value: 'compress', label: 'compress' },
  { value: 'hybrid', label: 'hybrid' },
];

const CARRIER_LABELS: Readonly<Record<CatCarrier, string>> = {
  cli: 'CLI',
  sdk: 'SDK',
  app_server: 'App Server',
  acp: 'ACP',
};

export function carrierOptionsForClient(
  clientId: ClientId,
  carriers = getCatCarrierOptions(clientId),
): Array<{ value: CatCarrier; label: string }> {
  return carriers.map((value) => ({ value, label: CARRIER_LABELS[value] }));
}

export { defaultAcpCommandForClient, defaultAcpStartupArgsForClient };
export {
  acpStartupArgsPlaceholder,
  getAcpWarning,
} from './hub-cat-editor.acp';

export const DEFAULT_ANTIGRAVITY_COMMAND_ARGS = '. --remote-debugging-port=9000';

const GOOGLE_OWNED_DOMAINS = ['generativelanguage.googleapis.com', 'googleapis.com'];

function voiceStr(value: string | number | undefined): string {
  return value == null ? '' : String(value);
}

export function getCliEffortOptionsForClient(
  client: ClientValue,
  defaultModel?: string | null,
): readonly CliEffortPreset[] | null {
  return getCliEffortOptionsForProvider(client, defaultModel);
}

/** True only for transports that persist the generic CLI extension fields. */
export function usesCliCarrier(
  form: Pick<HubCatEditorFormState, 'clientId' | 'carrier' | 'agyNativeEnabled'>,
): boolean {
  return (
    form.carrier !== 'acp' &&
    !(form.clientId === 'google' && form.agyNativeEnabled) &&
    (form.clientId === 'anthropic' ||
      form.clientId === 'openai' ||
      form.clientId === 'google' ||
      form.clientId === 'kimi' ||
      form.clientId === 'opencode')
  );
}

export function splitMentionPatterns(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

export function normalizeMentionPattern(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

export function deriveModelMentionPattern(model: string): string {
  const modelId = model.trim().split('/').filter(Boolean).at(-1)?.trim();
  if (!modelId) return '';
  const alias = modelId
    .replace(/^[@.]+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return alias ? normalizeMentionPattern(alias) : '';
}

export function withDefaultModelMentionPattern(form: HubCatEditorFormState): HubCatEditorFormState {
  const modelAlias = deriveModelMentionPattern(form.defaultModel);
  if (!modelAlias) return form;
  const aliases = splitMentionPatterns(form.mentionPatterns).map(normalizeMentionPattern).filter(Boolean);
  if (aliases.length > 0) return form;
  return { ...form, mentionPatterns: joinTags([modelAlias]) };
}

export function canonicalMentionPattern(catId: string): string {
  return normalizeMentionPattern(catId);
}

export function joinTags(tags: string[]): string {
  return tags.join(', ');
}

export function splitCommandArgs(raw: string): string[] {
  const input = raw.trim();
  if (!input) return [];
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  const pushCurrent = () => {
    if (current.length === 0) return;
    args.push(current);
    current = '';
  };

  for (const char of input) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === '\\') {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      pushCurrent();
      continue;
    }
    current += char;
  }
  if (escaping) current += '\\';
  pushCurrent();
  return args;
}

export function splitStrengthTags(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function isBuiltinClient(client: ClientId): client is BuiltinAccountClient {
  return (
    client === 'anthropic' ||
    client === 'openai' ||
    client === 'google' ||
    client === 'kimi' ||
    client === 'opencode' ||
    client === 'acp'
  );
}

function legacyProfileClient(profile: ProfileItem): BuiltinAccountClient | undefined {
  if (profile.clientId) return profile.clientId;
  if (profile.oauthLikeClient === 'opencode') return profile.oauthLikeClient;
  const normalizedId = `${profile.id} ${profile.provider ?? ''} ${profile.displayName} ${profile.name}`.toLowerCase();
  if (normalizedId.includes('claude')) return 'anthropic';
  if (normalizedId.includes('codex')) return 'openai';
  if (normalizedId.includes('gemini')) return 'google';
  if (normalizedId.includes('kimi') || normalizedId.includes('moonshot')) return 'kimi';
  if (normalizedId.includes('opencode')) return 'opencode';
  if (normalizedId.includes('acp')) return 'acp';
  return undefined;
}

function parseHostname(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isOfficialGoogleHostname(hostname: string): boolean {
  return GOOGLE_OWNED_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function isAllowedGoogleGatewayProfile(profile: ProfileItem): boolean {
  if (profile.authType !== 'api_key') return false;
  const hostname = parseHostname(profile.baseUrl);
  return hostname !== null && !isOfficialGoogleHostname(hostname);
}

function resolveBuiltinClientFamily(client: ClientId): BuiltinAccountClient | null {
  if (typeof builtinAccountFamilyForClient === 'function') {
    const family = builtinAccountFamilyForClient(client);
    if (family) return family;
  }
  if (isBuiltinClient(client)) return client;
  if (client === 'catagent') return 'anthropic';
  return null;
}
export function builtinAccountIdForClient(client: ClientId): string | null {
  return sharedBuiltinAccountIdForClient(client);
}

export const agyAdapterRef = 'plugin:official.agent-agy/agy';

export function filterAccounts(
  client: ClientId,
  profiles: ProfileItem[],
  agentProvider?: string | null,
): ProfileItem[] {
  if ((client === 'acp' || client === 'google') && agentProvider === agyAdapterRef)
    return profiles.filter(
      (profile) =>
        profile.clientId === 'google' &&
        profile.authType === 'oauth' &&
        !profile.syntheticNative &&
        !profile.baseUrl &&
        (client === 'acp'
          ? profile.agy?.storage === 'cli_file'
          : !profile.agy && !Object.keys(profile.envVars ?? {}).length),
    );
  // F161: Generic ACP is a transport, not tied to any provider family.
  // Any account (oauth or api_key, any client family) can supply credentials to the ACP carrier.
  if (client === 'acp') return profiles.filter((profile) => !profile.agy);
  const effective = resolveBuiltinClientFamily(client);
  if (!effective || !isBuiltinClient(effective)) return [];
  const builtinProfiles = profiles.filter(
    (profile) => profile.authType !== 'api_key' && legacyProfileClient(profile) === effective,
  );
  if (effective === 'google') {
    const gatewayProfiles = profiles.filter(isAllowedGoogleGatewayProfile);
    return [...builtinProfiles, ...gatewayProfiles.filter((profile) => !builtinProfiles.includes(profile))];
  }
  if (effective === 'kimi') {
    const kimiApiProfiles = profiles.filter(
      (profile) => profile.authType === 'api_key' && legacyProfileClient(profile) === 'kimi',
    );
    return [...builtinProfiles, ...kimiApiProfiles.filter((profile) => !builtinProfiles.includes(profile))];
  }
  const apiKeyProfiles = profiles.filter((profile) => profile.authType === 'api_key');
  return [...builtinProfiles, ...apiKeyProfiles.filter((profile) => !builtinProfiles.includes(profile))];
}

export const filterProfiles = filterAccounts;
export function autoSlug(name: string, currentId?: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40);
  if (/^[a-z]/.test(slug)) return slug;
  if (currentId && /^cat-[a-z0-9]+$/.test(currentId)) return currentId;
  const rand = Math.random().toString(36).substring(2, 10);
  return `cat-${rand}`;
}

export interface StandaloneMemberDeclaration {
  ref?: string | null;
  clientId?: string | null;
  carriers?: readonly string[] | null;
  isFirstParty?: boolean;
}

export interface StandaloneMemberContext extends StandaloneMemberDeclaration {
  carrier?: string | null;
  adapter?: StandaloneMemberDeclaration | null;
}

export interface StandaloneMemberRuntime {
  clientId: 'anthropic' | 'openai' | 'opencode';
  carrier: 'sdk' | 'app_server' | 'cli';
}

const legacyStandaloneMemberDeclarations = [
  {
    refs: ['plugin:local.agent-claude-code-sdk-candidate/claude-sdk', 'plugin:official.agent-claude-code/claude-sdk'],
    runtime: { clientId: 'anthropic', carrier: 'sdk' },
  },
  {
    refs: [
      'plugin:local.agent-codex-app-server-candidate/codex-app-server',
      'plugin:official.agent-codex/codex-app-server',
    ],
    runtime: { clientId: 'openai', carrier: 'app_server' },
  },
  {
    refs: [
      'plugin:local.agent-opencode-run-json-candidate/opencode-run-json',
      'plugin:official.agent-opencode/opencode-run-json',
    ],
    runtime: { clientId: 'opencode', carrier: 'cli' },
  },
] as const satisfies readonly { refs: readonly string[]; runtime: StandaloneMemberRuntime }[];

const legacyStandaloneMemberRuntimes = new Map<string, StandaloneMemberRuntime>(
  legacyStandaloneMemberDeclarations.flatMap(({ refs, runtime }) => refs.map((ref) => [ref, runtime] as const)),
);

const standaloneMemberRuntimeByClient = new Map<string, StandaloneMemberRuntime>(
  legacyStandaloneMemberDeclarations.map(({ runtime }) => [runtime.clientId, runtime]),
);
const pluginAgentRefPattern = /^plugin:[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,63}$/;

function declarationForContext(
  ref: string,
  context?: StandaloneMemberContext | null,
): StandaloneMemberDeclaration | undefined {
  if (!context) return;
  const declaration =
    context.adapter ?? (context.ref !== undefined || context.carriers !== undefined ? context : undefined);
  if (!declaration) return;
  if (typeof declaration.ref !== 'string' || declaration.ref !== ref) return;
  if (typeof declaration.clientId !== 'string' || declaration.clientId.trim() === '') return;
  if (declaration.isFirstParty !== true) return;
  if (!Array.isArray(declaration.carriers)) return;
  return declaration;
}

export function standaloneMemberRuntime(
  ref?: string | null,
  context?: StandaloneMemberContext | null,
): StandaloneMemberRuntime | undefined {
  if (!ref) return;
  const legacy = legacyStandaloneMemberRuntimes.get(ref);
  if (legacy) return legacy;
  if (!pluginAgentRefPattern.test(ref)) return;
  const declaration = declarationForContext(ref, context);
  const clientId = context?.clientId;
  const carrier = context?.carrier;
  if (!declaration || !clientId || !carrier) return;
  if (declaration.ref !== ref || declaration.clientId !== clientId || declaration.isFirstParty !== true) return;
  if (!Array.isArray(declaration.carriers) || !declaration.carriers.includes(carrier)) return;
  const runtime = standaloneMemberRuntimeByClient.get(clientId);
  if (!runtime || runtime.carrier !== carrier) return;
  return runtime;
}

export function validateStandaloneMemberRuntime(
  form: HubCatEditorFormState,
  accountAuthType?: 'oauth' | 'api_key' | null,
  adapter?: StandaloneMemberDeclaration | null,
): void {
  const runtime = standaloneMemberRuntime(form.acpAgentProvider, { ...form, adapter });
  if (runtime) {
    if (runtime.clientId !== form.clientId || runtime.carrier !== form.carrier)
      throw new Error('所选 Agent 插件与当前客户端或载体不兼容，请重新选择。');
  } else {
    if (adapter?.isFirstParty === true) {
      if (typeof adapter.clientId !== 'string' || adapter.clientId.trim() === '')
        throw new Error('所选 Agent 插件与当前客户端或载体不兼容，请重新选择。');
      if (standaloneMemberRuntimeByClient.has(adapter.clientId)) {
        if (
          adapter.ref !== form.acpAgentProvider ||
          !pluginAgentRefPattern.test(form.acpAgentProvider ?? '') ||
          adapter.clientId !== form.clientId ||
          !Array.isArray(adapter.carriers) ||
          !adapter.carriers.includes(form.carrier)
        )
          throw new Error('所选 Agent 插件与当前客户端或载体不兼容，请重新选择。');
      }
    }
    return;
  }

  const nativeProfileCarrier =
    (form.acpAgentProvider === 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk' &&
      form.clientId === 'anthropic' &&
      form.carrier === 'sdk') ||
    (form.acpAgentProvider === 'plugin:local.agent-codex-app-server-candidate/codex-app-server' &&
      form.clientId === 'openai' &&
      form.carrier === 'app_server');
  if (
    nativeProfileCarrier &&
    form.configurationSource === 'native_tool' &&
    !form.accountRef.trim() &&
    form.accountBindingMode !== 'override'
  ) {
    if (form.clientId === 'anthropic' && form.executionApproval === 'ask_user')
      throw new Error('本机 Claude SDK 暂不支持逐项审批。');
    return;
  }

  if (form.mcpSupport && (runtime.clientId !== 'openai' || accountAuthType === 'oauth'))
    throw new Error('所选 Agent 插件的此运行方式不支持已启用的 MCP，请先调整成员配置。');

  if (runtime.clientId === 'anthropic' && (form.configurationSource === 'native_tool' || accountAuthType === 'oauth'))
    throw new Error('独立 Claude SDK 需要兼容的 API Key 账户。');
  if (
    runtime.clientId === 'opencode' &&
    (form.configurationSource !== 'native_tool' ||
      form.accountRef?.trim() ||
      form.accountBindingMode === 'override' ||
      form.executionApproval === 'ask_user' ||
      form.cliConfigArgs?.length ||
      Object.keys(form.env ?? {}).length)
  )
    throw new Error('独立 OpenCode 需要本机工具模式，且不支持受管账户、逐项审批、附加 CLI 参数或成员环境覆盖。');
}

function isManagedClaudeSdkCarrier(cat?: CatData | null): cat is CatData {
  return cat?.clientId === 'anthropic' && cat.carrier === 'sdk' && cat.configurationSource !== 'native_tool';
}

export function isManagedStandaloneClaudeSdkRole(
  cat?: CatData | null,
  adapter?: StandaloneMemberDeclaration | null,
): boolean {
  return (
    isManagedClaudeSdkCarrier(cat) && standaloneMemberRuntime(cat.agentProvider, { ...cat, adapter })?.carrier === 'sdk'
  );
}

export function initialState(cat?: CatData | null, draft?: HubCatEditorDraft | null): HubCatEditorFormState {
  const createDraft = !cat ? draft : null;
  const clientId = (cat?.clientId as ClientId | undefined) ?? createDraft?.clientId ?? 'anthropic';
  const persistedCliEffort = cat?.cli?.effort;
  const voiceConfig = cat?.voiceConfig;
  const acpConfig = cat?.acp;
  const nameForCreate = createDraft?.templateName ?? '';
  const catId = cat?.id ?? (nameForCreate ? autoSlug(nameForCreate) : '');
  const mentionPatterns = cat?.mentionPatterns ?? [];
  const identity = cat ? resolveMemberIdentity(cat, cat.identityProfile ?? undefined) : undefined;
  return {
    catId,
    name: cat?.name ?? cat?.displayName ?? createDraft?.templateName ?? '',
    displayName: cat?.displayName ?? cat?.name ?? createDraft?.templateName ?? '',
    variantLabel: cat?.variantLabel ?? '',
    nickname: cat?.nickname ?? createDraft?.templateNickname ?? '',
    avatar: cat?.avatar ?? createDraft?.templateAvatar ?? '',
    banner: cat?.banner ?? '',
    colorPrimary: cat?.color.primary ?? createDraft?.templateColorPrimary ?? UNKNOWN_CAT_COLOR.primary,
    colorSecondary: cat?.color.secondary ?? createDraft?.templateColorSecondary ?? UNKNOWN_CAT_COLOR.secondary,
    mentionPatterns: joinTags(mentionPatterns),
    roleDescription: cat?.roleDescription ?? createDraft?.templateRoleDescription ?? '',
    personality: cat?.personality ?? createDraft?.templatePersonality ?? '',
    teamStrengths: identity?.rosterFields.teamStrengths.configuredValue ?? createDraft?.templateTeamStrengths ?? '',
    caution: identity?.rosterFields.caution.configuredValue ?? '',
    strengths: cat?.strengths?.join(', ') ?? '',
    clientId: (cat?.clientId as ClientId | undefined) ?? createDraft?.clientId ?? 'anthropic',
    configurationSource:
      cat?.configurationSource ??
      (cat || createDraft?.accountRef || (createDraft && !['anthropic', 'openai', 'acp'].includes(createDraft.clientId))
        ? 'managed_account'
        : 'native_tool'),
    accountRef: cat?.accountRef ?? createDraft?.accountRef ?? '',
    accountBindingMode: cat?.accountBindingMode,
    defaultModel:
      (cat?.agyProfile?.carrier === 'native' || cat?.agyProfile?.carrier === 'acp'
        ? cat.agyProfile.model
        : undefined) ??
      cat?.defaultModel ??
      createDraft?.defaultModel ??
      '',
    commandArgs: cat?.commandArgs?.join(' ') ?? createDraft?.commandArgs ?? '',
    cliConfigArgs: [...(cat?.cliConfigArgs ?? [])],
    cliEffort: persistedCliEffort ?? '',
    codexSpeed: cat?.cli?.serviceTier ?? '',
    carrier:
      cat?.carrier ??
      (!cat && !createDraft?.accountRef && clientId === 'openai'
        ? 'app_server'
        : (getCatCarrierOptions(clientId)[0] ?? 'cli')),
    provider: cat?.provider ?? '',
    agyNativeEnabled: cat?.clientId === 'google' && cat?.agyProfile?.carrier === 'native',
    agyAcpEnabled: cat?.clientId === 'google' && cat?.agyProfile?.carrier === 'acp',
    agyProfileEnabled: cat?.agyProfile ? cat.agyProfile.enabled === true : true,
    agyProfileId: cat?.agyProfile?.profileId ?? catId,
    agyAutoApprove:
      (cat?.agyProfile?.carrier === 'native' || cat?.agyProfile?.carrier === 'acp') &&
      cat.agyProfile.autoApprove === true,
    agyHomeRoot: cat?.agyProfile?.homeRoot ?? '',
    agyTrustedWorkspaces: cat?.agyProfile?.trustedWorkspaces?.join('\n') ?? '',
    acpTransport: (acpConfig?.transport as 'stdio' | 'httpstream' | undefined) ?? 'stdio',
    env: cat?.env,
    acpAgentProvider: cat?.agentProvider !== undefined ? cat.agentProvider : acpConfig?.agentProvider,
    acpCommand: acpConfig?.command ?? defaultAcpCommandForClient(clientId),
    acpStartupArgs:
      (acpConfig?.startupArgs ? serializeCommandArgs(acpConfig.startupArgs) : undefined) ??
      defaultAcpStartupArgsForClient(
        (cat?.clientId as ClientId | undefined) ?? createDraft?.clientId ?? 'anthropic',
        (acpConfig?.transport as 'stdio' | 'httpstream' | undefined) ?? 'stdio',
      ),
    acpMaxLiveProcesses: acpConfig?.pool?.maxLiveProcesses !== undefined ? String(acpConfig.pool.maxLiveProcesses) : '',
    acpIdleTtlMinutes:
      acpConfig?.pool?.idleTtlMs !== undefined ? String(Math.round(acpConfig.pool.idleTtlMs / 60_000)) : '',
    executionApproval:
      isManagedStandaloneClaudeSdkRole(cat) ||
      (isManagedClaudeSdkCarrier(cat) &&
        typeof cat.agentProvider === 'string' &&
        cat.agentProvider.startsWith('plugin:'))
        ? cat?.executionApproval
        : (cat?.executionApproval ?? 'auto'),
    mcpSupport: cat?.mcpSupport ?? defaultMcpSupportForClient(clientId),
    sessionChain: String(cat?.sessionChain ?? true) as SessionChainValue,
    contextWindow: cat?.contextWindow ? String(cat.contextWindow) : '',
    voiceVoice: voiceStr(voiceConfig?.voice),
    voiceLangCode: voiceStr(voiceConfig?.langCode),
    voiceSpeed: voiceStr(voiceConfig?.speed),
    voiceRefAudio: voiceStr(voiceConfig?.refAudio),
    voiceRefText: voiceStr(voiceConfig?.refText),
    voiceInstruct: voiceStr(voiceConfig?.instruct),
    voiceTemperature: voiceStr(voiceConfig?.temperature),
  };
}

export function toStrategyForm(entry: CatStrategyEntry): StrategyFormState {
  return {
    overrideRevision: entry.overrideRevision,
    strategy: entry.effective.strategy,
    statusStrategy: entry.effective.strategy,
    warnThreshold: String(entry.effective.thresholds.warn),
    actionThreshold: String(entry.effective.thresholds.action),
    maxCompressions: String(entry.effective.hybrid?.maxCompressions ?? 2),
    source: entry.source,
    revision: entry.revision ?? 'unknown',
    changedAt: entry.changedAt ?? 0,
    executionStatus: entry.executionStatus ?? {
      status: 'unavailable',
      missingCapabilities: ['managed_invocation_boundary'],
    },
  };
}

export function buildStrategyPayload(strategy: StrategyFormState) {
  const warn = Number.parseFloat(strategy.warnThreshold);
  const action = Number.parseFloat(strategy.actionThreshold);
  if (!Number.isFinite(warn) || !Number.isFinite(action)) {
    throw new Error('Session 阈值必须是数字');
  }
  if (warn >= action) {
    throw new Error('Warn Threshold 必须小于 Action Threshold');
  }

  const payload: Record<string, unknown> = {
    strategy: strategy.strategy,
    thresholds: { warn, action },
  };
  if (strategy.strategy === 'hybrid') {
    const maxCompressions = Number(strategy.maxCompressions);
    if (!Number.isInteger(maxCompressions) || maxCompressions <= 0) {
      throw new Error('Max Compressions 必须是正整数');
    }
    payload.hybrid = { maxCompressions };
  }
  return payload;
}

export {
  buildCodexConfigPatches,
  CODEX_APPROVAL_OPTIONS,
  CODEX_AUTH_MODE_OPTIONS,
  CODEX_SANDBOX_OPTIONS,
  type CodexApprovalPolicy,
  type CodexAuthMode,
  type CodexRuntimeSettings,
  type CodexSandboxMode,
  toCodexRuntimeSettings,
} from './hub-cat-editor.codex';
export {
  buildCatPatchPayload,
  buildCatPayload,
  hintModelFormatForClient,
  validateModelFormatForClient,
} from './hub-cat-editor.payload';
