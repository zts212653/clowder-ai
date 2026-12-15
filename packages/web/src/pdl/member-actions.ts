import {
  type AssetCanonItem,
  allocateTeamModels,
  type CatCarrier,
  type CatVoiceOption,
  type CharacterAssetBinding,
  defaultAcpPoolMaxProcesses,
  type MemberVisualAssets,
  type PluginManagerDetail,
  type PluginManagerDetailResponse,
  parseTeamDefaultsPolicy,
} from '@cat-cafe/shared';
import type { CoCreatorConfig, ConfigData } from '@/components/config-viewer-types';
import { buildNativeCreationPayload } from '@/components/first-run-quest/native-creation-payload';
import type { NativePartner } from '@/components/first-run-quest/native-onboarding';
import {
  buildQuickStartTeam,
  detectedCarriers,
  type QuickStartRoleSlot,
  type QuickStartRuntime,
  type QuickStartServiceTier,
  quickStartCarriers,
} from '@/components/first-run-quest/quick-start-team';
import type { TemplateCard } from '@/components/first-run-quest/TemplateStep';
import type { AccountsResponse } from '@/components/hub-accounts.types';
import { serializeCommandArgs } from '@/components/hub-cat-editor.acp';
import { usesAgyAcp } from '@/components/hub-cat-editor.agy';
import { uploadAvatarAsset } from '@/components/hub-cat-editor.client';
import {
  agyAdapterRef,
  autoSlug,
  buildStrategyPayload,
  CLIENT_OPTIONS,
  type CodexRuntimeSettings,
  carrierOptionsForClient,
  filterAccounts,
  type HubCatEditorFormState,
  initialState,
  type StrategyFormState,
  toCodexRuntimeSettings,
  toStrategyForm,
} from '@/components/hub-cat-editor.model';
import type { CatStrategyEntry } from '@/components/hub-strategy-types';
import { readAgentAccessDetection } from '@/components/settings/members/agent-access-discovery';
import { dshSetupRequest, type PreparedDshConnection } from '@/components/settings/members/dsh-setup-client';
import {
  type MemberDraft,
  persistMemberDraft,
  readMemberDraft,
  templateForm,
} from '@/components/settings/members/member-editor-state';
import { runtimeDefaults } from '@/components/settings/members/member-runtime-draft';
import { memberRuntimeTools } from '@/components/settings/members/member-runtime-tools';
import { saveMemberExtras } from '@/components/settings/members/member-save-extras';
import { MEMBER_WRITE_TIMEOUT_MS, saveMemberRecord } from '@/components/settings/members/member-save-record';
import { prepareNativeMember } from '@/components/settings/members/prepare-native-member';
import { readMemberRuntimes } from '@/components/settings/members/read-member-runtimes';
import type { MemberCatalog } from '@/components/settings/members/useRuntimeCatalog';
import { agentClientConfigurationError } from '@/components/settings/plugin-manager/PluginAgentClientsField';
import { configurationRequest } from '@/components/settings/plugin-manager/plugin-manager-live-api';
import type { AgentClientDirectory, AgentClientProfile } from '@/hooks/useAgentClientLibraries';
import { type CatData, refreshCatsNow, saveCatOrder } from '@/hooks/useCatData';
import { primeCoCreatorConfigCache } from '@/hooks/useCoCreatorConfig';
import { isDshMember } from '@/lib/member-model-display';
import { API_URL, apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { beginMemberSave } from '@/utils/member-save-trace';
import { request, write } from './owner-api';

interface MemberCanonRead {
  avatar?: string;
  visualAssets: MemberVisualAssets;
  history: CharacterAssetBinding[];
  nextHistoryAfter?: number;
  candidates: { items: AssetCanonItem[]; nextAfter?: number };
}
export async function readMemberCanon(id: string, threadId: string) {
  const path = `/api/cats/${encodeURIComponent(id)}/canon-avatar`;
  const source = await request<MemberCanonRead>(path);
  let after = source.candidates.nextAfter,
    historyAfter = source.nextHistoryAfter;
  while (after !== undefined || historyAfter !== undefined) {
    const page = await request<MemberCanonRead>(
      `${path}?${new URLSearchParams({ after: String(after ?? 0), historyAfter: String(historyAfter ?? 0) })}`,
    );
    if (after !== undefined) source.candidates.items.push(...page.candidates.items);
    if (historyAfter !== undefined) source.history.push(...page.history);
    after = after === undefined ? undefined : page.candidates.nextAfter;
    historyAfter = historyAfter === undefined ? undefined : page.nextHistoryAfter;
  }
  const candidates = source.candidates.items;
  let cursor: number | undefined = 0;
  let snapshot: string | undefined;
  do {
    const page: { items: AssetCanonItem[]; nextAfter?: number; snapshot: string } = await write('/api/works/command', {
      threadId,
      command: {
        action: 'list-assets',
        memberAvatarCatId: id,
        includeSuperseded: true,
        after: cursor,
        limit: 50,
        ...(snapshot ? { snapshot } : {}),
      },
    });
    candidates.push(
      ...page.items.filter(
        (item) => !candidates.some((existing) => existing.record.indexedVersionRef === item.record.indexedVersionRef),
      ),
    );
    cursor = page.nextAfter;
    snapshot = page.snapshot;
  } while (cursor !== undefined);
  const previousRefs = [
    ...new Set(source.history.flatMap((binding) => (binding.indexedVersionRef ? [binding.indexedVersionRef] : []))),
  ].filter((ref) => !candidates.some((item) => item.record.indexedVersionRef === ref));
  candidates.push(
    ...(await Promise.all(
      previousRefs.map((indexedVersionRef) =>
        write<AssetCanonItem>('/api/works/command', {
          threadId,
          command: { action: 'read-asset', indexedVersionRef },
        }),
      ),
    )),
  );
  const versions = await Promise.all(
    candidates.map(async ({ record }) => {
      let supersededReason = '';
      if (record.supersededBy) {
        const history: { operationId: string; reason: string }[] = [];
        let after: number | undefined = 0;
        do {
          const page: { history: typeof history; nextAfter?: number } = await write('/api/works/command', {
            threadId,
            command: { action: 'read-asset-history', indexedVersionRef: record.indexedVersionRef, after, limit: 50 },
          });
          history.push(...page.history);
          after = page.nextAfter;
        } while (after !== undefined);
        supersededReason = history.find(
          (event) => `supersession:${event.operationId}` === record.supersededBy!.eventRef,
        )!.reason;
      } else if (record.indexedVersionRef !== source.visualAssets.indexedVersionRef) {
        const index = source.history.map((binding) => binding.indexedVersionRef).lastIndexOf(record.indexedVersionRef);
        if (index >= 0 && index + 1 < source.history.length) supersededReason = source.history[index + 1].reason;
      }
      return {
        id: record.indexedVersionRef,
        label: record.name,
        at: record.version.recordedAt,
        assetRevision: record.revision,
        supersededReason,
      };
    }),
  );
  return {
    avatar: source.avatar,
    bound: source.visualAssets.state !== 'unlinked',
    bindingRevision: source.visualAssets.bindingRevision,
    current: source.visualAssets.indexedVersionRef,
    versions,
  };
}
export async function saveMemberCanon(id: string, threadId: string, body: string, file?: File) {
  const input = JSON.parse(body);
  const path = `/api/cats/${encodeURIComponent(id)}/canon-avatar`;
  if (file) await write(`${path}/upload`, { ...input, uploadUrl: await uploadAvatarAsset(file) });
  else await write(path, { ...input, mode: 'set' });
  await refreshCatsNow();
  return readMemberCanon(id, threadId);
}

/** Voices a member can take whole (voice, language, speed, reference audio and text, tone, variation). */
export async function readVoiceChoices() {
  return (await request<{ voices: CatVoiceOption[] }>('/api/tts/voices')).voices;
}

export async function readMemberSettings(options?: { includeRuntimeDetection?: boolean }) {
  const includeRuntimeDetection = options?.includeRuntimeDetection ?? true;
  const [accounts, templates, snapshot, strategies, discovery, directory, libraries, l0, { cats }] = await Promise.all([
    request<AccountsResponse>('/api/accounts'),
    request<{ templates: TemplateCard[] }>('/api/cat-templates'),
    request<{ config: ConfigData }>('/api/config'),
    request<{ cats: CatStrategyEntry[] }>('/api/config/session-strategy'),
    includeRuntimeDetection ? readMemberRuntimes().catch(() => null) : null,
    request<{
      clients: { id: (typeof CLIENT_OPTIONS)[number]['value']; label: string }[];
      windowsPluginOnlyRouting?: boolean;
    }>('/api/agent-access/v1/clients').catch(() => null),
    request<AgentClientDirectory>('/api/agent-providers'),
    // The fixed-prompt (L0) estimate may be unavailable (503): the page then shows no estimate.
    request<{ referenceTokens: number; members: { catId: string; tokens: number }[] }>('/api/cats/l0-budget').catch(
      () => null,
    ),
    refreshCatsNow().catch(() => ({ cats: [] })),
  ]);
  // The library authorizes adapter references. A live probe can narrow each
  // declaration, including a single adapter that implements multiple modes.
  const windowsPluginOnlyRouting = Boolean(directory?.windowsPluginOnlyRouting ?? libraries.windowsPluginOnlyRouting);
  const discovered = discovery?.candidates ?? [];
  const excluded = new Set(discovery?.partialFailures?.map(({ id }) => id));
  const probedCarriers = new Map<string, readonly CatCarrier[]>();
  for (const candidate of discovered) {
    if (!candidate.installed) excluded.add(candidate.id);
    const live = detectedCarriers(candidate);
    const refs = candidate.carrierRefs;
    if (refs) {
      for (const ref of new Set(Object.values(refs))) {
        if (ref) probedCarriers.set(ref, candidate.installed && live ? live.filter((mode) => refs[mode] === ref) : []);
      }
    } else if (candidate.installed && live) probedCarriers.set(candidate.id, live);
  }
  const usableLibraries = libraries.libraries.map((library) => ({
    ...library,
    clients: library.clients.flatMap((client) => {
      if (!discovery || excluded.has(client.ref)) return [];
      const live = probedCarriers.get(client.ref);
      // Only v2 adapters participate in discovery. Manual profiles retain their own configuration.
      if (!live) {
        if (
          windowsPluginOnlyRouting &&
          client.protocolVersion === 2 &&
          !discovered.some((row) => row.id === client.ref)
        )
          return [];
        return [client];
      }
      const carriers = client.carriers?.filter((mode) => live.includes(mode)) ?? live;
      return carriers.length ? [{ ...client, carriers }] : [];
    }),
  }));
  const runtimes = memberRuntimeTools(discovered, usableLibraries).map((runtime) => ({
    ...runtime,
    ...(runtime.dshDesktop
      ? {
          discoveredId:
            runtime.acp?.agentProvider ?? discovered.find((item) => item.dshDesktop && !item.acp?.agentProvider)?.id,
        }
      : {}),
    acpMaxDefault: defaultAcpPoolMaxProcesses(runtime.clientId),
    form: runtimeDefaults(runtime),
  }));
  const labels = new Map(
    (directory?.clients.map(({ id, label }) => ({ value: id, label })) ?? CLIENT_OPTIONS).map(({ value, label }) => [
      value,
      label,
    ]),
  );
  const declared = runtimes.filter((runtime) => runtime.id.startsWith('plugin:'));
  const saved = cats.map((cat) => initialState(cat));
  const clients = new Set([
    ...(windowsPluginOnlyRouting ? [] : labels.keys()),
    ...declared.map((runtime) => runtime.clientId),
    ...saved.map((form) => form.clientId),
  ]);
  return {
    accounts: accounts.providers,
    l0,
    templates: templates.templates,
    blank: { ...initialState(), agyTrustedWorkspaces: accounts.projectPath },
    codex: toCodexRuntimeSettings(snapshot.config),
    strategies: strategies.cats.map((entry) => ({ id: entry.catId, form: toStrategyForm(entry) })),
    libraries: libraries.libraries,
    implicitBindings: libraries.implicitBindings ?? [],
    runtimes,
    windowsPluginOnlyRouting,
    dshMembers: cats.filter((cat) => isDshMember(cat, runtimes)).map((cat) => cat.id),
    clients: [...clients].map((id) => {
      const adapters = declared.filter((runtime) => runtime.clientId === id);
      const carriers = [...new Set(adapters.flatMap<CatCarrier>((runtime) => runtime.memberCarriers ?? ['acp']))];
      const historicalOnly =
        !adapters.length &&
        (windowsPluginOnlyRouting || discovered.some((item) => item.clientId === id && item.carrierRefs));
      return {
        id,
        acpMaxDefault: defaultAcpPoolMaxProcesses(id),
        label: labels.get(id) ?? adapters[0]?.label ?? id,
        historicalOnly,
        carriers: carrierOptionsForClient(id, carriers.length || historicalOnly ? carriers : undefined).map((mode) => [
          mode.value,
          mode.label,
        ]),
        accounts: filterAccounts(id, accounts.providers).map((account) => account.id),
        ...(id === 'acp' || id === 'google'
          ? {
              accountsByAgentProvider: {
                [agyAdapterRef]: filterAccounts(id, accounts.providers, agyAdapterRef).map((account) => account.id),
              },
            }
          : {}),
      };
    }),
  };
}

export async function saveMemberStrategy(catId: string, form: StrategyFormState) {
  const entry = await write<CatStrategyEntry>(
    `/api/config/session-strategy/${encodeURIComponent(catId)}`,
    { ...buildStrategyPayload(form), expectedRevision: form.overrideRevision },
    'PATCH',
  );
  return toStrategyForm(entry);
}

export async function runMemberProviderSetup(op: string, body: string) {
  if (op === 'inspect' || op === 'test') return dshSetupRequest(op, body);
  if (op !== 'prepare') throw new Error('dsh_setup_unavailable');
  const receipt = await dshSetupRequest<PreparedDshConnection>(op, body);
  return {
    ...receipt,
    launch: {
      acpCommand: receipt.command,
      acpStartupArgs: serializeCommandArgs(receipt.startupArgs),
      defaultModel: '',
      cliEffort: '',
    },
  };
}

/**
 * Model catalog POSTs are expensive probes. A plugin-backed plain read can join an identical
 * in-flight read; an explicit refresh, a no-ref runtime read, or a different
 * ref/account/member/model/custom-startup context still goes to the Host. No result outlives its
 * read or its observed owner session.
 */
const pendingRuntimeModelReads = new Map<string, Promise<unknown>>();
// A probe can hang on a slow adapter. The join table is bounded: evicting an entry only stops later
// callers from joining that read, it never cancels or rejects the caller that started it.
const PENDING_RUNTIME_MODEL_READS_LIMIT = 32;

function runtimeModelContext(target: Record<string, unknown>): string {
  const context = Object.entries(target).filter(([field]) => field !== 'refresh');
  return JSON.stringify(Object.fromEntries(context.sort(([left], [right]) => left.localeCompare(right))));
}

function readRuntimeModelCatalog<T = MemberCatalog>(body: string): Promise<T> {
  const target = JSON.parse(body) as Record<string, unknown> & { ref?: string; refresh?: boolean };
  const path = target.ref ? '/api/agent-providers/models' : '/api/cats/runtime-models';
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  };
  // A no-ref runtime read resolves the active project from request context that the body does not
  // carry, so it is never shared across callers; explicit refresh always reaches the Host too.
  if (!target.ref || target.refresh === true) return request<T>(path, init);
  // The plugin route authorizes and caches the probe per session operator, which the body cannot
  // carry either: a read started under another observed session is never joined.
  const key = `${apiSessionIdentity.getSnapshot().generation}:${runtimeModelContext(target)}`;
  const pending = pendingRuntimeModelReads.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const read = request<T>(path, init);
  if (pendingRuntimeModelReads.size >= PENDING_RUNTIME_MODEL_READS_LIMIT) {
    const oldest = pendingRuntimeModelReads.keys().next().value;
    if (oldest !== undefined) pendingRuntimeModelReads.delete(oldest);
  }
  pendingRuntimeModelReads.set(key, read);
  const settle = () => {
    if (pendingRuntimeModelReads.get(key) === read) pendingRuntimeModelReads.delete(key);
  };
  read.then(settle, settle);
  return read;
}

