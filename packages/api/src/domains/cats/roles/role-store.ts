import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { type CatCafeConfig, catRegistry } from '@cat-cafe/shared';
import { type AgentAccessRoleStore, agentAccessRoleProfileSchema } from '@clowder-ai/agent-contract';
import { inheritFullyBlockedMcpCapabilitiesForNewCatsSync } from '../../../config/capabilities/capability-orchestrator.js';
import {
  readRoleCatalogSnapshotAsync,
  readRoleCatalogTemplate,
  readStoredCatCatalog,
  resolveCatCatalogPath,
} from '../../../config/cat-catalog-store.js';
import {
  loadCatConfig,
  loadRuntimeCatConfigAsync,
  mergeRuntimeCatalogSnapshot,
  parseRawCatConfig,
  toAllCatConfigs,
} from '../../../config/cat-config-loader.js';
import { assertCodexMemberMutationReady } from '../../../config/codex-account-binding.js';
import { resolveProjectTemplatePath } from '../../../config/project-template-path.js';
import {
  findTemplateVariantTombstoneInput,
  refreshRuntimeCatCatalogCaches,
  withRuntimeCatMutationLock,
} from '../../../config/runtime-cat-catalog.js';
import { writeFileAtomic } from '../../../config/write-file-atomic.js';
import { resolveRuntimeMemberSessionRef } from '../../plugin/declared/agent-adapter-official-clients.js';
import {
  type SessionImplementationRef,
  sessionImplementationKey,
} from '../services/agents/session-contract/implementation-registry.js';
import { projectRoleCatalog } from './role-catalog-projection.js';

export const AGENT_PROVIDER_UNAVAILABLE = 'agent_provider_unavailable';
export const DSH_DESKTOP_ADAPTER_REQUIRED = 'dsh_setup_adapter_required';
export type DeclaredAgentProviderAvailability = (reference: SessionImplementationRef) => boolean;

function catalogProvider(catalog: CatCafeConfig, catId: string) {
  const cat = toAllCatConfigs(catalog)[catId];
  if (!cat) return;
  if (cat.agentProvider !== undefined || cat.carrier !== 'acp') return resolveRuntimeMemberSessionRef(cat);
  const variant = catalog.breeds
    .flatMap((breed) => breed.variants.filter((item) => (item.catId ?? breed.catId) === catId))
    .find((item) => 'acp' in item);
  return resolveRuntimeMemberSessionRef(
    cat,
    undefined,
    (variant as { acp?: { agentProvider?: string } } | undefined)?.acp?.agentProvider,
  );
}

interface MemberRoleStoreOptions {
  readonly projectRoot: string;
  readonly operation: 'read' | 'write';
  readonly signal: AbortSignal;
  readonly isDeclaredAgentProviderAvailable?: DeclaredAgentProviderAvailability;
  readonly requireCreationAdapter?: true;
}

/** Request-bound Host access to the active project catalog. */
export function createMemberRoleStore({
  projectRoot,
  operation,
  signal,
  isDeclaredAgentProviderAvailable,
  requireCreationAdapter,
}: MemberRoleStoreOptions): AgentAccessRoleStore {
  const path = resolveCatCatalogPath(projectRoot);
  const template = resolveProjectTemplatePath(projectRoot);
  const digest = (stored: Buffer | null) => {
    const hash = createHash('sha256');
    return (stored === null ? hash.update('missing') : hash.update('present\0').update(stored)).digest('hex');
  };

  function authorize(required: 'read' | 'write') {
    signal.throwIfAborted();
    if (required === 'write' && operation !== 'write') throw new Error('Member catalog request has read access only');
  }

  return {
    async readCatalog() {
      authorize('read');
      const snapshot = await readRoleCatalogSnapshotAsync(
        projectRoot,
        template,
        operation === 'write' ? 'write' : 'read',
      );
      authorize('read');
      const { source, stored } = snapshot;
      const revision = digest(stored);
      if (operation === 'write' || stored === null) return { source, revision };
      const resolved = await loadRuntimeCatConfigAsync(template, snapshot);
      authorize('read');
      const profiles = Object.fromEntries(
        Object.entries(toAllCatConfigs(resolved)).map(([id, cat]) => [id, agentAccessRoleProfileSchema.parse(cat)]),
      );
      return { source, revision, profiles };
    },
    async commitCatalog(revision, source, change) {
      return withRuntimeCatMutationLock(projectRoot, async () => {
        authorize('write');
        // The planner resolves persisted create receipts before reaching this write.
        if (change.kind === 'create' && requireCreationAdapter) throw new Error(DSH_DESKTOP_ADAPTER_REQUIRED);
        const stored = readStoredCatCatalog(projectRoot);
        if (digest(stored) !== revision) return 'conflict';
        const roleTemplate = readRoleCatalogTemplate(template);
        const current = projectRoleCatalog(stored?.toString('utf8') ?? null, roleTemplate, true);
        const currentSource = current.source;
        const nextSource = projectRoleCatalog(source, roleTemplate, false).source;
        const next = parseRawCatConfig(nextSource);
        if (change.catId && (change.kind === 'create' || change.kind === 'update')) {
          const previous = change.kind === 'update' ? parseRawCatConfig(currentSource) : undefined;
          if (isDeclaredAgentProviderAvailable) {
            const selected = catalogProvider(
              parseRawCatConfig(mergeRuntimeCatalogSnapshot(template, nextSource).raw),
              change.catId,
            );
            if (selected && !isDeclaredAgentProviderAvailable(selected)) {
              const current =
                previous &&
                catalogProvider(
                  parseRawCatConfig(mergeRuntimeCatalogSnapshot(template, currentSource).raw),
                  change.catId,
                );
              if (!current || sessionImplementationKey(selected) !== sessionImplementationKey(current)) {
                throw new Error(AGENT_PROVIDER_UNAVAILABLE);
              }
            }
          }
          assertCodexMemberMutationReady(
            projectRoot,
            next,
            change.catId,
            previous
              ? {
                  cat: toAllCatConfigs(previous)[change.catId],
                  available: previous.version !== 2 || previous.roster[change.catId]?.available !== false,
                }
              : undefined,
            change.requireAccountCheck,
          );
        }
        const newCatIds = Object.keys(toAllCatConfigs(next)).filter((id) => !current.existingCatIds.has(id));
        inheritFullyBlockedMcpCapabilitiesForNewCatsSync(projectRoot, newCatIds, current.existingCatIds);
        mkdirSync(dirname(path), { recursive: true });
        writeFileAtomic(path, nextSource, { verify: (candidate) => loadCatConfig(candidate) });
        refreshRuntimeCatCatalogCaches();
        return 'committed';
      });
    },
    async readRegisteredAliases() {
      authorize('write');
      return Object.values(catRegistry.getAllConfigs()).map(({ id, mentionPatterns }) => ({ id, mentionPatterns }));
    },
    async readTemplateTombstone(catId) {
      authorize('write');
      return findTemplateVariantTombstoneInput(projectRoot, catId);
    },
  };
}
