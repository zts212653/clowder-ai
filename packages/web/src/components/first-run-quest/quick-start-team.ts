import type { CatData } from '@/hooks/useCatData';
import type { ProfileItem } from '../hub-accounts.types';
import { autoSlug, type HubCatEditorFormState, initialState } from '../hub-cat-editor.model';
import { type RuntimeChoice, runtimeDefaults } from '../settings/members/member-runtime-draft';
import type { TemplateCard } from './TemplateStep';

export type QuickStartServiceTier = 'standard' | 'fast';

export interface QuickStartRuntime extends RuntimeChoice {
  requiresSetup?: boolean;
  requiresExplicitModel?: boolean;
  configurationMode?: 'native' | 'custom';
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
  creationForm?: HubCatEditorFormState;
  customModel?: boolean;
  initialModelIndex?: number;
  serviceTier?: QuickStartServiceTier;
  selected: boolean;
  selectable: boolean;
  existingId?: string;
}

export function buildQuickStartTeam(
  candidates: (RuntimeChoice & Partial<QuickStartRuntime>)[],
  templates: TemplateCard[],
  cats: CatData[],
  providers: ProfileItem[],
  journeyId: string,
) {
  const detectedRuntimes = candidates
    .filter((runtime) => runtime.onboardingEligible !== false)
    .map((runtime): QuickStartRuntime => {
      const accounts = providers
        .filter(
          (profile) =>
            profile.clientId === runtime.clientId &&
            !profile.syntheticNative &&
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
        selectable: nativeReady || (runtime.installed && !runtime.requiresSetup && accounts.length > 0),
      };
    });
  // Re-detection can return the same usable clients in a different order. Role slots take their
  // default client from this list, so order deterministically (local native-ready first, then id):
  // an existing cat slot must never see its chosen client washed into a fallback just because the
  // probe happened to answer in another order.
  const ready = detectedRuntimes
    .filter((runtime) => runtime.selectable)
    .sort(
      (a, b) =>
        Number(b.nativeReady) - Number(a.nativeReady) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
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
  function buildSlot(template: TemplateCard, index: number, derived = false): QuickStartRoleSlot {
    const baseId = autoSlug(template.id).slice(0, 20);
    let id = derived ? baseId.slice(0, 15) + '-2' : autoSlug(template.id);
    let catId = id.slice(0, 20) + '-' + journey;
    for (let suffix = 2; roleIds.has(catId) || (derived && cats.some((cat) => cat.id === catId)); suffix++) {
      id = baseId.slice(0, 15) + '-' + suffix;
      catId = id + '-' + journey;
    }
    roleIds.add(catId);
    const existing = cats.find((cat) => cat.id === catId);
    const runtime = ready[index % ready.length];
    const needsModel = runtime?.requiresExplicitModel || (!runtime?.nativeReady && runtime?.accounts[0]?.requiresModel);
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
          ...(runtime &&
            runtimeDefaults({
              ...runtime,
              memberCarrier:
                runtime.capabilities?.carriers?.[0] ??
                runtime.memberCarrier ??
                runtime.memberCarriers?.[0] ??
                (runtime.acp ? 'acp' : 'cli'),
            })),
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
      runtime,
      form,
      selected: !!runtime && !needsModel && !existing,
      selectable: !!runtime && !existing,
      existingId: existing?.id,
    };
  }
  const roleSlots = templates.map((template, index) => buildSlot(template, index));
  const base: TemplateCard = templates[0] ?? {
    id: 'member',
    name: 'Member',
    avatar: '',
    color: { primary: '', secondary: '' },
    roleDescription: '',
    personality: '',
  };
  while (ready.length && roleSlots.filter(({ selectable }) => selectable).length < 3) {
    roleSlots.push(buildSlot(base, roleSlots.length, true));
  }
  let defaultIndex = 0;
  for (const slot of roleSlots) {
    if (!slot.selectable && ready.length) continue;
    slot.supplemental = defaultIndex >= 3;
    slot.selected &&= !slot.supplemental;
    if (slot.runtime && !slot.supplemental) {
      const account = slot.runtime.nativeReady ? undefined : slot.runtime.accounts[0];
      if (ready.length === 1) slot.initialModelIndex = defaultIndex;
      else if (slot.runtime.requiresExplicitModel || account?.requiresModel) slot.initialModelIndex = 0;
    }
    defaultIndex++;
  }
  return { roleSlots, detectedRuntimes, occupiedAliases, singleClientReuseMode: ready.length === 1 };
}
