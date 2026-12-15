import type { TeamDefaultsPolicy } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import type { ProfileItem } from '../hub-accounts.types';
import { autoSlug, type HubCatEditorFormState, initialState } from '../hub-cat-editor.model';
import { type RuntimeChoice, runtimeDefaults } from '../settings/members/member-runtime-draft';
import type { TemplateCard } from './TemplateStep';

export type QuickStartServiceTier = 'standard' | 'fast';

export interface QuickStartRuntime extends RuntimeChoice {
  requiresSetup?: boolean;
  setupTarget?: 'inline' | 'accounts' | 'plugin';
  setupHint?: string;
  requiresExplicitModel?: boolean;
  configurationMode?: 'native' | 'custom';
  /** Adapter-declared carrier, preferred over the order of any carrier array. */
  defaultCarrier?: HubCatEditorFormState['carrier'];
  pluginId?: string;
  adapterKey?: string;
  supportedCarriers?: readonly HubCatEditorFormState['carrier'][];
  supportsNativeTool?: boolean | Partial<Record<HubCatEditorFormState['carrier'], boolean>>;
  capabilities?: {
    carriers?: HubCatEditorFormState['carrier'][];
    serviceTiers?: QuickStartServiceTier[];
    effortOptions?: { value: string; label: string }[];
  };
  nativeReady: boolean;
  selectable: boolean;
  accounts: { id: string; label: string; models: string[]; requiresModel: boolean }[];
}

export interface QuickStartRoleSlot {
  id: string;
  roleLabel: string;
  supplemental: boolean;
  creationRequestKey: string;
  runtime?: QuickStartRuntime;
  form: HubCatEditorFormState;
  customModel?: boolean;
  initialModelIndex?: number;
  /** Deployment model-priority policy for this default-team slot; absent keeps public rotation. */
  teamModelDefault?: { policy: TeamDefaultsPolicy; index: number };
  serviceTier?: QuickStartServiceTier;
  selected: boolean;
  selectable: boolean;
  existingId?: string;
}

