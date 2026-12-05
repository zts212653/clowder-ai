import { renderUserCapsuleSection } from '@cat-cafe/shared/profile-contract';
import {
  CAPSULE_APPROVAL_OPERATION,
  type CapsuleApprovalRequest,
  CORPUS_APPROVAL_OPERATION,
  type CorpusApprovalRequest,
  PRIMER_APPROVAL_OPERATION,
  type ProfileMemoryOwnerAction,
  profileApprovalResult,
  profileOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/profile';
import type { ProfileMemoryLifecycleStore } from '../../../memory/profile/ProfileMemoryLifecycleStore.js';
import { readProfileUsage } from '../../../memory/profile/ProfileUsageReader.js';
import { readProfileProvenance } from '../../../memory/profile/profile-provenance.js';
import type { SqliteEvidenceStore } from '../../../memory/SqliteEvidenceStore.js';
import { callMemoryOwner, type MemoryPluginHost, MemoryProviderCallError } from './memory-plugin-host.js';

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
