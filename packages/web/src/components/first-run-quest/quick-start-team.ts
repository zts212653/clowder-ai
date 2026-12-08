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
      const nativeReady =
        runtime.installed &&
        runtime.requiresSetup !== true &&
        runtime.readiness?.status !== 'login_required' &&
        (runtime.requiresSetup === false ||
          !!runtime.configurationMode ||
          runtime.readiness?.status === 'configured' ||
          runtime.discoveryStatus === 'configured');
      return {
        ...runtime,
        accounts,
        nativeReady,
        selectable: nativeReady || (runtime.installed && !runtime.requiresSetup && accounts.length > 0),
      };
    });
  const ready = detectedRuntimes.filter((runtime) => runtime.selectable);
  const occupiedAliases = cats.flatMap((cat) =>
    cat.mentionPatterns.map((alias) => '@' + alias.replace(/^@/, '').trim().toLowerCase()),
  );
  const aliases = new Set(occupiedAliases);
  const roleSlots = templates.map((template, index): QuickStartRoleSlot => {
    const supplemental = index >= 3;
    const id = autoSlug(template.id);
    const catId = autoSlug(template.id).slice(0, 20) + '-' + autoSlug(journeyId).slice(0, 12);
    const existing = cats.find((cat) => cat.id === catId);
    const runtime = ready[index % ready.length];
    const needsModel = runtime?.requiresExplicitModel || (!runtime?.nativeReady && runtime?.accounts[0]?.requiresModel);
    const handle = '@' + (template.nickname || template.name);
    let alias = handle;
    for (let suffix = 2; aliases.has(alias.toLowerCase()); suffix++) alias = handle + '-' + suffix;
    aliases.add(alias.toLowerCase());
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
          displayName: template.nickname || template.name,
          nickname: template.nickname ?? '',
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
      supplemental,
      creationRequestKey: id,
      runtime,
      form,
      selected: !!runtime && !needsModel && !supplemental && !existing,
      selectable: !!runtime && !existing,
      existingId: existing?.id,
    };
  });
  return { roleSlots, detectedRuntimes, occupiedAliases, singleClientReuseMode: ready.length === 1 };
}
