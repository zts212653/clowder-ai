import { createHash } from 'node:crypto';
import { builtinAccountFamilyForRef, type CatCafeConfig, type CatConfig } from '@cat-cafe/shared';
import {
  type RuntimeProviderProfile,
  resolveByAccountRef,
  validateRuntimeProviderBinding,
} from './account-resolver.js';
import { readAccountStoreSnapshot } from './account-store-snapshot.js';
import { resolveBoundAccountRefForCat, usesNativeToolConfiguration } from './cat-account-binding.js';
import { toAllCatConfigs } from './cat-config-loader.js';
import { resolveCatRuntimeAccount } from './cat-runtime-account.js';
import { isOfficialClaudeAccount } from './claude-account-compatibility.js';
import { claudeExecutionAccountSnapshot } from './claude-token-account.js';
import type { CodexBindingSelection } from './codex-account-binding.js';
import { isLocalAccountMember, readLocalAccountSelection } from './local-account-selection.js';

interface ClaudeMemberSource {
  accountRef?: string;
  reason: string | null;
}

function claudeMemberSource(root: string, catId: string, cat: CatConfig): ClaudeMemberSource {
  let ref = resolveBoundAccountRefForCat(root, catId, cat);
  try {
    // Legacy unbound members use runtime discovery (including installer accounts).
    // Native-tool delegation returns null instead of inventing a host-owned login.
    ref ??= resolveCatRuntimeAccount(root, catId, 'anthropic', cat)?.id;
    // Classify metadata, not credential validity: expired official logins must
    // still be able to move to a healthy subscription.
    const source = ref ? (readAccountStoreSnapshot(root).resolve(ref).account ?? resolveByAccountRef(root, ref)) : null;
    return {
      ...(ref ? { accountRef: ref } : {}),
      reason: !source
        ? 'claude_binding_source_unreadable'
        : isOfficialClaudeAccount(source, cat.defaultModel)
          ? null
          : 'claude_gateway_kept_separate',
    };
  } catch {
    return { ...(ref ? { accountRef: ref } : {}), reason: 'claude_binding_source_unreadable' };
  }
}

function blockedClaudeMembers(root: string, cats: Record<string, CatConfig>, profile: RuntimeProviderProfile) {
  const blocked = new Map<string, string>();
  const sources = new Map<string, ClaudeMemberSource>();
  for (const [id, cat] of Object.entries(cats)) {
    // All is an explicit account choice. Native CLI ownership must not turn
    // into an unreadable legacy source and veto that choice.
    const source =
      isOfficialClaudeAccount(profile, cat.defaultModel) && !usesNativeToolConfiguration(cat)
        ? claudeMemberSource(root, id, cat)
        : undefined;
    if (source) sources.set(id, source);
    const reason =
      validateRuntimeProviderBinding('anthropic', profile, cat.defaultModel) ??
      (source ? claudeSourceError(source, cat) : null);
    if (reason) blocked.set(id, reason);
  }
  return { blocked, sources };
}

function claudeSourceError(source: ClaudeMemberSource, cat: CatConfig): string | null {
  // A confirmed follow binding deliberately joins the selected pool. Legacy
  // consensus or native-tool delegation must not manufacture that consent.
  if (
    source.reason === 'claude_gateway_kept_separate' &&
    cat.accountBindingMode === 'follow' &&
    cat.accountRef === source.accountRef
  )
    return null;
  return source.reason;
}

