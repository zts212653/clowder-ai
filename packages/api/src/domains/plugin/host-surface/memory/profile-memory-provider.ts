import { catRegistry } from '@cat-cafe/shared';
import { renderProfileReadPointers } from '@cat-cafe/shared/l0-input-capture';
import {
  assertProfilePathSegment,
  profileUserRelativePath,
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
} from '@clowder-ai/plugin-memory-contract/profile';
import { callMemoryOwner, type MemoryPluginHost, MemoryProviderCallError } from './memory-plugin-host.js';

export function profileRelationshipKey(owner: string, catId: string): string {
  profileUserRelativePath(owner);
  const key = catRegistry.tryGet(assertProfilePathSegment('catId', catId))?.config.relationshipKey;
  if (!key) throw new Error('Member relationship is unavailable');
  return assertProfilePathSegment('relationshipKey', key);
}

export function createProfileMemoryProvider(provider: MemoryPluginHost) {
  const get = (owner: string, memoryId: string, signal?: AbortSignal) =>
    callMemoryOwner(
      provider,
      { operation: 'profile.get', input: { memoryId } },
      profileOutputSchemas['profile.get'],
      owner,
      { signal },
    );
  return {
    get,
    async readForMember(owner: string, layer: 'capsule' | 'corpus' | 'primer', catId?: string) {
      if (layer !== 'primer') return get(owner, layer);
      if (!catId) throw new Error('Member relationship is unavailable');
      return get(owner, `primer:${profileRelationshipKey(owner, catId)}`);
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
    async readOpeningIdentity(owner: string, catId: string, signal?: AbortSignal) {
      const relationshipKey = catRegistry.tryGet(catId)?.config.relationshipKey;
      try {
        const [capsule, corpus, primer] = await Promise.all([
          get(owner, 'capsule', signal),
          get(owner, 'corpus', signal),
          relationshipKey ? get(owner, 'primer:' + relationshipKey, signal) : undefined,
        ]);
        return [
          capsule?.content ? renderUserCapsuleSection(capsule.content) : '',
          renderProfileReadPointers(Boolean(primer), Boolean(corpus)),
        ].filter(Boolean);
      } catch (error) {
        if (error instanceof MemoryProviderCallError) return [];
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
      callMemoryOwner(provider, { operation: 'profile.list', input: {} }, profileOutputSchemas['profile.list'], owner),
    provenance: (owner: string, memoryId: string, revision: string) =>
      callMemoryOwner(
        provider,
        { operation: 'profile.provenance', input: { memoryId, revision } },
        profileOutputSchemas['profile.provenance'],
        owner,
      ),
    usage: (owner: string, memoryId: string, revision: string) =>
      callMemoryOwner(
        provider,
        { operation: 'profile.usage', input: { memoryId, revision } },
        profileOutputSchemas['profile.usage'],
        owner,
      ),
    mutate: (owner: string, memoryId: string, command: ProfileMemoryOwnerAction) =>
      callMemoryOwner(
        provider,
        { operation: 'profile.mutate', input: { memoryId, command } },
        profileOutputSchemas['profile.mutate'],
        owner,
      ),
    recover: (owner: string, memoryId: string, command: ProfileMemoryOwnerAction) =>
      callMemoryOwner(
        provider,
        { operation: 'profile.recover', input: { memoryId, command } },
        profileOutputSchemas['profile.recover'],
        owner,
      ),
  };
}