/** Normalize an identity token so `Claude Code`, `claude-code` and `claude_code` compare equal. */
function identityToken(value?: string) {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Every neutral identity an adapter can be matched by. The role template only carries data
 * (`preferredProviders`); this function is the generic bridge from that data to the probe shape.
 */
function runtimeIdentities(runtime: QuickStartRuntime) {
  const identities = new Set<string>();
  const add = (value?: string) => {
    const token = identityToken(value);
    if (token) identities.add(token);
  };
  add(runtime.id);
  add(runtime.clientId);
  add(runtime.pluginId);
  add(runtime.adapterKey);
  add(runtime.label);
  add(runtime.acp?.agentProvider);
  if (runtime.id.startsWith('plugin:')) {
    const [pluginId, contributionId] = runtime.id.slice('plugin:'.length).split('/');
    add(pluginId);
    add(contributionId);
  }
  return identities;
}

function matchesPreferredProvider(runtime: QuickStartRuntime, provider: string) {
  const token = identityToken(provider);
  return token !== '' && runtimeIdentities(runtime).has(token);
}

export function detectedCarriers(
  runtime: Pick<QuickStartRuntime, 'capabilities' | 'supportedCarriers' | 'memberCarriers'>,
) {
  const { capabilities, supportedCarriers, memberCarriers } = runtime;
  const declared = capabilities?.carriers ?? supportedCarriers ?? memberCarriers;
  return declared?.filter(
    (mode) =>
      (!supportedCarriers || supportedCarriers.includes(mode)) && (!memberCarriers || memberCarriers.includes(mode)),
  );
}

export function quickStartCarriers(runtime: QuickStartRuntime) {
  const declared = detectedCarriers(runtime);
  const fallback = runtime.defaultCarrier ?? runtime.memberCarrier ?? (runtime.acp ? 'acp' : 'cli');
  const carriers = declared?.length ? declared : [fallback];
  const preferred =
    runtime.defaultCarrier && carriers.includes(runtime.defaultCarrier) ? runtime.defaultCarrier : carriers[0];
  const support = runtime.supportsNativeTool;
  const recommended =
    typeof support === 'object' && support[preferred] === false
      ? (carriers.find((carrier) => support[carrier] === true) ?? preferred)
      : preferred;
  return { carriers, recommended };
}

export function buildQuickStartTeam(
  candidates: (RuntimeChoice & Partial<QuickStartRuntime>)[],
  templates: TemplateCard[],
  cats: CatData[],
  providers: ProfileItem[],
  journeyId: string,
  policy?: TeamDefaultsPolicy | null,
) {
  const detectedRuntimes = candidates
    .filter((runtime) => runtime.onboardingEligible !== false)
    .map((runtime): QuickStartRuntime => {
      // A local login cannot satisfy a request to configure a separate account.
      const needsAccount = runtime.requiresSetup && runtime.setupTarget === 'accounts';
      const accounts = providers
        .filter(
          (profile) =>
            profile.clientId === runtime.clientId &&
            !profile.syntheticNative &&
            (!needsAccount || (!profile.builtin && !profile.nativeLogin)) &&
            (profile.authType !== 'api_key' || profile.hasApiKey),
        )
        .map((profile) => ({
          id: profile.id,
          label: profile.displayName || profile.name,
          models: profile.models ?? [],
          requiresModel: profile.authType === 'api_key',
        }));
      // The standard adapter contract only requires an installed carrier without an explicit
      // setup/login signal. Older positive markers (`configurationMode`, `discoveryStatus`) are
      // still honored, but their absence must not silently hide a ready adapter. An installed
      // carrier that explicitly needs setup stays distinguishable as "installed but not ready".
      const explicitlyUnavailable =
        runtime.readiness?.status === 'login_required' ||
        runtime.readiness?.status === 'not_installed' ||
        runtime.discoveryStatus === 'not_installed' ||
        runtime.discoveryStatus === 'adapter_missing';
      const nativeReady = runtime.installed === true && runtime.requiresSetup !== true && !explicitlyUnavailable;
      return {
        ...runtime,
        accounts,
        nativeReady,
        selectable:
          nativeReady ||
          (runtime.installed && (!runtime.requiresSetup || runtime.setupTarget === 'accounts') && accounts.length > 0),
      };
    });
  // Re-detection can return the same usable clients in a different order. Role slots take their
  // default client from this list, so order deterministically (local native-ready first, then id):
  // an existing cat slot must never see its chosen client washed into a fallback just because the
  // probe happened to answer in another order.
  const ready = detectedRuntimes
    .filter((runtime) => runtime.selectable)
    .sort((a, b) => Number(b.nativeReady) - Number(a.nativeReady) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const preferred = policy?.preferredClient
    ? ready.find((runtime) => matchesPreferredProvider(runtime, policy.preferredClient ?? ''))
    : undefined;
  // A single usable Agent harness plugin owns the default team even when custom ACP
  // entries are also present; its model catalog is the only one the team uses.
  const usableHarnessPlugins = ready.filter((runtime) => runtime.id.startsWith('plugin:'));
  const soleUsableHarness = usableHarnessPlugins.length === 1 ? usableHarnessPlugins[0] : undefined;
  const forcedRuntime = preferred ?? soleUsableHarness;
  const occupiedAliases = cats.flatMap((cat) =>
    cat.mentionPatterns.map((alias) => '@' + alias.replace(/^@/, '').trim().toLowerCase()),
  );
  const aliases = new Set(occupiedAliases);
  const names = new Set(
    cats.flatMap(({ name, nickname, displayName }) =>
      [name, nickname, displayName].map((value) => value?.toLowerCase()),
    ),
  );
  const roleIds = new Set<string>();
  const journey = autoSlug(journeyId).slice(0, 12);
  function buildSlot(template: TemplateCard, derived = false): QuickStartRoleSlot {
    const baseId = autoSlug(template.id).slice(0, 20);
    let id = derived ? baseId.slice(0, 15) + '-2' : autoSlug(template.id);
    let catId = id.slice(0, 20) + '-' + journey;
    for (let suffix = 2; roleIds.has(catId) || (derived && cats.some((cat) => cat.id === catId)); suffix++) {
      id = baseId.slice(0, 15) + '-' + suffix;
      catId = id + '-' + journey;
    }
    roleIds.add(catId);
    const existing = cats.find((cat) => cat.id === catId);
    const name = template.nickname || template.name;
    let nickname = name;
    for (let suffix = 2; aliases.has('@' + nickname.toLowerCase()) || names.has(nickname.toLowerCase()); suffix++)
      nickname = name + '-' + suffix;
    const alias = '@' + nickname;
    if (!existing) {
      aliases.add(alias.toLowerCase());
      names.add(nickname.toLowerCase());
    }
    const form = existing
      ? initialState(existing)
      : {
          ...initialState(),
          catId,
          name: template.name,
          displayName: nickname,
          nickname,
          avatar: template.avatar,
          colorPrimary: template.color.primary,
          colorSecondary: template.color.secondary,
          roleDescription: template.roleDescription,
          personality: template.personality,
          teamStrengths: template.teamStrengths ?? '',
          mentionPatterns: alias,
        };
    return {
      id,
      roleLabel: template.name,
      supplemental: false,
      creationRequestKey: id,
      form,
      selected: false,
      selectable: false,
      existingId: existing?.id,
    };
  }

  const plans = templates.map((template) => ({
    template,
    slot: buildSlot(template),
    defaultSelected: template.defaultSelected !== false,
    derived: false,
  }));
  const base: TemplateCard = templates[0] ?? {
    id: 'member',
    name: 'Member',
    avatar: '',
    color: { primary: '', secondary: '' },
    roleDescription: '',
    personality: '',
  };
  // Keep the original guarantee of at least three selectable base roles when the local machine
  // cannot offer three distinct clients. Extra roles are still capped by the no-reuse rule below.
  while (ready.length && plans.filter(({ slot }) => slot.selectable || !slot.existingId).length < 3) {
    const slot = buildSlot(base, true);
    slot.selectable = true;
    plans.push({ template: base, slot, defaultSelected: true, derived: true });
  }
  const defaultCount = plans.filter(({ defaultSelected }) => defaultSelected).length;
  const selectedTarget = forcedRuntime
    ? Math.min(defaultCount, 3)
    : ready.length >= 3
      ? Math.min(defaultCount, ready.length)
      : Math.min(defaultCount, 3);
  const mainLimit = Math.max(selectedTarget, Math.min(defaultCount, 3));
  // Default roles win available clients first; optional roles never consume a slot before them.
  const ordered = [
    ...plans.filter(({ defaultSelected }) => defaultSelected),
    ...plans.filter(({ defaultSelected }) => !defaultSelected),
  ];
  let selectionAttempts = 0;
  let roundRobin = 0;
  const used = new Set<string>();
  function pickRuntime(template: TemplateCard): QuickStartRuntime | undefined {
    for (const provider of template.preferredProviders ?? []) {
      const match = ready.find((runtime) => !used.has(runtime.id) && matchesPreferredProvider(runtime, provider));
      if (match) return match;
    }
    const unused = ready.find((runtime) => !used.has(runtime.id));
    if (unused) return unused;
    // Only a machine with fewer than three ready clients may round-robin a second role onto one.
    if (ready.length > 0 && ready.length < 3) return ready[roundRobin++ % ready.length];
    // Above the reuse threshold an extra role stays empty instead of borrowing a client.
    return undefined;
  }
  for (const plan of ordered) {
    const { slot, template, defaultSelected } = plan;
    if (slot.existingId) {
      slot.selectable = false;
      continue;
    }
    const willSelect = defaultSelected && selectionAttempts < selectedTarget;
    if (willSelect) selectionAttempts++;
    const runtime = willSelect && forcedRuntime ? forcedRuntime : pickRuntime(template);
    if (runtime) used.add(runtime.id);
    slot.runtime = runtime;
    slot.selectable = !!runtime;
    const needsModel =
      !!runtime?.requiresExplicitModel || (!runtime?.nativeReady && runtime?.accounts[0]?.requiresModel);
    slot.selected = !!willSelect && !!runtime && !needsModel;
    if (runtime) {
      slot.form = {
        ...slot.form,
        ...runtimeDefaults({ ...runtime, memberCarrier: quickStartCarriers(runtime).recommended }),
      };
    }
  }
  let mainIndex = 0;
  const policyTeamActive = !!policy && forcedRuntime !== undefined;
  for (const plan of plans) {
    const { slot, defaultSelected } = plan;
    slot.supplemental = !slot.existingId && (!defaultSelected || mainIndex >= mainLimit);
    if (!slot.supplemental && defaultSelected && !slot.existingId) mainIndex++;
    if (slot.supplemental) slot.selected = false;
    if (slot.runtime && !slot.supplemental && !slot.existingId) {
      const account = slot.runtime.nativeReady ? undefined : slot.runtime.accounts[0];
      if (ready.length === 1 || (forcedRuntime && !policy)) slot.initialModelIndex = mainIndex - 1;
      else if (slot.runtime.requiresExplicitModel || account?.requiresModel) slot.initialModelIndex = 0;
      if (policyTeamActive && policy && mainIndex <= 3) {
        slot.teamModelDefault = { policy, index: mainIndex - 1 };
        slot.initialModelIndex = mainIndex - 1;
      }
    }
  }
  return {
    roleSlots: plans.map(({ slot }) => slot),
    detectedRuntimes,
    occupiedAliases,
    singleClientReuseMode: ready.length === 1,
  };
}