/** Validate the actual candidate after implicit follow/availability updates, before persistence. */
export function assertClaudeMemberMutationReady(
  root: string,
  catalog: CatCafeConfig,
  catId: string,
  previous?: { cat: CatConfig; available: boolean },
  bindingConfirmed = false,
  inheritsSelectedAccount = false,
): void {
  const next = toAllCatConfigs(catalog)[catId];
  if (
    !next ||
    !isLocalAccountMember(next, 'anthropic') ||
    usesNativeToolConfiguration(next) ||
    (catalog.version === 2 && catalog.roster[catId]?.available === false)
  )
    return;
  const ref = next.accountRef ?? 'claude';
  if (
    previous?.available &&
    previous.cat.clientId === next.clientId &&
    (previous.cat.accountRef ?? 'claude') === ref &&
    previous.cat.defaultModel === next.defaultModel &&
    !bindingConfirmed
  )
    return;
  const profile = resolveCatRuntimeAccount(root, catId, 'anthropic', next);
  if (!profile) throw new Error('claude_account_required');
  const error = validateRuntimeProviderBinding('anthropic', profile, next.defaultModel);
  if (error) throw new Error(error);
  if (previous && inheritsSelectedAccount && isOfficialClaudeAccount(profile, next.defaultModel)) {
    const sourceError = claudeSourceError(claudeMemberSource(root, catId, previous.cat), previous.cat);
    if (sourceError) throw new Error(sourceError);
  }
}

/** Same explicit preview/commit contract as Codex; no login or credential writes. */
export async function planClaudeAccountBinding(root: string, catalog: CatCafeConfig, selection: CodexBindingSelection) {
  const cats = toAllCatConfigs(catalog);
  const previous = readLocalAccountSelection(catalog, 'anthropic');
  const local = (id: string) => !!cats[id] && isLocalAccountMember(cats[id], 'anthropic');
  if (selection.scope !== 'local' && (!selection.catId || !local(selection.catId)))
    throw new Error('claude_local_member_required');
  const profile = resolveByAccountRef(root, selection.accountRef);
  if (
    !profile ||
    (profile.authType === 'oauth' && !profile.claude && builtinAccountFamilyForRef(profile.id) !== 'anthropic')
  )
    throw new Error('claude_account_required');
  const admission = validateRuntimeProviderBinding('anthropic', profile);
  if (admission) throw new Error(admission);
  const active = (id: string) => catalog.version !== 2 || catalog.roster[id]?.available !== false;
  const family = (id: string) =>
    catalog.version === 2 ? (catalog.roster[id]?.family ?? cats[id].breedId) : cats[id].breedId;
  const { blocked, sources } =
    selection.scope === 'local'
      ? blockedClaudeMembers(
          root,
          Object.fromEntries(Object.entries(cats).filter(([id]) => local(id) && active(id))),
          profile,
        )
      : { blocked: new Map<string, string>(), sources: new Map<string, ClaudeMemberSource>() };
  const targets = Object.keys(cats)
    .filter(
      (id) =>
        local(id) &&
        !blocked.has(id) &&
        (selection.scope === 'local'
          ? active(id) &&
            (selection.includeOverrides || previous.members.find((m) => m.id === id)?.bindingMode === 'follow')
          : selection.scope === 'cat'
            ? id === selection.catId
            : family(id) === family(selection.catId ?? '')),
    )
    .sort();
  for (const id of targets) {
    const error = validateRuntimeProviderBinding('anthropic', profile, cats[id].defaultModel);
    if (error) throw new Error(error);
  }
  const snapshot = await claudeExecutionAccountSnapshot(profile);
  return {
    previewToken: createHash('sha256')
      .update(
        JSON.stringify({
          catalog,
          selection,
          targets,
          blocked: [...blocked],
          sources: [...sources],
          revision: snapshot.accountRevision,
        }),
      )
      .digest('hex'),
    accountRef: profile.id,
    nextRequestOnly: true,
    identityVerified: false,
    selectionState: previous.state,
    targets: targets.map((id) => ({
      catId: id,
      name: cats[id].nickname || cats[id].displayName,
      previousAccountRef: sources.get(id)?.accountRef ?? cats[id].accountRef ?? 'claude',
    })),
    exceptions:
      selection.scope === 'local'
        ? previous.members
            .filter((m) => m.available && !targets.includes(m.id))
            .map((m) => ({
              catId: m.id,
              name: m.name,
              previousAccountRef: sources.get(m.id)?.accountRef ?? m.accountRef,
              ...(blocked.has(m.id) ? { canSwitch: false, reason: blocked.get(m.id) } : {}),
            }))
        : [],
  };
}