/**
 * One model catalog path for every surface. A plugin-backed client (including the DSH Desktop
 * adapter) reads the same `options` / `catalog` contract as the settings page; there is no
 * separate first-run inspection branch.
 */
export async function readMemberRuntimeModels(body: string): Promise<MemberCatalog> {
  return readRuntimeModelCatalog(body);
}

export async function detectNativeMembers(journeyId: string, refresh: boolean) {
  const detected = await readAgentAccessDetection(refresh);
  const partialFailures = (detected.partialFailures ?? []).map((failure) => failure.id);
  // A retryable startup state or a partial failure must never discard candidates
  // the Host already answered. Only a truly empty probe keeps the slot list empty.
  if (!detected.candidates.length)
    return {
      readiness: detected.readiness,
      partialFailures,
      roleSlots: [],
      detectedRuntimes: [],
      occupiedAliases: [],
      singleClientReuseMode: false,
    };
  const [templates, roster, accounts, teamDefaults] = await Promise.all([
    request<{ templates: TemplateCard[] }>('/api/cat-templates'),
    request<{ cats: CatData[] }>('/api/cats'),
    request<AccountsResponse>('/api/accounts'),
    request<{ policy?: unknown }>('/api/first-run/team-defaults').catch(() => undefined),
  ]);
  const rejected = new Set(accounts.unavailableAccounts?.map(({ accountRef }) => accountRef));
  const teamDefaultsPolicy = parseTeamDefaultsPolicy(teamDefaults?.policy);
  const plan = buildQuickStartTeam(
    detected.candidates,
    templates.templates,
    roster.cats,
    accounts.providers.filter(({ id }) => !rejected.has(id)),
    journeyId,
    teamDefaultsPolicy,
  );
  return {
    readiness: detected.readiness,
    partialFailures,
    ...plan,
    roleSlots: plan.roleSlots.map((slot) =>
      slot.existingId ? slot : { ...slot, form: { ...slot.form, agyTrustedWorkspaces: accounts.projectPath } },
    ),
  };
}

