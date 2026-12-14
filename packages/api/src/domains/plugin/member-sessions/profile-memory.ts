import { CURRENT_CORPUS_PROFILE_URI, CURRENT_RELATIONSHIP_PROFILE_URI } from '@cat-cafe/shared/profile-contract';
import type { MemberMemoryReference, MemberSessionScope, MemberSessionServices } from './types.js';

type Scope = MemberSessionScope & { readonly catId: string };
/** Canonical owner corpus and the catalog-bound relationship only. References
 * are not file paths or permission to search other home/project material. */
export function createMemberProfileMemory(
  readProfile: (
    owner: string,
    layer: 'corpus' | 'primer',
    catId: string,
  ) => Promise<{
    content: string;
    revision: string;
  } | null>,
) {
  const read = async (sourceRef: string, scope: Scope) => {
    const layer =
      sourceRef === CURRENT_CORPUS_PROFILE_URI
        ? 'corpus'
        : sourceRef === CURRENT_RELATIONSHIP_PROFILE_URI
          ? 'primer'
          : null;
    if (!layer) throw new Error('unsupported_member_memory');
    const snapshot = await readProfile(scope.ownerUserId, layer, scope.catId);
    if (snapshot && Buffer.byteLength(snapshot.content) > 65536) throw new Error('member_session_memory_too_large');
    return snapshot;
  };
  const resolve: MemberSessionServices['resolveMemory'] = async (ref, scope) => {
    await scope.assertCurrent();
    const snapshot = await read(ref.sourceRef, scope);
    if (!snapshot) throw new Error('member_session_memory_unavailable');
    if (snapshot.revision !== ref.revision) throw new Error('member_session_memory_changed');
    await scope.assertCurrent();
    return { sourceRef: ref.sourceRef, revision: snapshot.revision, text: snapshot.content };
  };
  return {
    resolve,
    async list(scope: Scope): Promise<readonly MemberMemoryReference[]> {
      await scope.assertCurrent();
      const references = await Promise.all(
        [CURRENT_CORPUS_PROFILE_URI, CURRENT_RELATIONSHIP_PROFILE_URI].map(async (sourceRef) => {
          const snapshot = await read(sourceRef, scope);
          return snapshot ? [{ sourceRef, revision: snapshot.revision }] : [];
        }),
      );
      await scope.assertCurrent();
      return references.flat();
    },
  };
}
