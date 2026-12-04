import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type CatCafeConfig, catRegistry } from '@cat-cafe/shared';
import { projectRoleCatalog } from '@clowder-ai/agent-access/roles/role-catalog-projection';
import { type AgentAccessRoleStore, agentAccessRoleProfileSchema } from '@clowder-ai/agent-contract';
import { inheritFullyBlockedMcpCapabilitiesForNewCatsSync } from '../../../config/capabilities/capability-orchestrator.js';
import { readCatCatalogRaw, resolveCatCatalogPath } from '../../../config/cat-catalog-store.js';
import {
  loadCatConfig,
  loadResolvedCatConfig,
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
import {
  type SessionImplementationRef,
  sessionImplementationKey,
} from '../../cats/services/agents/session-contract/implementation-registry.js';
import { resolveMemberSessionRef } from '../../cats/services/agents/session-contract/plugin-agent-provider.js';
import { currentPluginOwnerRequestContext } from '../carrier/plugin-call-context.js';

export const AGENT_PROVIDER_UNAVAILABLE = 'agent_provider_unavailable';
export type DeclaredAgentProviderAvailability = (reference: SessionImplementationRef) => boolean;

function catalogProvider(catalog: CatCafeConfig, catId: string) {
  const cat = toAllCatConfigs(catalog)[catId];
  if (!cat) return;
  if (cat.agentProvider !== undefined || cat.carrier !== 'acp')
    return resolveMemberSessionRef(cat.agentProvider, undefined);
  const variant = catalog.breeds
    .flatMap((breed) => breed.variants.filter((item) => (item.catId ?? breed.catId) === catId))
    .find((item) => 'acp' in item);
  return resolveMemberSessionRef(
    undefined,
    undefined,
    (variant as { acp?: { agentProvider?: string } } | undefined)?.acp?.agentProvider,
  );
}

export function createAgentAccessRoleStore(
  projectRoot: string,
  instanceId: string,
  assertActivation: () => void,
  isDeclaredAgentProviderAvailable?: DeclaredAgentProviderAvailability,
): AgentAccessRoleStore {
  const path = resolveCatCatalogPath(projectRoot);
  const template = resolveProjectTemplatePath(projectRoot);
  function readOptional(file: string) {
    try {
      return readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return null;
    }
  }
  function readSource() {
    const raw = readCatCatalogRaw(projectRoot, { persistMigrations: false });
    if (raw !== null) return raw;
    const templateBytes = readOptional(template);
    return projectRoleCatalog(null, templateBytes ? parseRawCatConfig(templateBytes.toString('utf8')) : null, false)
      .source;
  }
  const digest = (stored: Buffer | null) => {
    const hash = createHash('sha256');
    return (stored === null ? hash.update('missing') : hash.update('present\0').update(stored)).digest('hex');
  };

  async function authorize(operation: 'read' | 'write') {
    assertActivation();
    const owner = currentPluginOwnerRequestContext(instanceId);
    if (!owner || (operation === 'write' && owner.operation !== 'write'))
      throw new Error('Agent role catalog requires an authenticated request');
    await owner.assertCurrent();
    assertActivation();
    return owner;
  }

  return {
    async readCatalog() {
      const owner = await authorize('read');
      const stored = readOptional(path);
      const source = readSource();
      const revision = digest(stored);
      if (owner.operation === 'write' || stored === null) return { source, revision };
      const resolved = loadResolvedCatConfig(template, { persistMigrations: false });
      const profiles = Object.fromEntries(
        Object.entries(toAllCatConfigs(resolved)).map(([id, cat]) => [id, agentAccessRoleProfileSchema.parse(cat)]),
      );
      return { source, revision, profiles };
    },
    async commitCatalog(revision, source, change) {
      return withRuntimeCatMutationLock(projectRoot, async () => {
        await authorize('write');
        const stored = readOptional(path);
        if (digest(stored) !== revision) return 'conflict';
        const current = parseRawCatConfig(readSource());
        const next = parseRawCatConfig(source);
        if (change.catId && (change.kind === 'create' || change.kind === 'update')) {
          const previous = change.kind === 'update' ? current : undefined;
          if (isDeclaredAgentProviderAvailable) {
            const selected = catalogProvider(next, change.catId);
            if (selected && !isDeclaredAgentProviderAvailable(selected)) {
              const previousProvider = previous && catalogProvider(previous, change.catId);
              if (
                !previousProvider ||
                sessionImplementationKey(selected) !== sessionImplementationKey(previousProvider)
              ) {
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
        const existingCatIds = new Set(Object.keys(toAllCatConfigs(current)));
        const newCatIds = Object.keys(toAllCatConfigs(next)).filter((id) => !existingCatIds.has(id));
        inheritFullyBlockedMcpCapabilitiesForNewCatsSync(projectRoot, newCatIds, existingCatIds);
        mkdirSync(dirname(path), { recursive: true });
        writeFileAtomic(path, source, { verify: (candidate) => loadCatConfig(candidate) });
        refreshRuntimeCatCatalogCaches();
        return 'committed';
      });
    },
    async readRegisteredAliases() {
      await authorize('write');
      return Object.values(catRegistry.getAllConfigs()).map(({ id, mentionPatterns }) => ({ id, mentionPatterns }));
    },
    async readTemplateTombstone(catId) {
      await authorize('write');
      return findTemplateVariantTombstoneInput(projectRoot, catId);
    },
  };
}