type QuickStartRoleModelsInput = {
  slot: QuickStartRoleSlot;
  runtime: QuickStartRuntime;
  model?: string;
  customModel?: boolean;
  carrier?: HubCatEditorFormState['carrier'];
  accountRef?: string;
};

type QuickStartModelCatalog = Omit<MemberCatalog, 'models'> & {
  models: Array<
    MemberCatalog['models'][number] & {
      serviceTiers?: QuickStartServiceTier[];
      defaultServiceTier?: QuickStartServiceTier;
      defaultServiceTierLabel?: string;
    }
  >;
  serviceTiers?: QuickStartServiceTier[];
  defaultServiceTier?: QuickStartServiceTier;
  defaultServiceTierLabel?: string;
};

export async function readQuickStartRoleModels(body: string) {
  const input: QuickStartRoleModelsInput = JSON.parse(body);
  const result = await resolveQuickStartRoleModels(input);
  if (!result.initialModel) return result.selection;
  return (
    await resolveQuickStartRoleModels({
      ...input,
      slot: { ...result.selection.slot, selected: input.slot.selected || input.slot.initialModelIndex !== undefined },
      model: result.initialModel,
    })
  ).selection;
}

async function resolveQuickStartRoleModels(input: QuickStartRoleModelsInput) {
  const { slot, runtime, model, customModel, carrier, accountRef } = input;
  const { initialModelIndex, ...savedSlot } = slot;
  const teamModel = slot.teamModelDefault;
  const sameRuntime = slot.runtime?.id === runtime.id;
  const { carriers, recommended } = quickStartCarriers(runtime);
  const currentCarrier = carrier ?? (sameRuntime ? slot.form.carrier : undefined);
  const nextCarrier = currentCarrier && carriers.includes(currentCarrier) ? currentCarrier : recommended;
  const support = runtime.supportsNativeTool;
  const nativeCarrierReady =
    runtime.nativeReady && (typeof support === 'object' ? support[nextCarrier] : support) !== false;
  const accountChoices = runtime.accounts;
  const requestedAccount = accountRef ?? (sameRuntime ? slot.form.accountRef : '');
  const managed =
    accountChoices.find(({ id }) => id === requestedAccount) ?? (runtime.nativeReady ? undefined : accountChoices[0]);
  const sameBinding = sameRuntime && slot.form.carrier === nextCarrier && slot.form.accountRef === (managed?.id ?? '');
  // Some clients persist the literal sentinel `default` as a model id; it must never reach a
  // display label or a selector value.
  const concreteModel = (value: string | undefined) => (value && value !== 'default' ? value : undefined);
  const inheritedModel = concreteModel(slot.form.defaultModel);
  const form = {
    ...slot.form,
    ...runtimeDefaults({ ...runtime, memberCarrier: nextCarrier }),
    configurationSource: managed ? ('managed_account' as const) : ('native_tool' as const),
    accountRef: managed?.id ?? '',
    defaultModel: model ?? (sameBinding ? (inheritedModel ?? '') : ''),
    cliEffort: sameBinding ? slot.form.cliEffort : '',
    agyTrustedWorkspaces: slot.form.agyTrustedWorkspaces,
  };
  const adapterRef = form.acpAgentProvider;
  const catalog = adapterRef
    ? await readRuntimeModelCatalog<QuickStartModelCatalog>(
        JSON.stringify({ ref: adapterRef, model: form.defaultModel || undefined, accountRef: managed?.id }),
      ).catch(() => undefined)
    : undefined;
  const fallbackModels = (managed?.models ?? runtime.models).map((value) => ({ value, label: value }));
  const modelOptions = catalog?.models.length ? catalog.models : fallbackModels;
  const requiresModel = !!(runtime.requiresExplicitModel || managed?.requiresModel);
  const modelValues = [...new Set(modelOptions.map(({ value }) => value).filter(Boolean))];
  let initialModel: string | undefined;
  const recommendation = initialModelIndex ?? teamModel?.index ?? (!sameRuntime && requiresModel ? 0 : undefined);
  if (recommendation !== undefined && model === undefined && !form.defaultModel && modelValues.length) {
    const reportedModel = managed ? catalog?.defaultModel : runtime.configuredModel || catalog?.defaultModel;
    if (teamModel) {
      initialModel = allocateTeamModels(teamModel.policy, modelValues, teamModel.index + 1)[teamModel.index];
    }
    if (initialModel === undefined && requiresModel) {
      initialModel =
        recommendation === 0 && reportedModel && modelValues.includes(reportedModel)
          ? reportedModel
          : modelValues[recommendation % modelValues.length];
    } else if (initialModel === undefined && recommendation > 0 && modelValues.length > 1) {
      const defaultModel = reportedModel || modelValues[0];
      const alternatives = modelValues.filter((value) => value !== defaultModel);
      if (modelValues.includes(defaultModel)) alternatives.push(defaultModel);
      initialModel = alternatives[(recommendation - 1) % alternatives.length];
    }
  }
  const modelId =
    concreteModel(form.defaultModel) || concreteModel(catalog?.defaultModel) || concreteModel(runtime.configuredModel);
  const selected = catalog?.models.find(({ value }) => value === modelId);
  const catalogModel = catalog?.selectedModel || catalog?.defaultModel;
  const catalogEfforts = !catalogModel || catalogModel === modelId ? catalog?.effortOptions : undefined;
  const effortOptions = selected?.efforts ?? catalogEfforts ?? runtime.capabilities?.effortOptions ?? null;
  if (form.cliEffort && !effortOptions?.some(({ value }) => value === form.cliEffort)) form.cliEffort = '';
  const activeTiers = managed
    ? undefined
    : (selected?.serviceTiers ?? catalog?.serviceTiers ?? runtime.capabilities?.serviceTiers);
  const supportsFast = !!activeTiers?.includes('fast');
  const serviceTier =
    sameBinding && !managed && (slot.serviceTier !== 'fast' || supportsFast) ? slot.serviceTier : undefined;
  const speedOptions = activeTiers
    ?.filter((tier) => tier !== 'fast' || supportsFast)
    .map((value) => ({ value, label: value }));
  const defaultServiceTier = catalog?.defaultServiceTier ?? selected?.defaultServiceTier ?? activeTiers?.[0];
  const defaultServiceTierLabel =
    catalog?.defaultServiceTierLabel ??
    selected?.defaultServiceTierLabel ??
    (defaultServiceTier === 'standard' || defaultServiceTier === 'fast' ? defaultServiceTier : undefined);
  const modelRequired = requiresModel && !form.defaultModel;
  const selection = {
    slot: {
      ...savedSlot,
      runtime,
      form,
      customModel: !!form.defaultModel && (customModel ?? (sameBinding && slot.customModel)),
      serviceTier,
      selectable: runtime.selectable && (nativeCarrierReady || !!managed) && !modelRequired,
    },
    capabilities: {
      modelOptions,
      modelRequired,
      effortOptions,
      speed: activeTiers?.length
        ? {
            options: [{ value: '', label: '' }, ...(speedOptions ?? [])],
            fastDisabledReason: runtime.capabilities?.serviceTiers?.includes('fast') && !supportsFast,
          }
        : undefined,
      carrierOptions:
        (runtime.installed !== false || managed) && carriers.length > 1
          ? carriers.map((value) => ({ value, label: value }))
          : undefined,
      accountOptions: [
        ...(runtime.nativeReady ? [{ value: '', label: '' }] : []),
        ...accountChoices.map(({ id, label }) => ({ value: id, label })),
      ],
      defaultModel:
        concreteModel(catalog?.defaultModel) ||
        (!managed ? concreteModel(runtime.configuredModel) : undefined) ||
        modelOptions.find(({ value }) => concreteModel(value))?.value,
      defaultModelLabel:
        concreteModel(catalog?.defaultModelLabel) ||
        (!managed ? concreteModel(runtime.configuredModel) : undefined) ||
        modelOptions.find(({ value }) => value === concreteModel(catalog?.defaultModel))?.label ||
        modelOptions.find(({ value }) => concreteModel(value))?.label,
      defaultModelStatus:
        catalog?.defaultModelStatus === 'unavailable'
          ? 'unavailable'
          : concreteModel(catalog?.defaultModel) ||
              (!managed && concreteModel(runtime.configuredModel)) ||
              modelOptions.some(({ value }) => concreteModel(value))
            ? 'reported'
            : (catalog?.defaultModelStatus ??
              (adapterRef && (!catalog || catalog.status === 'unavailable') ? 'unavailable' : undefined)),
      defaultEffortLabel: managed
        ? catalog?.defaultEffortLabel
        : runtime.configuredEffort || catalog?.defaultEffortLabel,
      defaultServiceTier,
      defaultServiceTierLabel,
    },
  };
  return { selection, initialModel };
}

