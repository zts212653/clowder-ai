import { randomUUID } from 'node:crypto';
import type { CallbackPrincipal, ProfileUpdateTargetLayer } from '@cat-cafe/shared';
import {
  CURRENT_CAPSULE_PROFILE_URI,
  CURRENT_CORPUS_PROFILE_URI,
  CURRENT_RELATIONSHIP_PROFILE_URI,
  renderUserCapsuleSection,
} from '@cat-cafe/shared/profile-contract';
import {
  CAPSULE_APPROVAL_OPERATION,
  type CapsuleApprovalRequest,
  CORPUS_APPROVAL_OPERATION,
  type CorpusApprovalRequest,
  PRIMER_APPROVAL_OPERATION,
  type ProfileMemoryOwnerAction,
  profileApprovalResult,
  profileOutputSchemas,
  profileReadUsageResult,
} from '@clowder-ai/plugin-memory-contract/profile';
import type { FileProfileRepository } from '../../../cats/services/profile/ProfileRepository.js';
import type { ProfileMemoryLifecycleStore } from '../../../memory/profile/ProfileMemoryLifecycleStore.js';
import { readProfileUsage } from '../../../memory/profile/ProfileUsageReader.js';
import { readProfileProvenance } from '../../../memory/profile/profile-provenance.js';
import type { SqliteEvidenceStore } from '../../../memory/SqliteEvidenceStore.js';
import { callMemoryOwner, type MemoryPluginHost, MemoryProviderCallError } from './memory-plugin-host.js';

export interface ProfileReadEvidenceInput {
  principal: CallbackPrincipal;
  requestId: string;
  memoryId: string;
  revision: string;
  assertCurrent?: () => void;
}

export type RecordProfileReadEvidence = (input: ProfileReadEvidenceInput) => Promise<'recorded' | 'conflict'>;

export type ProfileReadTargetResolver = (
  actor: Pick<CallbackPrincipal, 'userId' | 'catId'>,
  layer: ProfileUpdateTargetLayer,
) =>
  | { status: 'resolved'; uri: string; memoryId: string; relationshipKey?: string }
  | { status: 'missing_primer'; uri: string };

export function createProfileReadTargetResolver(
  repository: Pick<FileProfileRepository, 'scope'>,
): ProfileReadTargetResolver {
  return ({ userId, catId }, layer) => {
    if (layer === 'capsule') return { status: 'resolved', uri: CURRENT_CAPSULE_PROFILE_URI, memoryId: layer };
    if (layer === 'corpus') return { status: 'resolved', uri: CURRENT_CORPUS_PROFILE_URI, memoryId: layer };
    const uri = CURRENT_RELATIONSHIP_PROFILE_URI;
    try {
      const { relationshipKey } = repository.scope(userId, catId);
      return { status: 'resolved', uri, memoryId: `primer:${relationshipKey}`, relationshipKey };
    } catch {
      return { status: 'missing_primer', uri };
    }
  };
}

