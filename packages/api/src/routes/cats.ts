import type { RedisClient } from '@cat-cafe/shared/utils';
import { projectRoleCard } from '../domains/cats/roles/role-card.js';
import { auditL0Budget } from '../domains/cats/services/context/l0-budget-audit.js';
import type { MemberCanonService } from '../domains/collaborative-content/asset-canon/member-service.js';
import { resolveMemberAgentProvider } from '../domains/plugin/declared/member-agent-provider-choice.js';
import { withTargetAliasMutation } from '../domains/plugin/manager/addressing/target-alias-mutation.js';
import type { registerAgentAccessRoutes } from './agent-adapters/agent-access-routes.js';
import {
  AgentProviderUnavailable,
  type AgentRoleRead,
  type AgentRoleWrite,
  memberRoleAccessError,
} from './agent-adapters/member-role-routes.js';
import { isManagedDshDesktopAcpStartup } from './dsh-desktop-setup.js';
import { registerDshSetupRoutes } from './dsh-setup-route.js';
import { registerMemberCanonResponse } from './member-canon-response.js';
import { registerDshMemberConnectionChecks } from './member-connection-check.js';
import { dshLauncherProfileState, InvalidDshProfile } from './native-dsh-profile.js';
import { discoverNativeRuntimesWithReadiness } from './native-runtimes.js';
import { registerRuntimeCatalogRoute } from './runtime-catalog-route.js';
/**
 * Cats API Routes
 * GET /api/cats - 获取所有猫猫信息
 * GET /api/cats/:id/status - 获取猫猫状态
 */

import { resolve } from 'node:path';
import {
  BUILTIN_CLOUD_IDENTITY_LOCKED_FIELDS,
  BUILTIN_GPT_PRO_CANONICAL_MENTION,
  BUILTIN_GPT_PRO_IDENTITY,
  type BuiltinCloudIdentityLockedField,
  type BuiltinCloudIdentityProtectedField,
  backgroundImageUrlSchema,
  CAT_CARRIERS,
  type CatAdapterNativeToolCapability,
  type CatCarrier,
  type CatConfig,
  type CatId,
  type CliConfig,
  type ClientId,
  catAdapterReadyForNativeTool,
  catClientSupportsCarrier,
  catClientSupportsNativeTool,
  catRegistry,
  type FreshnessCarrierCapability,
  getCliEffortOptionsForProvider,
  getDefaultCliEffortForProvider,
  hasBuiltinGptProCanonicalMention,
  isBuiltinGptProIdentity,
  isDshLauncher,
  MEMBER_CLIENT_IDS,
  normalizeCliEffortForProvider,
  projectBuiltinCloudIdentityProtection,
  type RosterEntry,
  resolveCodexSpeed,
  supportsActiveInvocationGuidance,
} from '@cat-cafe/shared';
import { loadDossierProfiles } from '@cat-cafe/shared/dossier';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  builtinAccountIdForClient,
  resolveBuiltinClientForProvider,
  resolveByAccountRef,
  validateModelFormatForProvider,
  validateRuntimeProviderBinding,
} from '../config/account-resolver.js';
import {
  agyNativeMemberSettingsSchema,
  publicAgyProfile,
  resolveAgyNativeMemberPatch,
} from '../config/agy-native-member-settings.js';
import {
  inheritFullyBlockedMcpCapabilitiesForNewCat,
  removeDeletedCatFromBlockedMcps,
} from '../config/capabilities/capability-orchestrator.js';
import { resolveBoundAccountRefForCat } from '../config/cat-account-binding.js';
import {
  type AcpVariantConfig,
  getAcpConfig,
  getDefaultCatId,
  getRegisteredAcpConfig,
  getRoster,
  loadCatConfig,
  loadResolvedCatConfig,
  loadRuntimeCatConfig,
  loadRuntimeCatConfigAsync,
  readResolvedTemplateSource,
  resolveCatCarrier,
  toAllCatConfigs,
} from '../config/cat-config-loader.js';
import { getCatModel } from '../config/cat-models.js';
import { reconcileCatRegistry } from '../config/cat-registry-reconciliation.js';
import { configEventBus, createChangeSetId } from '../config/config-event-bus.js';
import { getConfiguredMemberWindowSetting, resolveContextCapacity } from '../config/context-capacity.js';
import { readLocalAccountSelection } from '../config/local-account-selection.js';
import {
  assertMemberConfigurationRevision,
  MemberConfigurationConflict,
  MemberConfigurationRevisionRequired,
  memberConfigurationRevision,
  updateMemberWithRevision,
} from '../config/member-config-revision.js';
import { createOwnedRuntimeCat, MemberCreateConflict, memberCreationReceipt } from '../config/member-create-receipt.js';
import { memberEnvironmentSchema } from '../config/member-environment.js';
import { isSavedAgyAcpTransport, resolveSavedAgyAcpCommand } from '../config/native-accounts/agy-profile-home.js';
import { inferOpenCodeProviderFromModelName } from '../config/opencode-model.js';
import { resolveProjectTemplatePath } from '../config/project-template-path.js';
import { getResolvedCats } from '../config/resolved-cats.js';
import {
  createRuntimeCat,
  deleteRuntimeCat,
  readRuntimeAccountMembers,
  readRuntimeCatCatalog,
  withRuntimeCatMutationLock,
} from '../config/runtime-cat-catalog.js';
import {
  deleteRuntimeOverride,
  getRuntimeOverride,
  getRuntimeOverrideRevision,
  setRuntimeOverride,
} from '../config/session-strategy-overrides.js';
import type { InvocationCapacitySnapshot } from '../domains/cats/services/agents/invocation/invocation-capacity-snapshot.js';
import { sessionImplementationKey } from '../domains/cats/services/agents/session-contract/implementation-registry.js';
import { resolveSavedAgentProvider } from '../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import {
  agyAdapterRef,
  dshDesktopAdapterRef,
  officialFirstPartyPluginMetadata,
  resolveCanonicalFirstPartyPluginRef,
  resolveRuntimeMemberSessionRef,
} from '../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { saveSpan } from '../utils/member-save-diagnostics.js';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { resolveHeaderUserId } from '../utils/request-identity.js';

const colorSchema = z.object({
  primary: z.string().min(1),
  secondary: z.string().min(1),
});

const cliEffortSchema = z.string().trim().min(1);
const memberRevisionSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
const deleteCatSchema = z.object({ expectedRevision: memberRevisionSchema }).strict();
const cliSchema = z.object({
  command: z.string().min(1).optional(),
  outputFormat: z.string().min(1).optional(),
  defaultArgs: z.array(z.string().min(1)).optional(),
  effort: cliEffortSchema.nullable().optional(),
  /** F291: null clears the member default and restores Codex user-config inheritance. */
  serviceTier: z.enum(['standard', 'fast']).nullable().optional(),
  /** Read-only input for pre-canonical onboarding request replay; never written into cli. */
  carrier: z.enum(['exec_json', 'app_server']).nullable().optional(),
});
const catCarrierSchema = z.enum(CAT_CARRIERS);

const clientSchema = z.enum(MEMBER_CLIENT_IDS);

/** F161: ACP transport config schema — matches AcpVariantConfig from cat-config-loader. */
const acpConfigSchema = z
  .object({
    agentProvider: z
      .string()
      .regex(/^plugin:[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,63}$/)
      .optional(),
    command: z.string().min(1),
    startupArgs: z.array(z.string()),
    transport: z.enum(['stdio', 'httpstream']).optional(),
    experimental: z.literal(true).optional(),
    mcpWhitelist: z.array(z.string().min(1)).optional(),
    supportsMultiplexing: z.boolean().optional(),
    /** iCode protocol adapter: session/set_model model binding, per-turn session/close, fail-closed permissions. */
    protocolAdapter: z.enum(['icode']).optional(),
    /** iCode: model configuration id sent to session/set_model (distinct from defaultModel). */
    modelProfileId: z.string().min(1).optional(),
    pool: z
      .object({
        maxLiveProcesses: z.number().int().positive().optional(),
        idleTtlMs: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.transport === 'httpstream') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['transport'],
        message: 'ACP httpstream has been retired. Select stdio transport.',
      });
    }
  });
type AcpRouteConfig = z.infer<typeof acpConfigSchema>;

function resolveGenericAcpMcpSupportForPatch(
  explicitMcpSupport: boolean | undefined,
  acpConfig: AcpRouteConfig | null | undefined,
  isClientSwitchToGenericAcp: boolean,
): boolean | undefined {
  if (explicitMcpSupport !== undefined) return explicitMcpSupport;
  if (acpConfig !== undefined && acpConfig !== null) {
    if (acpConfig.mcpWhitelist !== undefined && acpConfig.mcpWhitelist.length > 0) return true;
    if (isClientSwitchToGenericAcp) return true;
    return undefined;
  }
  return isClientSwitchToGenericAcp ? true : undefined;
}

function resolveRequestedCarrier(clientId: ClientId, requested?: CatCarrier): CatCarrier {
  const carrier = clientId === 'acp' ? 'acp' : (requested ?? 'cli');
  if (!catClientSupportsCarrier(clientId, carrier)) {
    throw new Error(`carrier "${carrier}" is not supported by clientId "${clientId}"`);
  }
  return carrier;
}

const catIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/, 'catId must use lowercase letters, numbers, "_" or "-" and start with a letter');