/** A DSH Desktop partner is prepared (private Desktop configuration) before it is created; the prepared form is kept by
 * the caller so a retry sends the same body under the same idempotency key. */
export function prepareNativePartner(partner: NativePartner) {
  return prepareNativeMember(partner.form, undefined, partner.runtime);
}

const pendingTeamDirectories = new Map<string, Promise<AgentClientDirectory>>();

async function readMemberAdapter(ref?: string | null, journeyId?: string) {
  if (!ref) return undefined;
  let directory = journeyId ? pendingTeamDirectories.get(journeyId) : undefined;
  if (!directory) {
    directory = request<AgentClientDirectory>('/api/agent-providers');
    if (journeyId) {
      directory = directory.finally(() => pendingTeamDirectories.delete(journeyId));
      pendingTeamDirectories.set(journeyId, directory);
    }
  }
  const { libraries } = await directory;
  return libraries.flatMap((library) => library.clients).find((client) => client.ref === ref && client.available);
}

export async function createNativeMember(
  partner: Pick<QuickStartRoleSlot, 'creationRequestKey' | 'form' | 'serviceTier'>,
  journeyId: string,
) {
  const form = partner.form;
  const adapter = await readMemberAdapter(form.acpAgentProvider, journeyId);
  const payload = buildNativeCreationPayload(form, { adapter });
  if (partner.serviceTier) payload.cli = { ...(payload.cli as object | undefined), serviceTier: partner.serviceTier };
  const receipt = await request<{ cat: CatData }>(
    '/api/cats',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cat-Cafe-Onboarding-Journey': journeyId,
        'Idempotency-Key': `onboarding:${journeyId}:role:${partner.creationRequestKey}`,
      },
      body: JSON.stringify(payload),
    },
    { mutationTimeoutMs: MEMBER_WRITE_TIMEOUT_MS },
  );
  await refreshCatsNow();
  return receipt.cat;
}