export function createProfileMemoryProvider(
  provider: MemoryPluginHost,
  legacy?: { profile: ProfileMemoryLifecycleStore; evidence: SqliteEvidenceStore },
) {
  function run<T>(local: (store: NonNullable<typeof legacy>) => T | Promise<T>, remote: () => Promise<T>) {
    return legacy && provider.canUseHostMemory() ? provider.runHostMemory(() => local(legacy)) : remote();
  }
  const get = (owner: string, memoryId: string) =>
    run(
      ({ profile }) => profileOutputSchemas['profile.get'].parse(profile.get(owner, memoryId)),
      () =>
        callMemoryOwner(
          provider,
          { operation: 'profile.get', input: { memoryId } },
          profileOutputSchemas['profile.get'],
          owner,
        ),
    );
  return {
    get,
    async recordReadEvidence({ principal, requestId, memoryId, revision, assertCurrent }: ProfileReadEvidenceInput) {
      const scope =
        principal.kind === 'invocation'
          ? { threadId: principal.threadId, invocationId: principal.invocationId }
          : { threadId: 'default', invocationId: randomUUID() };
      const proof =
        principal.kind === 'invocation'
          ? { principalKind: principal.kind, parentInvocationId: principal.parentInvocationId }
          : { principalKind: principal.kind };
      const result = await provider.attempt(
        { operation: 'profile.read_usage', input: { requestId, memoryId, revision, ...proof } },
        { ...scope, userId: principal.userId, catId: principal.catId, assertCurrent: async () => assertCurrent?.() },
      );
      if (result.status === 'failed') throw new MemoryProviderCallError(result.effect);
      return profileReadUsageResult.parse(result.value);
    },
    async readOpeningCapsule(owner: string) {
      try {
        const entry = await get(owner, 'capsule');
        return entry?.id === 'capsule' ? entry.content : null;
      } catch (error) {
        if (error instanceof MemoryProviderCallError) return null;
        throw error;
      }
    },
    approveCapsule: (owner: string, input: CapsuleApprovalRequest['input']) =>
      callMemoryOwner(provider, { operation: CAPSULE_APPROVAL_OPERATION, input }, profileApprovalResult, owner),
    approveCorpus: (owner: string, input: CorpusApprovalRequest['input']) =>
      callMemoryOwner(provider, { operation: CORPUS_APPROVAL_OPERATION, input }, profileApprovalResult, owner),
    approvePrimer: (owner: string, relationshipKey: string, input: CorpusApprovalRequest['input']) =>
      callMemoryOwner(
        provider,
        { operation: PRIMER_APPROVAL_OPERATION, input: { ...input, relationshipKey } },
        profileApprovalResult,
        owner,
      ),
    list: (owner: string) =>
      run(
        ({ profile }) => profileOutputSchemas['profile.list'].parse(profile.list(owner)),
        () =>
          callMemoryOwner(
            provider,
            { operation: 'profile.list', input: {} },
            profileOutputSchemas['profile.list'],
            owner,
          ),
      ),
    provenance: (owner: string, memoryId: string, revision: string) =>
      run(
        ({ profile }) => {
          const entry = profile.get(owner, memoryId);
          if (!entry) return { outcome: 'not_available' as const };
          if (entry.revision !== revision) return { outcome: 'stale_revision' as const };
          return { outcome: 'found' as const, coordinates: readProfileProvenance(entry) };
        },
        () =>
          callMemoryOwner(
            provider,
            { operation: 'profile.provenance', input: { memoryId, revision } },
            profileOutputSchemas['profile.provenance'],
            owner,
          ),
      ),
    usage: (owner: string, memoryId: string, revision: string) =>
      run(
        ({ profile, evidence }) => {
          const entry = profile.get(owner, memoryId);
          if (!entry) return { outcome: 'not_available' as const };
          if (entry.revision !== revision) return { outcome: 'stale_revision' as const };
          return { outcome: 'found' as const, usage: readProfileUsage(evidence.getDb(), owner, entry) };
        },
        () =>
          callMemoryOwner(
            provider,
            { operation: 'profile.usage', input: { memoryId, revision } },
            profileOutputSchemas['profile.usage'],
            owner,
          ),
      ),
    mutate: (owner: string, memoryId: string, command: ProfileMemoryOwnerAction) =>
      run(
        ({ profile, evidence }) =>
          evidence.runExclusive(() => {
            if (
              memoryId === 'capsule' &&
              command.action === 'replace_content' &&
              !renderUserCapsuleSection(command.content)
            ) {
              return { outcome: 'invalid_content' as const };
            }
            const result =
              command.action === 'replace_content'
                ? profile.replaceContent({ ownerUserId: owner, memoryId, command })
                : profile.hardForget({ ownerUserId: owner, memoryId, command });
            return profileOutputSchemas['profile.mutate'].parse(result);
          }),
        () =>
          callMemoryOwner(
            provider,
            { operation: 'profile.mutate', input: { memoryId, command } },
            profileOutputSchemas['profile.mutate'],
            owner,
          ),
      ),
    recover: (owner: string, memoryId: string, command: ProfileMemoryOwnerAction) =>
      run(
        ({ profile, evidence }) =>
          evidence.runExclusive(() => {
            const receipt = profile.getOwnerActionEvidence(owner, memoryId, command.requestId);
            if (
              !receipt?.applied ||
              receipt.action !== command.action ||
              receipt.commandDigest !== profile.commandDigest(command)
            )
              return null;
            if (command.action === 'hard_forget') {
              profile.finishHardForgetCleanup(owner, memoryId, command.requestId);
              return { action: command.action };
            }
            return receipt.revision ? { action: command.action, revision: receipt.revision } : null;
          }),
        () =>
          callMemoryOwner(
            provider,
            { operation: 'profile.recover', input: { memoryId, command } },
            profileOutputSchemas['profile.recover'],
            owner,
          ),
      ),
  };
}