const voiceConfigSchema = z.object({
  voice: z.string().min(1),
  langCode: z.string().min(1),
  speed: z.number().positive().optional(),
  refAudio: z.string().min(1).optional(),
  refText: z.string().min(1).optional(),
  instruct: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

const baseCatSchema = z.object({
  catId: catIdSchema,
  breedId: z.string().trim().min(1).max(64).optional(),
  name: z.string().min(1),
  displayName: z.string().min(1),
  variantLabel: z.string().optional(),
  nickname: z.string().optional(),
  banner: backgroundImageUrlSchema.optional(),
  avatar: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().min(1).optional(),
  ),
  color: colorSchema,
  mentionPatterns: z.array(z.string().min(1)).min(1),
  configurationSource: z.enum(['native_tool', 'managed_account']).optional(),
  agentProvider: z
    .string()
    .regex(/^plugin:[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,63}$/)
    .nullable()
    .optional(),
  accountRef: z.string().min(1).optional(),
  /** clowder-ai#1208: explicit context window cap. undefined=Auto, positive int=Manual.
   *  Old contextBudget (4-field) is no longer accepted — parse tolerance in catalog only. */
  contextWindow: z.number().int().positive().optional(),
  roleDescription: z.string().min(1),
  personality: z.string().optional(),
  teamStrengths: z.string().optional(),
  caution: z.string().nullable().optional(),
  restrictions: z.array(z.string().trim().min(1)).optional(),
  strengths: z.array(z.string().min(1)).optional(),
  sessionChain: z.boolean().optional(),
  executionApproval: z.enum(['auto', 'ask_user']).optional(),
  carrier: catCarrierSchema.optional(),
  voiceConfig: voiceConfigSchema.optional(),
  env: memberEnvironmentSchema.optional(),
});

/** Strip trailing slashes from model names — prevents "MiniMax-M2.7/" artifacts.
 *  Empty string is allowed: OAuth/subscription accounts may omit model and
 *  let the CLI use its built-in default. api_key accounts are validated at
 *  runtime in validateAccountBindingOrThrow where authType is available. */
const modelSchema = z.string().transform((v) => v.replace(/\/+$/, ''));

const createNormalCatSchema = baseCatSchema.extend({
  clientId: clientSchema.exclude(['antigravity', 'acp']),
  defaultModel: modelSchema,
  mcpSupport: z.boolean().optional(),
  cli: cliSchema.optional(),
  cliConfigArgs: z.array(z.string().min(1)).optional(),
  provider: z.string().min(1).optional(),
  acp: acpConfigSchema.optional(), // F161: optional ACP transport for any client
  agyProfile: agyNativeMemberSettingsSchema.optional(),
});

const createAntigravityCatSchema = baseCatSchema.extend({
  agyProfile: z.never().optional(),
  clientId: z.literal('antigravity'),
  defaultModel: modelSchema,
  mcpSupport: z.boolean().optional(),
  commandArgs: z.array(z.string().min(1)).min(1).optional(),
});

/** F161: Generic ACP client — acp section required (it's the only transport). */
const createAcpCatSchema = baseCatSchema.extend({
  agyProfile: z.never().optional(),
  clientId: z.literal('acp'),
  cli: cliSchema.optional(),
  defaultModel: modelSchema,
  mcpSupport: z.boolean().optional(),
  // F161 AC-A5 / KD-1: generic ACP is a transport, not a provider identity — no provider field.
  // Env customization flows through the account's envVars templates. Any incoming provider is
  // dropped by zod (unknown key) so it never reaches persistence.
  acp: acpConfigSchema,
});

const createCatSchema = z.discriminatedUnion('clientId', [
  createNormalCatSchema,
  createAntigravityCatSchema,
  createAcpCatSchema,
]);

const updateCatSchema = z.object({
  breedId: z.string().trim().min(1).max(64).optional(),
  name: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  variantLabel: z.string().nullable().optional(),
  nickname: z.string().optional(),
  avatar: z.string().min(1).optional(),
  banner: backgroundImageUrlSchema.nullable().optional(),
  color: colorSchema.optional(),
  mentionPatterns: z.array(z.string().min(1)).min(1).optional(),
  configurationSource: z.enum(['native_tool', 'managed_account']).nullable().optional(),
  agentProvider: z
    .string()
    .regex(/^plugin:[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,63}$/)
    .nullable()
    .optional(),
  expectedRevision: memberRevisionSchema,
  accountRef: z.string().min(1).nullable().optional(),
  accountBindingMode: z.enum(['follow', 'override']).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  roleDescription: z.string().min(1).optional(),
  personality: z.string().optional(),
  teamStrengths: z.string().optional(),
  caution: z.string().nullable().optional(),
  restrictions: z.array(z.string().trim().min(1)).nullable().optional(),
  strengths: z.array(z.string().min(1)).optional(),
  sessionChain: z.boolean().optional(),
  available: z.boolean().optional(),
  clientId: clientSchema.optional(),
  executionApproval: z.enum(['auto', 'ask_user']).optional(),
  carrier: catCarrierSchema.optional(),
  defaultModel: modelSchema.optional(),
  mcpSupport: z.boolean().optional(),
  // F247 KD-17: nullable to allow removing cli (cloud-only Remote MCP cats skip local dispatch).
  cli: cliSchema.nullable().optional(),
  commandArgs: z.array(z.string().min(1)).optional(),
  cliConfigArgs: z.array(z.string().min(1)).optional(),
  provider: z.string().min(1).nullable().optional(),
  env: memberEnvironmentSchema.nullable().optional(),
  /** Explicit recovery for a historically drifted built-in cloud identity. */
  restoreBuiltinCloudIdentity: z.literal(true).optional(),
  voiceConfig: voiceConfigSchema.nullable().optional(),
  acp: acpConfigSchema.nullable().optional(), // F161: nullable to allow removing ACP transport
  agyProfile: agyNativeMemberSettingsSchema.nullable().optional(),
});

type UpdateCatRequestBody = z.infer<typeof updateCatSchema>;
type CreateCatRequestBody = z.infer<typeof createCatSchema>;

function resolveNativeAvatar(
  clientId: ClientId,
  avatar: string | undefined | null,
  acp?: { command: string; startupArgs: string[] } | null,
): string {
  const value = avatar?.trim();
  if (value) return value;
  if (clientId === 'kimi') return '/avatars/family/kimi.png';
  const acpText = acp ? [acp.command, ...acp.startupArgs].join(' ') : '';
  const isPiAcp = clientId === 'acp' && /(?:^|[\\/])pi(?:[-_.]|$)/i.test(acpText);
  if (isPiAcp) {
    return '/avatars/family/opencode.png';
  }
  return '/avatars/default.png';
}

const BUILTIN_CLOUD_IDENTITY_PROTECTED_ERROR =
  '内置云端成员 @gpt-pro 的身份受保护，不能改所属家族、Client、模型或传输方式。主句柄 @gpt-pro 固定；可以修改名称、头像、昵称和角色资料，并增加其他别名。需要本地 Codex，请新建另一位成员。';

const BUILTIN_CLOUD_HANDLE_RESERVED_ERROR =
  '主句柄 @gpt-pro 专属于内置云端成员，不能分配给其他成员。需要本地 Codex，请使用不同的 Cat ID 和别名。';

const BUILTIN_CLOUD_IDENTITY_REPAIR_ERROR =
  '检测到云端成员 @gpt-pro 的接入身份已经偏离内置定义。请在成员设置中使用“恢复云端身份”；普通编辑不会静默覆盖现有配置。';

function builtinCloudIdentityCandidate(input: { cat: CatConfig; accountRef?: string | null; acp?: unknown }) {
  return {
    id: input.cat.id as string,
    breedId: input.cat.breedId,
    clientId: input.cat.clientId,
    defaultModel: input.cat.defaultModel,
    provider: input.cat.provider,
    mcpSupport: input.cat.mcpSupport,
    accountRef: input.accountRef === undefined ? input.cat.accountRef : input.accountRef,
    cli: input.cat.cli,
    commandArgs: input.cat.commandArgs,
    cliConfigArgs: input.cat.cliConfigArgs,
    acp: input.acp,
    agentProvider: input.cat.agentProvider,
    mentionPatterns: input.cat.mentionPatterns,
  };
}

function builtinCloudIdentityPatchFields(body: UpdateCatRequestBody): BuiltinCloudIdentityProtectedField[] {
  const fields: BuiltinCloudIdentityProtectedField[] = BUILTIN_CLOUD_IDENTITY_LOCKED_FIELDS.filter((field) =>
    Object.hasOwn(body, field),
  );
  if (Object.hasOwn(body, 'mentionPatterns')) fields.push('mentionPatterns');
  return fields;
}

const BUILTIN_CLOUD_IDENTITY_ACCOUNT_REFS = new Set<unknown>([null, BUILTIN_GPT_PRO_IDENTITY.builtinAccountRef]);

const BUILTIN_CLOUD_IDENTITY_PATCH_VALIDATORS = {
  breedId: (value: unknown) => value === BUILTIN_GPT_PRO_IDENTITY.breedId,
  clientId: (value: unknown) => value === BUILTIN_GPT_PRO_IDENTITY.clientId,
  defaultModel: (value: unknown) => value === BUILTIN_GPT_PRO_IDENTITY.defaultModel,
  provider: (value: unknown) => value === BUILTIN_GPT_PRO_IDENTITY.provider,
  mcpSupport: (value: unknown) => value === BUILTIN_GPT_PRO_IDENTITY.mcpSupport,
  accountRef: (value: unknown) => BUILTIN_CLOUD_IDENTITY_ACCOUNT_REFS.has(value),
  cli: (value: unknown) => value === null,
  commandArgs: (value: unknown) => Array.isArray(value) && value.length === 0,
  cliConfigArgs: (value: unknown) => Array.isArray(value) && value.length === 0,
  acp: (value: unknown) => value === null,
  agentProvider: (value: unknown) => value === null,
} satisfies Record<BuiltinCloudIdentityLockedField, (value: unknown) => boolean>;

function builtinCloudIdentityPatchViolationFields(body: UpdateCatRequestBody): BuiltinCloudIdentityProtectedField[] {
  const fields: BuiltinCloudIdentityProtectedField[] = BUILTIN_CLOUD_IDENTITY_LOCKED_FIELDS.filter(
    (field) => Object.hasOwn(body, field) && !BUILTIN_CLOUD_IDENTITY_PATCH_VALIDATORS[field](body[field]),
  );
  if (body.mentionPatterns !== undefined && !hasBuiltinGptProCanonicalMention(body.mentionPatterns)) {
    fields.push('mentionPatterns');
  }
  return fields;
}

function builtinCloudIdentityCreateViolationFields(body: CreateCatRequestBody): BuiltinCloudIdentityProtectedField[] {
  if (!isBuiltinGptProIdentity(body.catId)) {
    return hasBuiltinGptProCanonicalMention(body.mentionPatterns) ? ['mentionPatterns'] : [];
  }

  const fields: BuiltinCloudIdentityProtectedField[] = [];
  if (body.breedId !== undefined && body.breedId !== BUILTIN_GPT_PRO_IDENTITY.breedId) fields.push('breedId');
  if (body.clientId !== BUILTIN_GPT_PRO_IDENTITY.clientId) fields.push('clientId');
  if (body.defaultModel !== BUILTIN_GPT_PRO_IDENTITY.defaultModel) fields.push('defaultModel');
  if (!('provider' in body) || body.provider !== BUILTIN_GPT_PRO_IDENTITY.provider) fields.push('provider');
  if (body.mcpSupport !== undefined && body.mcpSupport !== BUILTIN_GPT_PRO_IDENTITY.mcpSupport) {
    fields.push('mcpSupport');
  }
  if (body.accountRef !== undefined && body.accountRef !== BUILTIN_GPT_PRO_IDENTITY.builtinAccountRef) {
    fields.push('accountRef');
  }
  if ('cli' in body && body.cli != null) fields.push('cli');
  if ('commandArgs' in body && body.commandArgs?.length) fields.push('commandArgs');
  if ('cliConfigArgs' in body && body.cliConfigArgs?.length) fields.push('cliConfigArgs');
  if ('acp' in body && body.acp != null) fields.push('acp');
  if (body.agentProvider != null) fields.push('agentProvider');
  if (!hasBuiltinGptProCanonicalMention(body.mentionPatterns)) fields.push('mentionPatterns');
  return fields;
}

function persistedBuiltinCloudIdentityCat(projectRoot: string, fallback: CatConfig): CatConfig {
  if (!isBuiltinGptProIdentity(fallback.id as string)) return fallback;
  const persisted = toAllCatConfigs(readRuntimeCatCatalog(projectRoot))[fallback.id as string];
  // Some tests and integrations register gpt-pro directly in CatRegistry
  // without owning this project's runtime catalog. In that valid source mode,
  // the resolved registry entry is the only identity truth available.
  return persisted === undefined ? fallback : persisted;
}

function patchOrCurrent<T>(patch: T | undefined, current: T): T {
  return patch === undefined ? current : patch;
}

function projectedBuiltinCloudIdentityAfterPatch(input: {
  current: CatConfig;
  currentAccountRef?: string | null;
  currentAcp?: unknown;
  body: UpdateCatRequestBody;
}) {
  const { current, currentAccountRef, currentAcp, body } = input;
  return projectBuiltinCloudIdentityProtection({
    id: current.id as string,
    breedId: patchOrCurrent(body.breedId, current.breedId),
    clientId: patchOrCurrent(body.clientId, current.clientId),
    defaultModel: patchOrCurrent(body.defaultModel, current.defaultModel),
    provider: body.provider !== undefined ? body.provider : current.provider,
    mcpSupport: patchOrCurrent(body.mcpSupport, current.mcpSupport),
    accountRef:
      body.accountRef !== undefined
        ? body.accountRef
        : currentAccountRef === undefined
          ? current.accountRef
          : currentAccountRef,
    cli: body.cli !== undefined ? body.cli : current.cli,
    commandArgs: body.commandArgs !== undefined ? body.commandArgs : current.commandArgs,
    cliConfigArgs: body.cliConfigArgs !== undefined ? body.cliConfigArgs : current.cliConfigArgs,
    acp: body.acp !== undefined ? body.acp : currentAcp,
    agentProvider: body.agentProvider !== undefined ? body.agentProvider : current.agentProvider,
    mentionPatterns: patchOrCurrent(body.mentionPatterns, current.mentionPatterns),
  });
}

function resolveProjectRoot(): string {
  return resolveActiveProjectRoot();
}

interface CatResponseMetadata {
  roster: RosterEntry | null;
}

function buildCatResponseMetadataResolver(projectRoot: string) {
  let roster: Record<string, RosterEntry> = {};
  try {
    const templatePath = resolveProjectTemplatePath(projectRoot);
    roster = getRoster(loadRuntimeCatConfig(templatePath));
  } catch {
    roster = {};
  }

  return (catId: string): CatResponseMetadata => ({ roster: roster[catId] ?? null });
}

function defaultCliForClient(client: ClientId): { command: string; outputFormat: string } {
  switch (client) {
    case 'anthropic':
      return { command: 'claude', outputFormat: 'stream-json' };
    case 'openai':
      return { command: 'codex', outputFormat: 'json' };
    case 'google':
      return { command: 'agy', outputFormat: 'plainText' };
    case 'kimi':
      return { command: 'kimi', outputFormat: 'stream-json' };
    case 'opencode':
      return { command: 'opencode', outputFormat: 'json' };
    case 'antigravity':
      return { command: 'antigravity', outputFormat: 'json' };
    case 'a2a':
      return { command: 'a2a', outputFormat: 'json' };
    default:
      return { command: client, outputFormat: 'json' };
  }
}

type CliPatch = z.infer<typeof cliSchema>;

function isDefaultAgyAcpLaunch(acp: AcpVariantConfig) {
  return (
    (!acp.agentProvider || acp.agentProvider === agyAdapterRef) &&
    acp.command === 'plugin-agent' &&
    acp.startupArgs.length === 0 &&
    (acp.transport === undefined || acp.transport === 'stdio') &&
    Object.keys(acp).every((key) => ['agentProvider', 'command', 'startupArgs', 'transport', 'pool'].includes(key))
  );
}

function usesOfficialAgyAcp(
  client: ClientId,
  carrier: CatCarrier,
  adapter: CatConfig['agentProvider'],
  profile?: CatConfig['agyProfile'] | null,
): boolean {
  return (
    carrier === 'acp' &&
    adapter === agyAdapterRef &&
    (client === 'acp' || (client === 'google' && profile?.carrier === 'acp'))
  );
}

/**
 * #1208 canonical migration: on any save, promote legacy `cli.contextWindow`
 * to top-level `contextWindow` and strip both `cli.contextWindow` and
 * `cli.autoCompactTokenLimit` from the CLI config (they're derived at runtime).
 */
function canonicalizeContextWindow(
  currentCat: CatConfig,
  bodyContextWindow: number | null | undefined,
): number | null | undefined {
  // Explicit body.contextWindow takes precedence (user set/cleared it).
  if (bodyContextWindow !== undefined) return bodyContextWindow;
  // No body.contextWindow but legacy cli.contextWindow exists → promote.
  const legacyCli = (currentCat.cli as { contextWindow?: number } | undefined)?.contextWindow;
  if (legacyCli != null && legacyCli > 0 && currentCat.contextWindow == null) {
    return legacyCli;
  }
  return undefined; // no change
}

function buildResolvedCliConfig(
  client: ClientId,
  defaultModel: string,
  baseCli: CliConfig,
  patch?: CliPatch,
  preservesMemberEffort = false,
): CliConfig {
  const defaultArgs =
    patch?.defaultArgs !== undefined
      ? patch.defaultArgs.length > 0
        ? patch.defaultArgs
        : undefined
      : baseCli.defaultArgs && baseCli.defaultArgs.length > 0
        ? [...baseCli.defaultArgs]
        : undefined;

  const effortTouched = patch ? Object.hasOwn(patch, 'effort') : false;
  const nextEffort = effortTouched ? patch?.effort : baseCli.effort;
  if (
    nextEffort !== undefined &&
    nextEffort !== null &&
    !preservesMemberEffort &&
    !getCliEffortOptionsForProvider(client, defaultModel)
  ) {
    throw new Error(`client "${client}" does not support cli.effort`);
  }

  const serviceTierTouched = patch ? Object.hasOwn(patch, 'serviceTier') : false;
  const nextServiceTier = serviceTierTouched ? patch?.serviceTier : baseCli.serviceTier;

  // #1208: contextWindow and autoCompactTokenLimit are no longer stored in cli.
  // They are derived at runtime from the top-level contextWindow.
  return {
    command: patch?.command ?? baseCli.command,
    outputFormat: patch?.outputFormat ?? baseCli.outputFormat,
    ...(defaultArgs ? { defaultArgs } : {}),
    ...(nextEffort !== undefined && nextEffort !== null ? { effort: nextEffort } : {}),
    ...(nextServiceTier !== undefined && nextServiceTier !== null ? { serviceTier: nextServiceTier } : {}),
  };
}

function stripCliTransportExtensions(cli: CliConfig, preservesMemberEffort = false): CliConfig {
  const raw = cli as unknown as Record<string, unknown>;
  const {
    effort,
    carrier: _carrier,
    contextWindow: _contextWindow,
    autoCompactTokenLimit: _autoCompactTokenLimit,
    ...base
  } = raw;
  return { ...base, ...(preservesMemberEffort && effort != null ? { effort } : {}) } as unknown as CliConfig;
}

function buildCliForModelSwitch(client: ClientId, defaultModel: string, currentCli: CliConfig): CliConfig {
  const normalizedEffort = currentCli.effort
    ? normalizeCliEffortForProvider(client, currentCli.effort, defaultModel)
    : null;
  return {
    command: currentCli.command,
    outputFormat: currentCli.outputFormat,
    ...(currentCli.defaultArgs?.length ? { defaultArgs: [...currentCli.defaultArgs] } : {}),
    ...(normalizedEffort ? { effort: normalizedEffort } : {}),
    // Requested service tier is also model-independent intent. Runtime compatibility
    // decides whether it is active for the selected model/account.
    ...(currentCli.serviceTier ? { serviceTier: currentCli.serviceTier } : {}),
  };
}

function resolveAccountRef(body: { accountRef?: string | null }): string | undefined | null {
  if (body.accountRef !== undefined) return body.accountRef;
  return undefined;
}

/**
 * Resolve the target CLI config when patching a cat.
 *
 * Rules:
 * - Explicit body.cli takes precedence (including any effort value user sets)
 * - Provider switch: reset CLI to new provider's default (command, outputFormat, effort)
 * - antigravity commandArgs patch: preserve defaultArgs while using antigravity CLI
 */
function resolveNextCli(params: {
  body: UpdateCatRequestBody;
  currentCat: CatConfig;
  effectiveClient: ClientId;
  effectiveDefaultModel: string;
  hasCommandArgsPatch: boolean;
  nextCommandArgs: string[];
  agyAcp: boolean;
}): CliConfig | null | undefined {
  const { body, currentCat, effectiveClient, effectiveDefaultModel, hasCommandArgsPatch, nextCommandArgs, agyAcp } =
    params;
  const isClientSwitch = body.clientId !== undefined && body.clientId !== currentCat.clientId;
  const isModelSwitch = body.defaultModel !== undefined && body.defaultModel !== currentCat.defaultModel;
  const defaultCli = defaultCliForClient(effectiveClient);
  const nativeTool =
    (body.configurationSource === undefined ? currentCat.configurationSource : body.configurationSource) ===
    'native_tool';
  const preservesMemberEffort = nativeTool || agyAcp;
  const defaultEffort = nativeTool ? undefined : getDefaultCliEffortForProvider(effectiveClient);

  if (body.cli !== undefined) {
    // F247 KD-17: explicit null means remove cli (cloud-only mode, Remote MCP cat).
    // Forward null untouched; updateRuntimeCat will delete variant.cli.
    if (body.cli === null) return null;
    const baseCli = (() => {
      if (isClientSwitch || !currentCat.cli) {
        return {
          ...defaultCli,
          ...(defaultEffort ? { effort: defaultEffort } : {}),
        };
      }
      if (isModelSwitch && !preservesMemberEffort)
        return buildCliForModelSwitch(effectiveClient, effectiveDefaultModel, currentCat.cli);
      return currentCat.cli;
    })();
    return buildResolvedCliConfig(effectiveClient, effectiveDefaultModel, baseCli, body.cli, preservesMemberEffort);
  }

  if (isClientSwitch) {
    return {
      ...defaultCli,
      ...(defaultEffort ? { effort: defaultEffort } : {}),
      ...(effectiveClient === 'antigravity' && hasCommandArgsPatch && nextCommandArgs.length > 0
        ? { defaultArgs: nextCommandArgs }
        : {}),
    };
  }

  if (effectiveClient === 'antigravity' && hasCommandArgsPatch) {
    return {
      ...defaultCliForClient('antigravity'),
      ...(nextCommandArgs.length > 0 ? { defaultArgs: nextCommandArgs } : {}),
    };
  }

  if (isModelSwitch && currentCat.cli && !preservesMemberEffort) {
    return buildCliForModelSwitch(effectiveClient, effectiveDefaultModel, currentCat.cli);
  }

  return undefined;
}

function buildEffectiveAccountRefResolver() {
  return async (cat: CatConfig): Promise<string | undefined> => resolveBoundAccountRefForCat('', cat.id, cat);
}

async function validateAccountBindingOrThrow(
  projectRoot: string,
  client: ClientId,
  accountRef?: string | null,
  defaultModel?: string | null,
  providerName?: string | null,
  options?: {
    legacyCompat?: boolean;
    nativeTool?: boolean;
    agentProvider?: string | null;
    carrier?: CatCarrier;
    nativeToolCapability?: CatAdapterNativeToolCapability;
  },
): Promise<void> {
  const remote =
    options?.carrier &&
    resolveRuntimeMemberSessionRef({
      clientId: client,
      carrier: options.carrier,
      agentProvider: options.agentProvider,
    });
  if (remote && 'pluginId' in remote && officialFirstPartyPluginMetadata(remote)?.remoteHttp) {
    if (accountRef?.trim()) throw new Error('远程 Agent 使用宿主提供的连接配置，无需选择模型账号。');
    return;
  }
  // An adapter may declare its own client identity while the Host stores the
  // generic ACP transport. Use that declaration for account compatibility
  // instead of branching on individual plugin references.
  const declaredClient = options?.nativeToolCapability?.clientId;
  if (client === 'acp' && declaredClient) client = declaredClient as ClientId;
  if (options?.nativeTool) {
    if (providerName === 'openai-chatgpt-pro') throw new Error('云端成员不能使用本机工具模式');
    const capability = options.nativeToolCapability;
    const hasDeclaration = capability?.supportsNativeTool !== undefined;
    if (hasDeclaration) {
      if (!options.carrier || !catAdapterReadyForNativeTool(capability, options.carrier))
        throw new Error('此客户端暂不支持本机工具模式，请使用指定服务账号或受支持的 ACP 适配器');
    } else if (!catClientSupportsNativeTool(client, capability, options.carrier)) {
      throw new Error('此客户端暂不支持本机工具模式，请使用指定服务账号或受支持的 ACP 适配器');
    }
    if (!accountRef?.trim()) return;
  }
  const trimmedAccountRef = accountRef?.trim();
  if (client === 'antigravity' && trimmedAccountRef) {
    throw new Error('antigravity client does not support accountRef');
  }
  if (client !== 'antigravity' && !trimmedAccountRef) {
    throw new Error(`client "${client}" requires a provider binding`);
  }
  if (!trimmedAccountRef) return;
  const runtimeProfile = resolveByAccountRef(projectRoot, trimmedAccountRef);
  if (!runtimeProfile) {
    throw new Error(`provider "${trimmedAccountRef}" not found`);
  }
  if (
    options?.nativeTool &&
    runtimeProfile.authType === 'oauth' &&
    trimmedAccountRef !== builtinAccountIdForClient(client)
  ) {
    throw new Error('独立订阅身份需要账号隔离接口；请选择工具当前身份，或保留已有账号配置。');
  }
  // api_key accounts require an explicit model; OAuth/subscription CLIs have defaults
  if (
    runtimeProfile.authType === 'api_key' &&
    !defaultModel?.trim() &&
    !runtimeProfile.syntheticNative &&
    !options?.nativeTool
  ) {
    throw new Error('API Key 认证类型需要指定 Model');
  }
  const compatibilityError = validateRuntimeProviderBinding(client, runtimeProfile, defaultModel);
  if (compatibilityError) {
    throw new Error(compatibilityError);
  }
  const modelFormatError = validateModelFormatForProvider(client, defaultModel, runtimeProfile.authType, providerName, {
    ...options,
    accountModels: runtimeProfile.models,
  });
  if (modelFormatError) {
    throw new Error(modelFormatError);
  }
}

function validateServiceTierMutationOrThrow(
  projectRoot: string,
  client: ClientId,
  accountRef: string | undefined,
  defaultModel: string | undefined | null,
  serviceTier: CliPatch['serviceTier'],
  touched: boolean,
): void {
  if (!touched || serviceTier == null) return;

  const runtimeProfile = accountRef ? resolveByAccountRef(projectRoot, accountRef) : null;
  const resolution = resolveCodexSpeed({
    clientId: client,
    authType: runtimeProfile?.authType,
    model: defaultModel,
    memberDefault: serviceTier,
  });
  if (!resolution.configurable) {
    throw new Error('cli.serviceTier is available only for Codex OAuth bindings');
  }
  if (!resolution.options.includes(serviceTier)) {
    throw new Error(`Codex Fast is not supported by model "${defaultModel ?? ''}"`);
  }
}

async function toCatResponse(
  cat: CatConfig,
  projectRoot: string,
  metadata: CatResponseMetadata,
  resolveEffectiveAccountRef: (cat: CatConfig) => Promise<string | undefined>,
  resolveContextCapacitySnapshot?: (catId: CatId) => InvocationCapacitySnapshot | undefined,
  resolveCarrierCapability?: (catId: CatId) => FreshnessCarrierCapability | undefined,
  cards?: Awaited<ReturnType<AgentRoleRead>>,
) {
  return saveSpan(
    'response.member',
    async () => {
      const acpConfig = getRegisteredAcpConfig(cat.id as string, projectRoot);
      const contextSnapshot = resolveContextCapacitySnapshot?.(cat.id);
      const contextCapability = contextSnapshot?.capability;
      const effectiveAccountRef = await resolveEffectiveAccountRef(cat);
      const carrierCapability = resolveCarrierCapability?.(cat.id);
      const persistedIdentityCat = persistedBuiltinCloudIdentityCat(projectRoot, cat);
      const identityProtection = projectBuiltinCloudIdentityProtection(
        builtinCloudIdentityCandidate({ cat: persistedIdentityCat, accountRef: effectiveAccountRef, acp: acpConfig }),
      );
      const identityProfile = loadDossierProfiles(findMonorepoRoot()).get(cat.id);
      const revision = memberConfigurationRevision(projectRoot, cat.id);
      const card = cards?.get(cat.id);
      return {
        id: cat.id,
        name: cat.name,
        displayName: cat.displayName,
        nickname: cat.nickname,
        // Preserve the identity asset selected by onboarding/manual editing.
        // Omitting this field makes every refreshed native member fall back to
        // the gray default avatar even though the catalog contains the asset.
        avatar: resolveNativeAvatar(cat.clientId, cat.avatar, acpConfig),
        ...(cat.banner ? { banner: cat.banner } : {}),
        color: cat.color,
        mentionPatterns: cat.mentionPatterns,
        breedId: cat.breedId,
        relationshipKey: cat.relationshipKey,
        accountRef: effectiveAccountRef,
        accountBindingMode: cat.accountBindingMode,
        configurationSource: cat.configurationSource,
        // Only the non-secret Desktop HOME binding is needed by the member draft.
        ...(cat.env?.DSH_HOME ? { env: { DSH_HOME: cat.env.DSH_HOME } } : {}),
        agentProvider: cat.agentProvider,
        configurationRevision: revision,
        ...(card && card.configurationRevision === revision ? { client: card.client } : {}),
        clientId: cat.clientId,
        defaultModel: cat.defaultModel,
        isDefaultResponder: cat.id === getDefaultCatId(),
        messageDeliveryCapabilities: {
          guideReply: supportsActiveInvocationGuidance(carrierCapability),
        },
        carrier: cat.carrier,
        cli: cat.cli,
        contextWindow: getConfiguredMemberWindowSetting(cat),
        // #1208 Items 4+6: resolved context window info + client capability for Hub display.
        resolvedContext: (() => {
          const capacity =
            contextSnapshot?.capacity ??
            resolveContextCapacity({
              catId: cat.id as string,
              memberWindowTokens: getConfiguredMemberWindowSetting(cat),
              model: getCatModel(cat.id as string, cat.defaultModel),
            });
          const capabilityInfo = {
            capabilityReason: contextCapability?.reason ?? 'Concrete carrier capability unavailable',
            reportsRuntimeWindow: contextCapability?.reportsRuntimeWindow ?? false,
            authoritativeUsage: contextCapability?.authoritativeUsage ?? false,
            usageTelemetry: contextCapability?.usageTelemetry ?? 'unavailable',
            nativeWindowControl: contextCapability?.nativeWindowControl ?? false,
            nativeCompressionControl: contextCapability?.nativeCompressionControl ?? false,
            observesCompression: contextCapability?.observesCompression ?? false,
          };
          return capacity.source !== 'unresolved'
            ? {
                windowTokens: capacity.windowTokens,
                inputCeilingTokens: capacity.inputCeilingTokens,
                source: capacity.source,
                provenance: capacity.provenance,
                actionable: capacity.actionable,
                ...capabilityInfo,
              }
            : capabilityInfo;
        })(),
        roleDescription: cat.roleDescription,
        personality: cat.personality,
        identitySources: cat.identitySources,
        identityProfile: identityProfile
          ? {
              entityId: identityProfile.entityId,
              l0RosterSummary: identityProfile.l0RosterSummary,
              l0RoutingNote: identityProfile.l0RoutingNote,
            }
          : null,
        teamStrengths: cat.teamStrengths,
        caution: cat.caution,
        restrictions: cat.restrictions ? [...cat.restrictions] : [],
        strengths: cat.strengths,
        sessionChain: cat.sessionChain,
        voiceConfig: cat.voiceConfig,
        commandArgs: cat.commandArgs,
        cliConfigArgs: cat.cliConfigArgs,
        provider: cat.provider,
        variantLabel: cat.variantLabel ?? undefined,
        isDefaultVariant: cat.isDefaultVariant ?? undefined,
        breedDisplayName: cat.breedDisplayName ?? undefined,
        executionApproval: cat.executionApproval,
        mcpSupport: cat.mcpSupport,
        ...(acpConfig ? { acp: acpConfig } : {}),
        ...(cat.agyProfile ? { agyProfile: publicAgyProfile(cat.agyProfile) } : {}),
        ...(identityProtection ? { identityProtection } : {}),
        roster: metadata.roster
          ? {
              family: metadata.roster.family,
              roles: [...metadata.roster.roles],
              lead: metadata.roster.lead,
              available: metadata.roster.available,
              evaluation: metadata.roster.evaluation,
            }
          : null,
      };
    },
    { catId: cat.id },
  );
}

function getManagedCatalogIds(projectRoot: string): Set<string> {
  try {
    return new Set(Object.keys(toAllCatConfigs(loadResolvedCatConfig(resolveProjectTemplatePath(projectRoot)))));
  } catch {
    return new Set();
  }
}

/**
 * #712: Inherit fully-blocked MCP state for all projects with capabilities.json.
 *
 * When a new cat is added, any MCP entry where ALL existing cats are in blockedCats
 * should also block the new cat (the MCP is effectively fully disabled). The main
 * call site only handles projectRoot; this function covers all other projects
 * via the unified listAllProjectPaths (#712).
 */
async function inheritBlockedMcpForAllProjects(
  alreadyHandledRoot: string,
  newCatId: string,
  existingCatIds: ReadonlySet<string>,
): Promise<void> {
  const catCafeRoot = resolveProjectRoot();
  const { listAllProjectPaths } = await import('../config/governance/list-all-projects.js');

  // listAllProjectPaths already excludes catCafeRoot, deduplicates, and validates.
  // We also need catCafeRoot itself if it differs from alreadyHandledRoot.
  const allPaths = await listAllProjectPaths(catCafeRoot);
  if (resolve(catCafeRoot) !== resolve(alreadyHandledRoot)) {
    allPaths.unshift(catCafeRoot);
  }

  // Filter out the already-handled root (caller already did this one)
  const resolvedHandled = resolve(alreadyHandledRoot);
  const toProcess = allPaths.filter((p) => resolve(p) !== resolvedHandled);

  await Promise.all(
    toProcess.map((p) => inheritFullyBlockedMcpCapabilitiesForNewCat(p, newCatId, existingCatIds).catch(() => {})),
  );
}

/**
 * #712: Remove a deleted cat from blockedCats across all projects.
 *
 * Counterpart to inheritBlockedMcpForAllProjects — when a cat is deleted,
 * its ID should be cleaned from every MCP's blockedCats to avoid ghost entries.
 */
async function cleanupBlockedMcpForAllProjects(projectRoot: string, deletedCatId: string): Promise<void> {
  const catCafeRoot = resolveProjectRoot();
  const { listAllProjectPaths } = await import('../config/governance/list-all-projects.js');

  const allPaths = await listAllProjectPaths(catCafeRoot);
  // Also include catCafeRoot itself (listAllProjectPaths excludes it)
  allPaths.unshift(catCafeRoot);
  // And the active projectRoot if different
  if (resolve(projectRoot) !== resolve(catCafeRoot)) {
    const resolvedProject = resolve(projectRoot);
    if (!allPaths.some((p) => resolve(p) === resolvedProject)) {
      allPaths.push(projectRoot);
    }
  }

  await Promise.all(allPaths.map((p) => removeDeletedCatFromBlockedMcps(p, deletedCatId).catch(() => {})));
}

interface CatsRoutesOptions {
  connectionCheckRedis?: RedisClient;
  readOpeningIdentity?: import('../domains/cats/services/agents/providers/l0-input-capture.js').OpeningIdentityReader;
  resolvePluginMcpView?: () => Promise<
    import('../config/capabilities/invocation-plugin-mcp-view.js').InvocationPluginMcpView | undefined
  >;
  memberAssets?: () => MemberCanonService | undefined;
  addressedPlugins?: () =>
    | import('../domains/plugin/manager/addressing/plugin-addressed-targets.js').PluginAddressedTargets
    | undefined;
  onCatalogChanged?: (cats: Record<string, CatConfig>) => Promise<void> | void;
  resolveContextCapacitySnapshot?: (catId: CatId) => InvocationCapacitySnapshot | undefined;
  agentRoleRead?: AgentRoleRead;
  agentRoleWrite?: AgentRoleWrite;
  readDshConnectionGeneration?: () => Promise<string | undefined>;
  readDshConnectionGenerationDetail?: () => Promise<
    import('./agent-adapters/dsh-connection-generation.js').DshConnectionGenerationDetail
  >;
  runDshConnectionDiagnostic?: import('./agent-adapters/dsh-connection-diagnostic.js').RunDshConnectionDiagnostic;
  nativeRuntimeDiscovery?: ReturnType<typeof registerAgentAccessRoutes>['readLegacyNativeRuntimes'];
  agentAccessDetection?: ReturnType<typeof registerAgentAccessRoutes>['readDetection'];
  readAdapterModelCatalog?: import('./dsh-setup-route.js').DshSetupRouteOptions['readAdapterModelCatalog'];
  readDshAdapterDesktop?: ReturnType<typeof registerAgentAccessRoutes>['readDshAdapterDesktop'];
  dshDesktopOnboardingOwned?: (command?: string) => Promise<boolean>;
  isAgentProviderRegistered?: (ref: string) => boolean;
  /** Same detect result the discovery surface exposes; never a per-plugin allowlist. */
  readAgentAdapterCapability?: (ref: string) => Promise<CatAdapterNativeToolCapability | undefined>;
  runtimeCatalog?: Parameters<typeof registerRuntimeCatalogRoute>[1];
  resolveCarrierCapability?: (catId: CatId) => FreshnessCarrierCapability | undefined;
}

export const catsRoutes: FastifyPluginAsync<CatsRoutesOptions> = async (app, opts) => {
  async function adapterNativeToolCapability(
    provider: string | null | undefined,
  ): Promise<CatAdapterNativeToolCapability | undefined> {
    if (!provider || !opts.readAgentAdapterCapability) return undefined;
    try {
      return await opts.readAgentAdapterCapability(provider);
    } catch {
      return undefined;
    }
  }

  app.get('/api/cats/l0-budget', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Identity required' });
    try {
      return await auditL0Budget({
        projectRoot: resolveProjectRoot(),
        userId,
        readOpeningIdentity: opts.readOpeningIdentity,
      });
    } catch {
      // Sources can contain private member data. Do not put errors or prompt bytes in the response.
      return reply.code(503).send({ error: 'L0 budget audit unavailable' });
    }
  });
  if (opts.memberAssets) registerMemberCanonResponse(app, opts.memberAssets);
  registerRuntimeCatalogRoute(app, opts.runtimeCatalog);
  registerDshSetupRoutes(app, {
    runConnection: opts.runDshConnectionDiagnostic,
    readConnectionGeneration: opts.readDshConnectionGeneration,
    readConnectionGenerationDetail: opts.readDshConnectionGenerationDetail,
    readDetection: opts.agentAccessDetection,
    readDshAdapterDesktop: opts.readDshAdapterDesktop,
    dshDesktopOnboardingOwned: opts.dshDesktopOnboardingOwned,
    readAdapterModelCatalog: opts.readAdapterModelCatalog,
  });
  registerDshMemberConnectionChecks(app, {
    redis: opts.connectionCheckRedis,
    resolvePluginMcpView: opts.resolvePluginMcpView,
    runConnection: opts.runDshConnectionDiagnostic,
    readConnectionGeneration: opts.readDshConnectionGeneration,
    readConnectionGenerationDetail: opts.readDshConnectionGenerationDetail,
  });
  app.get('/api/cats/native-runtimes', async (request, reply) => {
    const operator = resolveHeaderUserId(request);
    if (!operator) return reply.code(401).send({ error: '需要登录后检查本机工具' });
    const root = resolveProjectRoot();
    const refresh = (request.query as { refresh?: string }).refresh === '1';
    const result = opts.nativeRuntimeDiscovery
      ? await opts.nativeRuntimeDiscovery(root, refresh, request, reply, operator)
      : await discoverNativeRuntimesWithReadiness(root, refresh);
    if (!(await opts.dshDesktopOnboardingOwned?.())) return result;
    return {
      ...result,
      runtimes: result.runtimes.filter(
        (item) => item.id === dshDesktopAdapterRef || !('dshDesktop' in item && item.dshDesktop),
      ),
    };
  });
  // GET /api/cat-templates - 获取角色模板（纯灵魂层，不含 client/model 绑定）
  app.get('/api/cat-templates', async () => {
    try {
      const projectRoot = resolveProjectRoot();
      const templatePath = resolveProjectTemplatePath(projectRoot);
      const raw = JSON.parse(readResolvedTemplateSource(templatePath)) as {
        roleTemplates?: {
          id: string;
          name: string;
          nickname?: string;
          avatar: string;
          color: { primary: string; secondary: string };
          roleDescription: string;
          personality: string;
          teamStrengths?: string;
          /** Neutral onboarding hints; returned verbatim so callers can rank providers. */
          preferredProviders?: string[];
          defaultSelected?: boolean;
        }[];
        clientDefaults?: Record<string, { defaultModel: string; models: string[] }>;
      };
      if (raw.roleTemplates && raw.roleTemplates.length > 0) {
        return { templates: raw.roleTemplates, clientDefaults: raw.clientDefaults ?? {} };
      }
      // Fallback: extract from breeds (legacy)
      const templateConfig = loadCatConfig(templatePath);
      const allCats = Object.values(toAllCatConfigs(templateConfig));
      const templateCats = allCats.filter((c) => c.isDefaultVariant);
      return {
        templates: templateCats.map((cat) => ({
          id: cat.breedId ?? cat.id,
          name: cat.breedDisplayName ?? cat.displayName ?? cat.name,
          nickname: cat.nickname,
          avatar: cat.avatar,
          color: cat.color,
          roleDescription: cat.roleDescription,
          personality: cat.personality,
          teamStrengths: cat.teamStrengths,
        })),
        clientDefaults: {},
      };
    } catch (err) {
      app.log.warn({ err }, 'Failed to load cat templates');
      return { templates: [], clientDefaults: {} };
    }
  });

  // GET /api/cats - 获取所有猫猫配置
  app.get('/api/cats', async (request, reply) => {
    const projectRoot = resolveProjectRoot();
    const catalog = await loadRuntimeCatConfigAsync(resolveProjectTemplatePath(projectRoot)).catch(() => undefined);
    const roster = catalog ? getRoster(catalog) : {};
    const configs = { ...catRegistry.getAllConfigs(), ...(catalog ? toAllCatConfigs(catalog) : {}) };
    const resolveEffectiveAccountRef = buildEffectiveAccountRefResolver();
    const operator = resolveHeaderUserId(request);
    const cards = operator ? await opts.agentRoleRead?.(request, reply, operator) : undefined;
    return {
      cats: await Promise.all(
        Object.values(configs).map((cat) =>
          toCatResponse(
            cat,
            projectRoot,
            { roster: roster[cat.id] ?? null },
            resolveEffectiveAccountRef,
            opts.resolveContextCapacitySnapshot,
            opts.resolveCarrierCapability,
            cards,
          ),
        ),
      ),
    };
  });

  app.post('/api/cats', async (request, reply) =>
    withTargetAliasMutation(async () => {
      const operator = resolveHeaderUserId(request);
      if (!operator) {
        reply.status(400);
        return { error: 'Identity required (X-Cat-Cafe-User header)' };
      }
      const denied = opts.agentRoleWrite && memberRoleAccessError(request, operator);
      if (denied) return reply.code(denied.status).send({ error: denied.error });

      if (request.body != null && typeof request.body === 'object' && Object.hasOwn(request.body, 'sessionChain')) {
        reply.status(400);
        return { error: 'Legacy sessionChain writes are not accepted; configure session strategy intent instead' };
      }
      const parsed = createCatSchema.safeParse(request.body);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Invalid request', details: parsed.error.issues };
      }

      const body = parsed.data;

      const createViolationFields = builtinCloudIdentityCreateViolationFields(body);
      if (createViolationFields.length > 0) {
        reply.status(409);
        return {
          code: isBuiltinGptProIdentity(body.catId)
            ? 'BUILTIN_CLOUD_IDENTITY_PROTECTED'
            : 'BUILTIN_CLOUD_HANDLE_RESERVED',
          error: isBuiltinGptProIdentity(body.catId)
            ? BUILTIN_CLOUD_IDENTITY_PROTECTED_ERROR
            : BUILTIN_CLOUD_HANDLE_RESERVED_ERROR,
          protectedFields: createViolationFields,
        };
      }

      const projectRoot = resolveProjectRoot();
      const managedIdsBefore = getManagedCatalogIds(projectRoot);
      let requestedCarrier: CatCarrier;
      try {
        requestedCarrier = resolveRequestedCarrier(
          body.clientId,
          resolveCatCarrier(
            {
              clientId: body.clientId,
              carrier: body.carrier,
              configurationSource: body.configurationSource,
              acp: 'acp' in body ? body.acp : undefined,
              cli: 'cli' in body ? { carrier: body.cli?.carrier ?? undefined } : undefined,
            },
            '',
          ),
        );
        if (requestedCarrier === 'acp' && !('acp' in body && body.acp)) {
          throw new Error('carrier "acp" requires an acp config (command + startupArgs)');
        }
      } catch (err) {
        reply.status(400);
        return { error: err instanceof Error ? err.message : String(err) };
      }

      let receipt: ReturnType<typeof memberCreationReceipt>;
      try {
        receipt = memberCreationReceipt(
          operator,
          request.headers['x-cat-cafe-onboarding-journey'],
          request.headers['idempotency-key'],
          body,
        );
      } catch (error) {
        return reply.code(409).send({
          code: 'member_creation_conflict',
          error: error instanceof Error ? error.message : 'Creation conflict',
        });
      }
      const chosen = resolveMemberAgentProvider({
        clientId: body.clientId,
        carrier: requestedCarrier,
        requested: body.agentProvider === undefined && 'acp' in body ? body.acp?.agentProvider : body.agentProvider,
        isRegistered: opts.isAgentProviderRegistered,
        strict: process.platform === 'win32',
      });
      if (chosen.provider !== undefined) body.agentProvider = chosen.provider;
      let replayed = false;
      if (!receipt && (managedIdsBefore.has(body.catId) || catRegistry.tryGet(body.catId)))
        return reply.code(409).send({
          code: 'member_creation_conflict',
          error: `Member ID "${body.catId}" is occupied; choose another ID or explicitly edit that member`,
        });

      if (!receipt) {
        for (const alias of [body.catId, ...(body.mentionPatterns ?? [])]) {
          if (alias && (await opts.addressedPlugins?.()?.aliasInUse(alias, undefined, false))) {
            return reply.code(400).send({ error: `别名 "${alias}" 已被插件使用` });
          }
        }
      }

      // Validate alias uniqueness across all existing members
      if (!receipt && body.mentionPatterns?.length) {
        const allConfigs = catRegistry.getAllConfigs();
        for (const pattern of body.mentionPatterns) {
          const normalized = pattern.toLowerCase();
          for (const [existingId, existingConfig] of Object.entries(allConfigs)) {
            if (existingConfig.mentionPatterns.some((p: string) => p.toLowerCase() === normalized)) {
              reply.status(400);
              return { error: `别名 "${pattern}" 已被成员 "${existingId}" 使用` };
            }
          }
        }
      }

      const accountRef = resolveAccountRef(body);
      try {
        const createRuntimeCatSerialized = async (input: Parameters<typeof createRuntimeCat>[1]) => {
          const normalized = { ...input, agentProvider: body.agentProvider };
          const validateNew = async () => {
            if (chosen.blocked) throw new MemberCreateConflict('此客户端接入方式需要已启用的匹配插件。');
            if (body.configurationSource !== 'native_tool' || !('acp' in body) || !body.acp) return;
            const acp = body.acp;
            if (
              dshLauncherProfileState(acp.command, acp.startupArgs, projectRoot, body.env?.DSH_HOME) ===
              'acp_profile_invalid'
            )
              throw new InvalidDshProfile('DSH 的现有 ACP profile 无效，请先在客户端修复配置。');
            if (
              !normalized.agentProvider &&
              !acp.agentProvider &&
              acp.transport !== 'httpstream' &&
              isDshLauncher(acp.command, acp.startupArgs) &&
              (await isManagedDshDesktopAcpStartup(projectRoot, acp.startupArgs, body.env?.DSH_HOME)) &&
              (await opts.dshDesktopOnboardingOwned?.(acp.command))
            )
              throw new MemberCreateConflict('请重新检测客户端，选择 DSH Desktop 插件后再创建成员。');
          };
          const writeRole = opts.agentRoleWrite;
          const result = await withRuntimeCatMutationLock(projectRoot, async () => {
            if (!writeRole) return createOwnedRuntimeCat(projectRoot, normalized, receipt, validateNew);
            const saved = await writeRole(
              request,
              reply,
              operator,
              { kind: 'create', input: normalized, receipt },
              validateNew,
            );
            if (saved.status !== 'committed') throw new Error('Host did not create the requested role');
            return { id: saved.catId, replayed: saved.replayed === true };
          });
          body.catId = result.id;
          replayed = result.replayed;
          managedIdsBefore.delete(result.id);
        };
        /* Infer provider for opencode API-key accounts from the model name when no
         explicit provider is given. This avoids hard-coding 'openai' for all bare
         models — Anthropic/Google accounts get the correct adapter.
         Unknown model prefixes → undefined → validation error preserved. */
        const explicitProvider = 'provider' in body ? body.provider : undefined;
        const providerNameForValidation =
          explicitProvider ??
          (body.clientId === 'opencode' && body.defaultModel && !body.defaultModel.includes('/')
            ? inferOpenCodeProviderFromModelName(body.defaultModel)
            : undefined);
        const nativeToolCapability = await adapterNativeToolCapability(body.agentProvider);
        await validateAccountBindingOrThrow(
          projectRoot,
          body.clientId,
          accountRef,
          body.defaultModel,
          providerNameForValidation,
          {
            nativeTool: body.configurationSource === 'native_tool',
            agentProvider: body.agentProvider,
            carrier: requestedCarrier,
            nativeToolCapability,
          },
        );
        validateServiceTierMutationOrThrow(
          projectRoot,
          body.clientId,
          accountRef ?? undefined,
          body.defaultModel,
          'cli' in body ? body.cli?.serviceTier : undefined,
          'cli' in body && body.cli !== undefined && Object.hasOwn(body.cli, 'serviceTier'),
        );
        const resolvedAvatar = resolveNativeAvatar(body.clientId, body.avatar, 'acp' in body ? body.acp : undefined);
        if (body.clientId === 'antigravity') {
          await createRuntimeCatSerialized({
            catId: body.catId,
            ...(body.env ? { env: body.env } : {}),
            configurationSource: body.configurationSource,
            breedId: body.breedId,
            name: body.name,
            displayName: body.displayName,
            variantLabel: body.variantLabel,
            nickname: body.nickname,
            avatar: resolvedAvatar,
            ...(body.banner ? { banner: body.banner } : {}),
            color: body.color,
            mentionPatterns: body.mentionPatterns,
            ...(accountRef !== undefined ? { accountRef: accountRef ?? undefined } : {}),
            contextWindow: body.contextWindow,
            roleDescription: body.roleDescription,
            personality: body.personality,
            teamStrengths: body.teamStrengths,
            caution: body.caution,
            ...(body.restrictions !== undefined ? { restrictions: body.restrictions } : {}),
            strengths: body.strengths,
            clientId: 'antigravity',
            carrier: requestedCarrier,
            defaultModel: body.defaultModel,
            mcpSupport: body.mcpSupport ?? true,
            cli: {
              ...defaultCliForClient('antigravity'),
              ...(body.commandArgs ? { defaultArgs: body.commandArgs } : {}),
            },
            commandArgs: body.commandArgs,
            ...(body.voiceConfig ? { voiceConfig: body.voiceConfig } : {}),
          });
        } else if (body.clientId === 'acp') {
          const agyAcp = usesOfficialAgyAcp(body.clientId, requestedCarrier, body.agentProvider);
          await createRuntimeCatSerialized({
            catId: body.catId,
            ...(body.env ? { env: body.env } : {}),
            configurationSource: body.configurationSource,
            breedId: body.breedId,
            name: body.name,
            displayName: body.displayName,
            variantLabel: body.variantLabel,
            nickname: body.nickname,
            avatar: resolvedAvatar,
            ...(body.banner ? { banner: body.banner } : {}),
            color: body.color,
            mentionPatterns: body.mentionPatterns,
            ...(accountRef !== undefined ? { accountRef: accountRef ?? undefined } : {}),
            contextWindow: body.contextWindow,
            roleDescription: body.roleDescription,
            personality: body.personality,
            teamStrengths: body.teamStrengths,
            caution: body.caution,
            ...(body.restrictions !== undefined ? { restrictions: body.restrictions } : {}),
            strengths: body.strengths,
            ...(body.executionApproval ? { executionApproval: body.executionApproval } : {}),
            clientId: 'acp',
            carrier: 'acp',
            defaultModel: body.defaultModel,
            mcpSupport: body.mcpSupport ?? true,
            cli:
              body.configurationSource === 'native_tool' || agyAcp
                ? buildResolvedCliConfig(
                    'acp',
                    body.defaultModel,
                    defaultCliForClient('acp'),
                    body.configurationSource === 'native_tool' ? body.cli : { effort: body.cli?.effort },
                    true,
                  )
                : defaultCliForClient('acp'),
            // F161 AC-A5 / KD-1: generic ACP never carries provider (already stripped by schema).
            ...(body.voiceConfig ? { voiceConfig: body.voiceConfig } : {}),
            acp: body.acp,
          });
        } else {
          // F247 KD-17: cloud-only providers (Remote MCP) skip local CLI dispatch.
          const agyProfile = resolveAgyNativeMemberPatch({
            projectRoot,
            requested: body.agyProfile,
            clientId: body.clientId,
            carrier: requestedCarrier,
            acp: body.acp,
            model: body.defaultModel,
            accountRef: accountRef ?? undefined,
            cliConfigArgs: body.cliConfigArgs,
          });
          // Caller signals cloud-only via provider="openai-chatgpt-pro" (future: more cloud markers).
          const explicitProviderForCloud = 'provider' in body ? body.provider : undefined;
          const isCloudOnlyProvider = explicitProviderForCloud === 'openai-chatgpt-pro';
          const usesAcpTransport = requestedCarrier === 'acp';
          const agyAcp = usesOfficialAgyAcp(body.clientId, requestedCarrier, body.agentProvider, agyProfile);
          const resolvedCli = isCloudOnlyProvider
            ? undefined
            : (() => {
                const cli = buildResolvedCliConfig(
                  body.clientId,
                  body.defaultModel,
                  defaultCliForClient(body.clientId),
                  body.cli,
                  body.configurationSource === 'native_tool' || agyAcp,
                );
                return usesAcpTransport && body.configurationSource !== 'native_tool'
                  ? stripCliTransportExtensions(cli, agyAcp)
                  : cli;
              })();
          await createRuntimeCatSerialized({
            catId: body.catId,
            configurationSource: body.configurationSource,
            breedId: body.breedId,
            name: body.name,
            displayName: body.displayName,
            variantLabel: body.variantLabel,
            nickname: body.nickname,
            avatar: resolvedAvatar,
            ...(body.banner ? { banner: body.banner } : {}),
            color: body.color,
            mentionPatterns: body.mentionPatterns,
            ...(body.env ? { env: body.env } : {}),
            ...(accountRef !== undefined ? { accountRef: accountRef ?? undefined } : {}),
            contextWindow: body.contextWindow,
            roleDescription: body.roleDescription,
            personality: body.personality,
            teamStrengths: body.teamStrengths,
            caution: body.caution,
            ...(body.restrictions !== undefined ? { restrictions: body.restrictions } : {}),
            strengths: body.strengths,
            ...(body.executionApproval ? { executionApproval: body.executionApproval } : {}),
            clientId: body.clientId,
            carrier: requestedCarrier,
            defaultModel: body.defaultModel,
            mcpSupport:
              body.mcpSupport ??
              (body.clientId === 'anthropic' ||
                body.clientId === 'openai' ||
                body.clientId === 'google' ||
                body.clientId === 'kimi' ||
                body.clientId === 'opencode'),
            // F247 KD-17: cli omitted when cloud-only (Remote MCP) provider.
            ...(resolvedCli ? { cli: resolvedCli } : {}),
            ...(!usesAcpTransport && body.cliConfigArgs ? { cliConfigArgs: body.cliConfigArgs } : {}),
            ...(body.provider || providerNameForValidation
              ? { provider: body.provider ?? providerNameForValidation }
              : {}),
            ...(body.voiceConfig ? { voiceConfig: body.voiceConfig } : {}),
            ...(body.acp ? { acp: body.acp } : {}),
            ...(agyProfile ? { agyProfile } : {}),
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof MemberCreateConflict)
          return reply.code(409).send({ code: 'member_creation_conflict', error: message });
        if (err instanceof InvalidDshProfile)
          return reply.code(400).send({ code: 'acp_profile_invalid', error: message });
        if (err instanceof AgentProviderUnavailable)
          return reply.code(409).send({ code: 'agent_provider_unavailable', error: message });
        reply.status(400);
        return { error: message };
      }

      await inheritFullyBlockedMcpCapabilitiesForNewCat(projectRoot, body.catId, managedIdsBefore);
      // #712: Also inherit fully-blocked MCP state for all governance-registered projects.
      // Without this, only the active project's capabilities.json gets the new cat added
      // to blockedCats — other projects' fully-disabled MCPs silently become enabled for
      // the new member.
      await inheritBlockedMcpForAllProjects(projectRoot, body.catId, managedIdsBefore);
      const resolved = await reconcileCatRegistry(projectRoot, managedIdsBefore);
      await configEventBus.emitChangeAsync({
        source: 'cat-config',
        scope: 'domain',
        changedKeys: [body.catId],
        changeSetId: createChangeSetId(),
        timestamp: Date.now(),
      });
      const cat = resolved[body.catId];
      const metadata = buildCatResponseMetadataResolver(projectRoot);
      const resolveEffectiveAccountRef = buildEffectiveAccountRefResolver();
      reply.status(replayed ? 200 : 201);
      return {
        cat: await toCatResponse(
          cat,
          projectRoot,
          metadata(cat.id),
          resolveEffectiveAccountRef,
          opts.resolveContextCapacitySnapshot,
        ),
        updatedBy: operator,
        ...(replayed ? { idempotent: true } : {}),
      };
    }),
  );

  app.patch<{ Params: { id: string } }>('/api/cats/:id', async (request, reply) =>
    withTargetAliasMutation(async () => {
      const operator = resolveHeaderUserId(request);
      if (!operator) {
        reply.status(400);
        return { error: 'Identity required (X-Cat-Cafe-User header)' };
      }
      const denied = opts.agentRoleWrite && memberRoleAccessError(request, operator);
      if (denied) return reply.code(denied.status).send({ error: denied.error });

      if (request.body != null && typeof request.body === 'object' && Object.hasOwn(request.body, 'sessionChain')) {
        reply.status(400);
        return { error: 'Legacy sessionChain writes are not accepted; configure session strategy intent instead' };
      }
      const parsed = updateCatSchema.safeParse(request.body);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Invalid request', details: parsed.error.issues };
      }

      const body = parsed.data;
      if (body.avatar !== undefined && opts.memberAssets?.()?.binding(request.params.id)) {
        const mixed = Object.keys(body).some((key) => key !== 'avatar' && key !== 'expectedRevision');
        return reply.code(409).send({
          error: mixed ? 'canon_avatar_mixed_patch' : 'canon_avatar_selection_required',
          message: '头像已关联正典，请在外观里单独选择并保存头像。',
        });
      }
      const restoringBuiltinCloudIdentity = body.restoreBuiltinCloudIdentity === true;
      const patchViolationFields = isBuiltinGptProIdentity(request.params.id)
        ? builtinCloudIdentityPatchViolationFields(body)
        : [];

      // Reject an explicitly unsafe built-in identity mutation before resolving or
      // bootstrapping the runtime catalog. A rejected write must be side-effect free.
      if (!restoringBuiltinCloudIdentity && patchViolationFields.length > 0) {
        reply.status(409);
        return {
          code: 'BUILTIN_CLOUD_IDENTITY_PROTECTED',
          error: BUILTIN_CLOUD_IDENTITY_PROTECTED_ERROR,
          protectedFields: patchViolationFields,
        };
      }
      if (
        !isBuiltinGptProIdentity(request.params.id) &&
        body.mentionPatterns !== undefined &&
        hasBuiltinGptProCanonicalMention(body.mentionPatterns)
      ) {
        reply.status(409);
        return {
          code: 'BUILTIN_CLOUD_HANDLE_RESERVED',
          error: BUILTIN_CLOUD_HANDLE_RESERVED_ERROR,
          protectedFields: ['mentionPatterns'],
        };
      }

      const projectRoot = resolveProjectRoot();

      if (body.mentionPatterns?.length) {
        for (const alias of body.mentionPatterns) {
          if (await opts.addressedPlugins?.()?.aliasInUse(alias, undefined, false)) {
            return reply.code(400).send({ error: `别名 "${alias}" 已被插件使用` });
          }
        }
      }

      // Validate alias uniqueness when mentionPatterns are being updated
      if (body.mentionPatterns?.length) {
        const allConfigs = catRegistry.getAllConfigs();
        for (const pattern of body.mentionPatterns) {
          const normalized = pattern.toLowerCase();
          for (const [existingId, existingConfig] of Object.entries(allConfigs)) {
            if (existingId === request.params.id) continue; // skip self
            if (existingConfig.mentionPatterns.some((p: string) => p.toLowerCase() === normalized)) {
              reply.status(400);
              return { error: `别名 "${pattern}" 已被成员 "${existingId}" 使用` };
            }
          }
        }
      }

      const resolveEffectiveAccountRef = buildEffectiveAccountRefResolver();
      const currentCat =
        getResolvedCats(projectRoot)[request.params.id] ?? catRegistry.tryGet(request.params.id)?.config;
      if (!currentCat) {
        reply.status(404);
        return { error: `Cat "${request.params.id}" not found` };
      }
      const currentEffectiveAccountRef = await saveSpan('member.account', () => resolveEffectiveAccountRef(currentCat));
      const currentAcpConfig = getAcpConfig(request.params.id as string, projectRoot);
      const persistedIdentityCat = persistedBuiltinCloudIdentityCat(projectRoot, currentCat);
      const currentIdentityProtection = projectBuiltinCloudIdentityProtection(
        builtinCloudIdentityCandidate({
          cat: persistedIdentityCat,
          accountRef: currentEffectiveAccountRef,
          acp: currentAcpConfig,
        }),
      );
      const protectedIdentityFields = builtinCloudIdentityPatchFields(body);

      if (restoringBuiltinCloudIdentity && !isBuiltinGptProIdentity(request.params.id)) {
        reply.status(400);
        return {
          code: 'BUILTIN_CLOUD_IDENTITY_RESTORE_UNAVAILABLE',
          error: '这个成员不是内置云端身份，不能使用“恢复云端身份”。',
        };
      }
      if (
        restoringBuiltinCloudIdentity &&
        Object.keys(body).some((field) => field !== 'restoreBuiltinCloudIdentity' && field !== 'expectedRevision')
      ) {
        reply.status(400);
        return {
          code: 'BUILTIN_CLOUD_IDENTITY_RESTORE_MIXED_PATCH',
          error: '“恢复云端身份”必须单独执行，不能同时修改 Client、模型或传输配置。',
        };
      }
      if (currentIdentityProtection && !restoringBuiltinCloudIdentity && protectedIdentityFields.length > 0) {
        if (currentIdentityProtection.state === 'drifted') {
          reply.status(409);
          return {
            code: 'BUILTIN_CLOUD_IDENTITY_REPAIR_REQUIRED',
            error: BUILTIN_CLOUD_IDENTITY_REPAIR_ERROR,
            driftedFields: currentIdentityProtection.driftedFields,
          };
        }
        const projectedIdentity = projectedBuiltinCloudIdentityAfterPatch({
          current: persistedIdentityCat,
          currentAccountRef: currentEffectiveAccountRef,
          currentAcp: currentAcpConfig,
          body,
        });
        if (projectedIdentity?.state === 'drifted') {
          reply.status(409);
          return {
            code: 'BUILTIN_CLOUD_IDENTITY_PROTECTED',
            error: BUILTIN_CLOUD_IDENTITY_PROTECTED_ERROR,
            protectedFields: protectedIdentityFields,
          };
        }
      }

      if (currentIdentityProtection && body.configurationSource !== undefined) {
        reply.status(409);
        return { code: 'BUILTIN_CLOUD_IDENTITY_PROTECTED', error: BUILTIN_CLOUD_IDENTITY_PROTECTED_ERROR };
      }
      const effectiveSource =
        body.configurationSource === undefined ? currentCat.configurationSource : body.configurationSource;
      const nativeTool = effectiveSource === 'native_tool';
      const effectiveClient = restoringBuiltinCloudIdentity
        ? BUILTIN_GPT_PRO_IDENTITY.clientId
        : patchOrCurrent(body.clientId, currentCat.clientId);
      let effectiveCarrier: CatCarrier;
      try {
        effectiveCarrier = resolveRequestedCarrier(
          effectiveClient,
          restoringBuiltinCloudIdentity
            ? undefined
            : (body.carrier ?? (body.clientId !== undefined ? undefined : currentCat.carrier)),
        );
      } catch (err) {
        reply.status(400);
        return { error: err instanceof Error ? err.message : String(err) };
      }
      let targetAccountRef = restoringBuiltinCloudIdentity ? null : resolveAccountRef(body);
      let effectiveAccountRef = restoringBuiltinCloudIdentity
        ? BUILTIN_GPT_PRO_IDENTITY.builtinAccountRef
        : targetAccountRef !== undefined
          ? targetAccountRef === null
            ? undefined
            : targetAccountRef
          : currentEffectiveAccountRef;
      const effectiveDefaultModel = restoringBuiltinCloudIdentity
        ? BUILTIN_GPT_PRO_IDENTITY.defaultModel
        : patchOrCurrent(body.defaultModel, currentCat.defaultModel);

      // Auto-rebase builtin binding when switching client families.
      // When the editor sends the old client's builtin accountRef during a provider switch,
      // rebase to the new client's builtin so validation doesn't reject the stale ref.
      const isClientSwitch = body.clientId !== undefined && body.clientId !== currentCat.clientId;
      if (
        body.available === true &&
        body.accountRef === undefined &&
        body.accountBindingMode === undefined &&
        currentCat.accountBindingMode === 'follow' &&
        effectiveClient === 'openai'
      ) {
        const selected = readLocalAccountSelection(readRuntimeAccountMembers(projectRoot), 'openai').accountRef;
        if (selected) {
          effectiveAccountRef = selected;
          targetAccountRef = selected;
        }
      }
      if (isClientSwitch && effectiveAccountRef) {
        const oldBuiltin = resolveBuiltinClientForProvider(currentCat.clientId);
        if (oldBuiltin && builtinAccountIdForClient(oldBuiltin) === effectiveAccountRef) {
          const newBuiltin = resolveBuiltinClientForProvider(effectiveClient);
          if (newBuiltin) {
            effectiveAccountRef = builtinAccountIdForClient(newBuiltin) ?? undefined;
            targetAccountRef = effectiveAccountRef;
          }
        }
      }
      const chosen =
        currentIdentityProtection || restoringBuiltinCloudIdentity
          ? { provider: body.agentProvider }
          : resolveMemberAgentProvider({
              clientId: effectiveClient,
              carrier: effectiveCarrier,
              requested: body.agentProvider === undefined ? body.acp?.agentProvider : body.agentProvider,
              current: currentCat,
              isRegistered: opts.isAgentProviderRegistered,
              strict: process.platform === 'win32',
            });
      if (chosen.blocked)
        return reply
          .code(409)
          .send({ code: 'agent_provider_unavailable', error: '此客户端接入方式需要已启用的匹配插件。' });
      const effectiveAgentProviderPatch = chosen.provider;
      const effectiveAgentProvider =
        effectiveAgentProviderPatch === undefined ? currentCat.agentProvider : effectiveAgentProviderPatch;
      const nativeAgyAcp =
        nativeTool &&
        effectiveClient === 'google' &&
        effectiveCarrier === 'acp' &&
        effectiveAgentProvider === agyAdapterRef &&
        !currentEffectiveAccountRef &&
        !effectiveAccountRef &&
        !currentCat.agyProfile &&
        !body.agyProfile;
      const providerConfigTouched =
        chosen.provider !== undefined ||
        body.configurationSource !== undefined ||
        body.clientId !== undefined ||
        body.defaultModel !== undefined ||
        targetAccountRef !== undefined ||
        body.accountBindingMode !== undefined ||
        body.provider !== undefined ||
        (nativeAgyAcp && (body.acp !== undefined || body.env !== undefined || body.agyProfile !== undefined));

      if (providerConfigTouched && !restoringBuiltinCloudIdentity) {
        try {
          // F161 AC-A5 / KD-1: generic ACP carries no provider — exclude it from binding validation.
          const effectiveProviderName =
            effectiveClient === 'acp' ? undefined : body.provider !== undefined ? body.provider : currentCat.provider;
          // Legacy compat: existing opencode+api_key members without provider name
          // can still be edited for non-binding changes (name, model, etc.).
          // NOT allowed when: switching accountRef, or switching clientId to opencode
          // from another client — both create a new binding that must have provider name.
          // Compare against current binding — editor always sends accountRef even when unchanged.
          const isBindingChange =
            targetAccountRef !== undefined && (targetAccountRef ?? undefined) !== currentEffectiveAccountRef;
          const isExistingOpencode = currentCat.clientId === 'opencode';
          const legacyCompat =
            body.provider === undefined &&
            !currentCat.provider &&
            !isBindingChange &&
            !isClientSwitch &&
            isExistingOpencode;
          const nativeToolCapability = await adapterNativeToolCapability(effectiveAgentProvider);
          await validateAccountBindingOrThrow(
            projectRoot,
            effectiveClient,
            effectiveAccountRef,
            effectiveDefaultModel,
            effectiveProviderName,
            {
              legacyCompat,
              nativeTool,
              agentProvider: effectiveAgentProvider,
              carrier: effectiveCarrier,
              nativeToolCapability,
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          reply.status(400);
          return { error: message };
        }
      }

      try {
        validateServiceTierMutationOrThrow(
          projectRoot,
          effectiveClient,
          effectiveAccountRef,
          effectiveDefaultModel,
          body.cli?.serviceTier,
          body.cli != null && Object.hasOwn(body.cli, 'serviceTier'),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reply.status(400);
        return { error: message };
      }

      // F161 invariant: clientId 'acp' must have an effective acp config.
      // Prevents persisting an unroutable ACP member (no command/startupArgs).
      if (effectiveClient === 'acp') {
        const effectiveAcpConfig = body.acp !== undefined ? body.acp : currentAcpConfig;
        if (!effectiveAcpConfig) {
          reply.status(400);
          return { error: 'clientId "acp" requires an acp transport config (command + startupArgs)' };
        }
      }

      const shouldClearAcpOnClientSwitch =
        restoringBuiltinCloudIdentity ||
        (isClientSwitch && effectiveClient !== 'acp' && body.acp === undefined && currentAcpConfig !== undefined);
      const effectiveAcpConfig = restoringBuiltinCloudIdentity
        ? null
        : body.acp !== undefined
          ? body.acp
          : shouldClearAcpOnClientSwitch
            ? null
            : currentAcpConfig;
      const usesAcpTransport = effectiveCarrier === 'acp';
      if (usesAcpTransport && !effectiveAcpConfig) {
        reply.status(400);
        return { error: 'carrier "acp" requires an acp config (command + startupArgs)' };
      }

      // The public Desktop binding exposes only DSH_HOME. Preparing a new HOME
      // must preserve other owner overrides which the editor cannot read back.
      const nativeDsh =
        usesAcpTransport &&
        (body.configurationSource ?? currentCat.configurationSource) === 'native_tool' &&
        effectiveAcpConfig &&
        isDshLauncher(effectiveAcpConfig.command, effectiveAcpConfig.startupArgs);
      const effectiveEnvironment =
        body.env === null
          ? undefined
          : body.env === undefined
            ? currentCat.env
            : nativeDsh
              ? { ...currentCat.env, ...body.env }
              : body.env;
      if (
        effectiveClient === 'google' &&
        usesAcpTransport &&
        effectiveAcpConfig &&
        (effectiveAgentProviderPatch !== undefined ||
          body.acp !== undefined ||
          body.env !== undefined ||
          body.agyProfile !== undefined) &&
        resolveSavedAgentProvider(effectiveAgentProvider, effectiveAcpConfig.agentProvider) === agyAdapterRef
      ) {
        const profile = body.agyProfile === undefined ? currentCat.agyProfile : body.agyProfile;
        // A ready native adapter owns this read-only launch. Never reinterpret a saved personal profile.
        const pluginOwned =
          nativeAgyAcp &&
          opts.isAgentProviderRegistered?.(agyAdapterRef) &&
          (!currentAcpConfig || isDefaultAgyAcpLaunch(currentAcpConfig)) &&
          isDefaultAgyAcpLaunch(effectiveAcpConfig) &&
          !Object.keys(currentCat.env ?? {}).length &&
          !Object.keys(effectiveEnvironment ?? {}).length &&
          (!currentCat.cli || currentCat.cli.command === defaultCliForClient(currentCat.clientId).command) &&
          !currentCat.cli?.defaultArgs?.length &&
          !currentCat.cliConfigArgs?.length &&
          !body.cliConfigArgs?.length &&
          !body.commandArgs?.length &&
          !body.cli?.command &&
          !body.cli?.defaultArgs?.length;
        if (
          !pluginOwned &&
          (!profile?.enabled ||
            profile.carrier !== 'acp' ||
            !isSavedAgyAcpTransport(effectiveAcpConfig, effectiveEnvironment) ||
            !(await resolveSavedAgyAcpCommand(effectiveAcpConfig.command)))
        )
          return reply.code(409).send({
            code: 'agy_acp_launch_unsupported',
            error:
              '此旧 AGY 成员的启动配置不能由官方插件接管。请核对个人 ACP profile 和已检测的本机 AGY 客户端，使用 agy acp 的标准输入输出模式，再选择插件。',
          });
      }

      const launchChanged =
        effectiveAcpConfig?.command !== currentAcpConfig?.command ||
        JSON.stringify(effectiveAcpConfig?.startupArgs) !== JSON.stringify(currentAcpConfig?.startupArgs) ||
        effectiveAcpConfig?.transport !== currentAcpConfig?.transport ||
        JSON.stringify(effectiveEnvironment) !== JSON.stringify(currentCat.env);
      if (
        usesAcpTransport &&
        effectiveAcpConfig &&
        launchChanged &&
        (body.configurationSource ?? currentCat.configurationSource) === 'native_tool' &&
        dshLauncherProfileState(
          effectiveAcpConfig.command,
          effectiveAcpConfig.startupArgs,
          projectRoot,
          effectiveEnvironment?.DSH_HOME,
        ) === 'acp_profile_invalid'
      )
        return reply.code(400).send({
          code: 'acp_profile_invalid',
          error: 'DSH 的现有 ACP profile 无效，请先在客户端修复配置。',
        });

      const managedIdsBefore = getManagedCatalogIds(projectRoot);
      try {
        const agyProfilePatch = resolveAgyNativeMemberPatch({
          projectRoot,
          requested: body.agyProfile,
          current: currentCat.agyProfile,
          clientId: effectiveClient,
          carrier: effectiveCarrier,
          acp: effectiveAcpConfig,
          model: effectiveDefaultModel,
          accountRef: effectiveAccountRef,
          previousAccountRef: currentEffectiveAccountRef,
          cliConfigArgs: body.cliConfigArgs ?? currentCat.cliConfigArgs,
        });
        const agyAcp = usesOfficialAgyAcp(
          effectiveClient,
          effectiveCarrier,
          patchOrCurrent(chosen.provider, currentCat.agentProvider),
          agyProfilePatch === undefined ? currentCat.agyProfile : agyProfilePatch,
        );
        const hasCommandArgsPatch = body.commandArgs !== undefined;
        const nextCommandArgs = body.commandArgs ?? [];
        const nextCli = resolveNextCli({
          body,
          currentCat,
          effectiveClient,
          effectiveDefaultModel,
          hasCommandArgsPatch,
          nextCommandArgs,
          agyAcp,
        });
        const nextGenericAcpMcpSupport =
          effectiveClient === 'acp'
            ? resolveGenericAcpMcpSupportForPatch(body.mcpSupport, body.acp, isClientSwitch)
            : body.mcpSupport;
        // #1208 P2: canonicalize legacy cli.contextWindow to top-level on every save.
        const canonicalContextWindow = canonicalizeContextWindow(currentCat, body.contextWindow);
        const leavesGenericAcpClient =
          body.acp === undefined && currentCat.clientId === 'acp' && effectiveClient !== 'acp';

        // #1208 Item 5 fix: force-strip legacy cli.contextWindow / cli.autoCompactTokenLimit
        // on every save. When nextCli is undefined (no cli patch), the old cli object persists
        // with its legacy fields. This breaks clear-to-Auto: user sends {contextWindow:null}
        // but the old cli.contextWindow survives and the compat-read picks it up.
        const effectiveCli = (() => {
          if (nextCli === null) return null;
          const cli = nextCli ?? currentCat.cli;
          if (!cli) return undefined; // no cli to strip
          const raw = cli as unknown as Record<string, unknown>;
          const hasLegacyWindowFields = raw.contextWindow != null || raw.autoCompactTokenLimit != null;
          const hasCliOnlyFields = usesAcpTransport && ((!agyAcp && raw.effort != null) || raw.carrier != null);
          if (nextCli === undefined && !hasLegacyWindowFields && !hasCliOnlyFields) {
            return undefined; // nothing to strip
          }
          if (usesAcpTransport && !nativeTool) return stripCliTransportExtensions(cli, agyAcp);
          const { contextWindow: _cw, autoCompactTokenLimit: _acl, ...base } = raw;
          return base as unknown as CliConfig;
        })();

        const patch = {
          ...(agyProfilePatch !== undefined ? { agyProfile: agyProfilePatch } : {}),
          ...(body.breedId !== undefined ? { breedId: body.breedId } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
          ...(body.variantLabel !== undefined ? { variantLabel: body.variantLabel } : {}),
          ...(body.nickname !== undefined ? { nickname: body.nickname } : {}),
          ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
          ...(body.banner !== undefined ? { banner: body.banner } : {}),
          ...(body.color !== undefined ? { color: body.color } : {}),
          ...(body.mentionPatterns !== undefined ? { mentionPatterns: body.mentionPatterns } : {}),
          ...(body.env !== undefined ? { env: body.env === null ? null : effectiveEnvironment } : {}),
          ...(body.configurationSource !== undefined ? { configurationSource: body.configurationSource } : {}),
          ...(chosen.provider !== undefined ? { agentProvider: chosen.provider } : {}),
          ...(targetAccountRef !== undefined ? { accountRef: targetAccountRef } : {}),
          ...(body.accountBindingMode !== undefined ? { accountBindingMode: body.accountBindingMode } : {}),
          ...(canonicalContextWindow !== undefined ? { contextWindow: canonicalContextWindow } : {}),
          ...(body.roleDescription !== undefined ? { roleDescription: body.roleDescription } : {}),
          ...(body.personality !== undefined ? { personality: body.personality } : {}),
          ...(body.teamStrengths !== undefined ? { teamStrengths: body.teamStrengths } : {}),
          ...(body.caution !== undefined ? { caution: body.caution } : {}),
          ...(body.restrictions !== undefined ? { restrictions: body.restrictions } : {}),
          ...(body.strengths !== undefined ? { strengths: body.strengths } : {}),
          ...(body.executionApproval !== undefined ? { executionApproval: body.executionApproval } : {}),
          ...(body.clientId !== undefined ? { clientId: body.clientId } : {}),
          // Always write the resolved value so any legacy transport/cli.carrier
          // selection converges to the canonical field on the next edit.
          carrier: effectiveCarrier,
          ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
          ...(nextGenericAcpMcpSupport !== undefined ? { mcpSupport: nextGenericAcpMcpSupport } : {}),
          ...(hasCommandArgsPatch
            ? {
                commandArgs: body.commandArgs,
              }
            : {}),
          ...(effectiveCli !== undefined ? { cli: effectiveCli } : {}),
          ...(body.available !== undefined ? { available: body.available } : {}),
          ...(usesAcpTransport
            ? currentCat.cliConfigArgs?.length || body.cliConfigArgs?.length
              ? { cliConfigArgs: [] }
              : {}
            : body.cliConfigArgs !== undefined
              ? { cliConfigArgs: body.cliConfigArgs }
              : {}),
          // F161 AC-A5 / KD-1: generic ACP never carries provider — clear any stale value and
          // ignore incoming provider; other clients keep the explicit set/clear semantics.
          ...(effectiveClient === 'acp'
            ? currentCat.provider != null
              ? { provider: null }
              : {}
            : body.provider !== undefined
              ? body.provider === null
                ? { provider: null }
                : { provider: body.provider }
              : {}),
          ...(body.voiceConfig !== undefined
            ? body.voiceConfig === null
              ? { voiceConfig: null }
              : { voiceConfig: body.voiceConfig }
            : {}),
          ...(leavesGenericAcpClient
            ? { acp: null }
            : body.acp !== undefined
              ? body.acp === null
                ? { acp: null }
                : { acp: body.acp }
              : {}),
          ...(restoringBuiltinCloudIdentity
            ? {
                breedId: BUILTIN_GPT_PRO_IDENTITY.breedId,
                clientId: BUILTIN_GPT_PRO_IDENTITY.clientId,
                defaultModel: BUILTIN_GPT_PRO_IDENTITY.defaultModel,
                provider: BUILTIN_GPT_PRO_IDENTITY.provider,
                mcpSupport: BUILTIN_GPT_PRO_IDENTITY.mcpSupport,
                accountRef: null,
                cli: null,
                commandArgs: [],
                cliConfigArgs: [],
                acp: null,
                agentProvider: null,
                mentionPatterns: Array.from(
                  new Set([
                    BUILTIN_GPT_PRO_CANONICAL_MENTION,
                    ...currentCat.mentionPatterns.filter(
                      (pattern) => pattern.trim().toLowerCase() !== BUILTIN_GPT_PRO_CANONICAL_MENTION,
                    ),
                  ]),
                ),
              }
            : {}),
        };
        const writeRole = opts.agentRoleWrite;
        if (writeRole) {
          const { expectedRevision } = body;
          if (expectedRevision === undefined) throw new MemberConfigurationRevisionRequired();
          await withRuntimeCatMutationLock(projectRoot, () =>
            writeRole(request, reply, operator, { kind: 'update', catId: request.params.id, expectedRevision, patch }),
          );
        } else {
          await updateMemberWithRevision(projectRoot, request.params.id, body.expectedRevision, patch);
        }
        const resolved = await reconcileCatRegistry(projectRoot, managedIdsBefore);
        await configEventBus.emitChangeAsync({
          source: 'cat-config',
          scope: 'domain',
          changedKeys: [request.params.id],
          changeSetId: createChangeSetId(),
          timestamp: Date.now(),
        });
        const cat = resolved[request.params.id];
        const metadata = buildCatResponseMetadataResolver(projectRoot);
        return {
          cat: await toCatResponse(
            cat,
            projectRoot,
            metadata(cat.id),
            resolveEffectiveAccountRef,
            opts.resolveContextCapacitySnapshot,
          ),
          updatedBy: operator,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof AgentProviderUnavailable)
          return reply.code(409).send({ code: 'agent_provider_unavailable', error: message });
        if (err instanceof MemberConfigurationConflict || err instanceof MemberConfigurationRevisionRequired) {
          reply.status(err.statusCode);
        } else if (/not found/i.test(message)) {
          reply.status(404);
        } else {
          reply.status(400);
        }
        return { error: message };
      }
    }),
  );

  app.delete<{ Params: { id: string } }>('/api/cats/:id', async (request, reply) => {
    const operator = resolveHeaderUserId(request);
    if (!operator) {
      reply.status(400);
      return { error: 'Identity required (X-Cat-Cafe-User header)' };
    }
    const denied = opts.agentRoleWrite && memberRoleAccessError(request, operator);
    if (denied) return reply.code(denied.status).send({ error: denied.error });

    const projectRoot = resolveProjectRoot();
    const currentCat = getResolvedCats(projectRoot)[request.params.id] ?? catRegistry.tryGet(request.params.id)?.config;
    if (!currentCat) {
      reply.status(404);
      return { error: `Cat "${request.params.id}" not found` };
    }
    if (isBuiltinGptProIdentity(request.params.id)) {
      reply.status(409);
      return {
        code: 'BUILTIN_CLOUD_IDENTITY_PROTECTED',
        error:
          '内置云端成员 @gpt-pro 是固定云端入口，不能删除。若暂时不使用，可以停用这个成员；需要本地 Codex，请新建另一位成员。',
      };
    }
    const parsed = deleteCatSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request', details: parsed.error.issues });
    const managedIdsBefore = getManagedCatalogIds(projectRoot);
    try {
      await withRuntimeCatMutationLock(projectRoot, async () => {
        assertMemberConfigurationRevision(projectRoot, request.params.id, parsed.data.expectedRevision);
        const overrideBackup = getRuntimeOverride(request.params.id);
        const overrideRevision = getRuntimeOverrideRevision(request.params.id);
        await deleteRuntimeOverride(request.params.id, overrideRevision);
        try {
          deleteRuntimeCat(projectRoot, request.params.id);
        } catch (err) {
          if (overrideBackup) await setRuntimeOverride(request.params.id, overrideBackup, 'none');
          throw err;
        }
      });
      // #712: Remove deleted cat from blockedCats across all projects.
      // Without this, the deleted cat's ID lingers as a ghost entry in MCP
      // access control, which is harmless at runtime but confusing in the UI.
      await cleanupBlockedMcpForAllProjects(projectRoot, request.params.id);
      await reconcileCatRegistry(projectRoot, managedIdsBefore);
      await configEventBus.emitChangeAsync({
        source: 'cat-config',
        scope: 'domain',
        changedKeys: [request.params.id],
        changeSetId: createChangeSetId(),
        timestamp: Date.now(),
      });
      return { deleted: true, id: request.params.id, updatedBy: operator };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof MemberConfigurationConflict || err instanceof MemberConfigurationRevisionRequired) {
        reply.status(err.statusCode);
      } else if (/not found/i.test(message)) {
        reply.status(404);
      } else {
        reply.status(400);
      }
      return { error: message };
    }
  });

  // GET /api/cats/:id/status - 获取猫猫状态
  app.get<{ Params: { id: string } }>('/api/cats/:id/status', async (request, reply) => {
    const { id } = request.params;
    const projectRoot = resolveProjectRoot();
    const cat = getResolvedCats(projectRoot)[id] ?? catRegistry.tryGet(id)?.config;

    if (!cat) {
      reply.status(404);
      return { error: 'Cat not found' };
    }

    // Cat status is currently tracked via WebSocket events (message bubbles / status panel).
    // This endpoint returns placeholder data; Redis-backed polling status is a future enhancement.
    // See: InvocationTracker for per-thread tracking, not per-cat.
    return {
      id: cat.id,
      displayName: cat.displayName,
      status: 'idle',
      lastActive: Date.now(),
    };
  });
};