export async function readMemberClientSettings(pluginId: string) {
  const result = await request<PluginManagerDetailResponse>(
    `/api/plugin-manager/plugins/${encodeURIComponent(pluginId)}`,
  );
  return result.plugin;
}

export async function saveMemberClientSettings(
  plugin: PluginManagerDetail,
  key: string,
  value: string,
  fixedClient?: AgentClientProfile,
) {
  const error = agentClientConfigurationError(value, fixedClient);
  if (error) throw new Error(error);
  const command = configurationRequest(plugin, [{ key, value }]);
  if (!command) throw new Error('该插件没有可用的配置贡献');
  await request(command.path, command.init);
  return readMemberClientSettings(plugin.pluginId);
}

export async function pickMemberTemplate(id: string, form: HubCatEditorFormState, cats: CatData[]) {
  if (id === 'blank') return { ...initialState(), avatar: form.avatar };
  const { templates } = await request<{ templates: TemplateCard[] }>('/api/cat-templates');
  const template = templates.find((row) => row.id === id);
  if (!template) throw new Error('memberNew.templatesError');
  return { ...templateForm(template, cats, form), avatar: form.avatar };
}

export async function saveMemberOrder(keys: string[], cats: CatData[]) {
  const selected = new Set(keys);
  const slots = cats.flatMap((cat, i) => (selected.has(cat.id) ? [i] : []));
  if (keys.length !== selected.size || slots.length !== keys.length) throw new Error('members.loadError');
  const order = cats.map((cat) => cat.id);
  slots.forEach((slot, i) => {
    order[slot] = keys[i];
  });
  await saveCatOrder(order);
}

