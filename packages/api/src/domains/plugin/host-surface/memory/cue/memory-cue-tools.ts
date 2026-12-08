import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  type CueToolDrillCoordinate,
  cueToolApplicationEvidenceSchema,
  type cueToolDispatchSchema,
  cueToolDrillCoordinateSchema,
  cueToolReadSourceSchema,
  cueToolVerifyHandleSchema,
  type MemoryCueToolSourcePort,
} from '@clowder-ai/plugin-memory-contract/cue';
import { z } from 'zod';
import { deriveProjectCollectionId } from '../../../../memory/bootstrap-collection-bridge.js';
import {
  EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX,
  explicitApprovedTasteDrillPayloadSchema,
} from '../../../../memory/cue/ExplicitApprovedTasteTriggerCatalog.js';
import type { MemoryCueDrillHandleService } from '../../../../memory/cue/MemoryCueDrillHandleService.js';
import type { MemoryCueEpisodeStore } from '../../../../memory/cue/MemoryCueEpisodeStore.js';
import type { MemoryCueSourceReader } from '../../../../memory/cue/MemoryCueSourceReader.js';
import { RECALL_OPPORTUNITY_CATALOG_V7 } from '../../../../memory/cue/RecallOpportunityCatalog.js';
import { catOwnedSeedDrillPayloadSchema } from '../../../../memory/cue/sources/CatOwnedSeedMemoryCueSource.js';
import { projectCueCoordinate } from '../../../../memory/cue/sources/ContextProjectCueSource.js';
import type { LibraryCatalog } from '../../../../memory/LibraryCatalog.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

export type MemoryCueToolScope = z.infer<typeof cueToolDispatchSchema> & {
  readonly receivedAt: number;
  readonly signal?: AbortSignal;
};

interface PreparationProjectGeneration {
  homeProjectPath: string;
  homeDocsRoot: string;
  catalog: Pick<LibraryCatalog, 'get'>;
  currentScope(caller: PluginCallContext): Promise<{ projectPath?: string } | null>;
  readMountedGeneration(collectionId: string): 'g0' | 'g1' | null;
}

const preparationProjectGenerationSchema = z.object({ collectionId: z.string().trim().min(1).max(160) }).strict();
const ACCESS_DENIED = 'memory_cue_tool_access_denied';
const preparation = RECALL_OPPORTUNITY_CATALOG_V7.entries.find((entry) => entry.kind === 'work_preparation');

async function activePreparedProject(
  options: PreparationProjectGeneration,
  caller: PluginCallContext,
  coordinate: NonNullable<ReturnType<typeof projectCueCoordinate>>,
): Promise<boolean> {
  const current = await options.currentScope(caller);
  if (!current?.projectPath) return false;
  const [project, home] = await Promise.all([
    realpath(current.projectPath).catch(() => null),
    realpath(options.homeProjectPath).catch(() => null),
  ]);
  if (!project || !home) return false;
  const homeBound = project === home;
  const id = homeBound ? 'project:cat-cafe' : deriveProjectCollectionId(current.projectPath);
  if (coordinate.collectionId !== id) return false;
  const manifest = options.catalog.get(id);
  if (manifest?.kind !== 'project' || (manifest.status ?? 'active') !== 'active') return false;
  const privateSource = manifest.sensitivity === 'private' || manifest.sensitivity === 'restricted';
  if (privateSource && manifest.ownerUserId !== caller.userId) return false;
  const [root, expectedRoot] = await Promise.all([
    realpath(manifest.root).catch(() => null),
    homeBound ? realpath(options.homeDocsRoot).catch(() => null) : project,
  ]);
  if (!root || root !== expectedRoot) return false;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        id,
        project,
        root,
        manifest.ownerUserId ?? null,
        manifest.sensitivity,
        manifest.status ?? 'active',
        manifest.updatedAt,
      ]),
    )
    .digest('hex');
  return digest === coordinate.binding;
}