export interface MemberSaveUpdate {
  key: string;
  state: 'idle' | 'saving' | 'checking';
  draft: MemberDraft;
  baselineForm: HubCatEditorFormState;
  error: string;
}

export async function saveMember(
  form: HubCatEditorFormState,
  baseline: CatData | null,
  expectedRevision: string | undefined,
  shared?: Pick<CodexRuntimeSettings, 'sandboxMode' | 'approvalPolicy'> & { baseline: CodexRuntimeSettings },
  changed?: (update: MemberSaveUpdate) => void,
) {
  const [accounts, adapter] = await Promise.all([
    request<AccountsResponse>('/api/accounts'),
    readMemberAdapter(form.acpAgentProvider),
  ]);
  const account = filterAccounts(
    form.clientId,
    accounts.providers,
    form.carrier === 'acp' ? form.acpAgentProvider : null,
  ).find((row) => row.id === form.accountRef);
  if (form.accountRef && !account) throw new Error('runtime.readError');
  const personalAgy = form.acpAgentProvider === agyAdapterRef && usesAgyAcp(form);
  if (personalAgy && !account && (!baseline || (baseline.accountRef && baseline.agyProfile?.carrier === 'acp')))
    throw new Error('此 AGY 隔离配置需要个人 OAuth，请重新选择账号后保存。');
  const context = { accountAuthType: account?.authType ?? null, adapter };
  const value = baseline
    ? form
    : { ...form, catId: form.catId || autoSlug(form.mentionPatterns.split(',')[0] || form.name) };
  // An isolated profile needs the selected account's model ID even when following its default.
  if (!baseline && personalAgy && account && !value.defaultModel) {
    const catalog = await readMemberRuntimeModels(
      JSON.stringify({ ref: agyAdapterRef, accountRef: account.id, refresh: false }),
    );
    value.defaultModel = catalog.defaultModel ?? '';
  }
  const prefix = `member-draft:v1:${API_URL}:${apiSessionIdentity.getSnapshot().ownerUserId}:${accounts.projectPath}:`;
  const sourceKey = baseline?.id ?? 'new';
  let key = prefix + sourceKey;
  const cached = readMemberDraft(key);
  const observed = cached ? cached.baseline : baseline;
  if (observed && observed.configurationRevision !== expectedRevision)
    throw Object.assign(new Error('runtime.readError'), { code: 'configuration_revision_conflict' });
  const snapshot: MemberDraft = {
    ...cached,
    version: 1,
    form: value,
    baseline: cached ? cached.baseline : baseline,
    templateId: null,
    section: 'runtime',
    ...(shared
      ? {
          codexBaseline: shared.baseline,
          codexSettings: { ...shared.baseline, sandboxMode: shared.sandboxMode, approvalPolicy: shared.approvalPolicy },
        }
      : {}),
  };
  let retained = snapshot;
  let phase: MemberSaveUpdate['state'] = snapshot.pendingWrite ? 'checking' : 'saving';
  const publish = (error = '') =>
    changed?.({ key: sourceKey, state: phase, draft: retained, baselineForm: initialState(retained.baseline), error });
  const commit = (draft: MemberDraft) => {
    const nextKey = prefix + (draft.baseline?.id ?? sourceKey);
    if (nextKey !== key) {
      persistMemberDraft(key, null);
      key = nextKey;
    }
    retained = draft;
    persistMemberDraft(key, draft);
    phase = 'saving';
    publish();
  };
  const trace = beginMemberSave(API_URL, apiFetch);
  publish();
  try {
    const cat = await saveMemberRecord({ snapshot, form: value, context, trace, commit, conflict: trace.fail });
    await saveMemberExtras(snapshot, cat, trace, commit);
    persistMemberDraft(key, null);
    await refreshCatsNow();
    phase = 'idle';
    publish();
    return cat;
  } catch (error) {
    const failure = error as Error & { code?: string };
    const code =
      failure.code ??
      (retained.pendingWrite
        ? phase === 'checking'
          ? 'member_write_unavailable'
          : 'member_write_unconfirmed'
        : failure.message);
    if (retained.baseline && retained.baseline.configurationRevision !== baseline?.configurationRevision)
      await refreshCatsNow();
    phase = 'idle';
    publish(code);
    throw error;
  } finally {
    trace.finish();
  }
}

export async function removeMember(id: string, expectedRevision: string) {
  await write(`/api/cats/${encodeURIComponent(id)}`, { expectedRevision }, 'DELETE');
  await refreshCatsNow();
}

export async function setMemberAvailable(cat: CatData, available: boolean) {
  await write(
    `/api/cats/${encodeURIComponent(cat.id)}`,
    { available, expectedRevision: cat.configurationRevision },
    'PATCH',
  );
  await refreshCatsNow();
}

export async function saveOwner(
  value: Pick<CoCreatorConfig, 'name' | 'aliases' | 'mentionPatterns' | 'avatar' | 'color'> & {
    nickname?: string | null;
  },
) {
  const receipt = await write<{ config: ConfigData & { coCreator: CoCreatorConfig } }>(
    '/api/config/co-creator',
    value,
    'PATCH',
  );
  primeCoCreatorConfigCache(receipt.config.coCreator);
  return receipt.config.coCreator;
}