export function createMemoryCueToolsPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  handles: Pick<MemoryCueDrillHandleService, 'issue' | 'verify' | 'verifyPreparationRead'>;
  sourceReader: MemoryCueSourceReader;
  episodeStore: Pick<MemoryCueEpisodeStore, 'hasConsumptionOutcome'>;
  preparationProject?: PreparationProjectGeneration;
  applicationEvidence?: {
    hasRichBlock?(context: { threadId: string; catId: string; invocationId: string; kind: 'html_widget' }): boolean;
    hasOwnedSeedIntent?(context: {
      ownerUserId: string;
      catId: string;
      invocationId: string;
      seedId: string;
    }): boolean | Promise<boolean>;
  };
}): MemoryCueToolSourcePort {
  const { handles, sourceReader, episodeStore, applicationEvidence, preparationProject } = options;
  // A coordinate supplied by the Worker is readable only after this same callback's handle was verified.
  const verifiedCoordinates = new WeakMap<
    PluginCallContext,
    {
      coordinate: CueToolDrillCoordinate;
      expired: boolean;
      payload?: unknown;
    }
  >();

  function call() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const request = caller?.memoryCueTools;
    if (!caller || caller.catId === 'user' || !request) throw new Error(ACCESS_DENIED);
    request.signal?.throwIfAborted();
    const scope = { ownerUserId: caller.userId, threadId: caller.threadId, invocationId: caller.invocationId };
    return { caller, request, scope };
  }

  async function assertCurrent(caller: PluginCallContext, request: MemoryCueToolScope) {
    await caller.assertCurrent();
    request.signal?.throwIfAborted();
    options.assertActivation();
  }

  function wasDrilled(coordinate: CueToolDrillCoordinate) {
    return episodeStore.hasConsumptionOutcome(coordinate.scope, coordinate.cueId, 'drilled', coordinate.consumerCatId);
  }

  function authorizedCoordinate(
    caller: PluginCallContext,
    request: MemoryCueToolScope,
    coordinate: CueToolDrillCoordinate,
  ) {
    const grant = verifiedCoordinates.get(caller);
    if (!grant || !isDeepStrictEqual(grant.coordinate, coordinate)) throw new Error(ACCESS_DENIED);
    if (grant.expired && (request.operation !== 'cue.outcome' || !wasDrilled(grant.coordinate)))
      throw new Error(ACCESS_DENIED);
    return grant;
  }

  async function readPreparationProjectGeneration(input: unknown) {
    const { collectionId } = preparationProjectGenerationSchema.parse(input);
    const { caller, request } = call();
    const grant = verifiedCoordinates.get(caller);
    const cue = grant?.coordinate;
    if (
      !preparationProject ||
      !cue ||
      !cue.opportunityId.startsWith('preparation-') ||
      cue.resolverFamily !== 'project_knowledge' ||
      cue.family !== 'evidence'
    )
      return null;
    const coordinate = projectCueCoordinate(cue.anchor);
    if (!coordinate || coordinate.collectionId !== collectionId) return null;
    authorizedCoordinate(caller, request, cue);
    await assertCurrent(caller, request);
    if (!(await activePreparedProject(preparationProject, caller, coordinate))) return null;
    await assertCurrent(caller, request);
    return preparationProject.readMountedGeneration(collectionId);
  }

  return {
    ...(preparationProject ? { readPreparationProjectGeneration } : {}),
    requestReceivedAt() {
      return call().request.receivedAt;
    },
    issuePreparedHandle(input) {
      const coordinate = cueToolDrillCoordinateSchema.parse(input);
      const { caller, request, scope } = call();
      if (
        request.operation !== 'cue.prepare' ||
        caller.ownerAuthProvenance !== 'strict' ||
        !(caller.originTriggerMessageId ?? caller.a2aTriggerMessageId) ||
        !preparation ||
        !coordinate.opportunityId.startsWith('preparation-') ||
        coordinate.consumerCatId !== caller.catId ||
        !isDeepStrictEqual(coordinate.scope, scope) ||
        !preparation.resolverFamilies.includes(coordinate.resolverFamily) ||
        coordinate.expiresAt !== request.receivedAt + preparation.expiresAfterMs
      )
        throw new Error(ACCESS_DENIED);
      return handles.issue(coordinate);
    },
    verifyCueHandle(input) {
      const { handle, kind } = cueToolVerifyHandleSchema.parse(input);
      const { caller, request, scope } = call();
      if (
        request.operation === 'cue.prepare' ||
        request.input.handle !== handle ||
        (kind === 'prepared' && request.operation !== 'cue.drill')
      )
        throw new Error(ACCESS_DENIED);
      const verification =
        kind === 'prepared'
          ? handles.verifyPreparationRead(handle, scope, request.receivedAt, caller.catId)
          : handles.verify(handle, scope, request.receivedAt, caller.catId);
      if ('coordinate' in verification) {
        verifiedCoordinates.set(caller, { coordinate: verification.coordinate, expired: !verification.ok });
      } else {
        verifiedCoordinates.delete(caller);
      }
      return verification;
    },
    async readCueSource(input) {
      const { coordinate, window } = cueToolReadSourceSchema.parse(input);
      const { caller, request } = call();
      const grant = authorizedCoordinate(caller, request, coordinate);
      const expectedWindow = request.operation === 'cue.drill' ? request.input.window : undefined;
      const expectedRevision = request.operation === 'cue.drill' ? request.input.expectedRevision : undefined;
      if (
        !isDeepStrictEqual(window, expectedWindow) ||
        (expectedRevision !== undefined && expectedRevision !== coordinate.revision) ||
        (window &&
          (coordinate.family !== 'evidence' || !/^(?:project-collection:|F\d{3,}$|ADR-\d{3}$)/.test(coordinate.anchor)))
      )
        throw new Error(ACCESS_DENIED);
      await assertCurrent(caller, request);
      grant.payload = undefined;
      const source = await sourceReader.read({
        opportunityId: coordinate.opportunityId,
        family: coordinate.family,
        anchor: coordinate.anchor,
        expectedRevision: coordinate.revision,
        scope: coordinate.scope,
        consumerCatId: caller.catId,
        ...(window ? { window } : {}),
      });
      await assertCurrent(caller, request);
      if (source.status === 'ok') grant.payload = source.payload;
      return source;
    },
    async hasCueApplicationEvidence(input) {
      const { coordinate, evidence } = cueToolApplicationEvidenceSchema.parse(input);
      const { caller, request } = call();
      if (request.operation !== 'cue.outcome' || request.input.outcome !== 'applied') throw new Error(ACCESS_DENIED);
      const { payload } = authorizedCoordinate(caller, request, coordinate);
      if (!wasDrilled(coordinate)) return false;
      await assertCurrent(caller, request);
      const { catId, threadId, invocationId, userId: ownerUserId } = caller;
      if (evidence.kind === 'html_widget') {
        return (
          coordinate.family === 'taste' &&
          coordinate.anchor.startsWith(EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX) &&
          (coordinate.opportunityId.startsWith('preparation-') ||
            explicitApprovedTasteDrillPayloadSchema.safeParse(payload).success) &&
          applicationEvidence?.hasRichBlock?.({ threadId, catId, invocationId, kind: evidence.kind }) === true
        );
      }
      const seed = catOwnedSeedDrillPayloadSchema.safeParse(payload);
      if (coordinate.family !== 'owned_seed' || !seed.success || seed.data.seedId !== evidence.seedId) return false;
      const result = await applicationEvidence?.hasOwnedSeedIntent?.({
        ownerUserId,
        catId,
        invocationId,
        seedId: evidence.seedId,
      });
      await assertCurrent(caller, request);
      return result === true;
    },
  };
}
