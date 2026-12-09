import type { RequestGenerationSourceRef } from '@cat-cafe/shared';
import { encodeProfileSourceRef } from '../../session/transcript-index/request-generation-source-policy.js';
import type { AdmittedSessionFragment } from './lifecycle/turn-lifecycle-hooks.js';

/** Preserve the transcript source policy for current and historical capsule bytes. */
export async function requestGenerationCapsuleSourceRefs(input: {
  body: string;
  sessionFragments?: readonly AdmittedSessionFragment[];
  digest: (value: string) => Promise<string>;
}): Promise<RequestGenerationSourceRef[]> {
  if (!input.body.includes('## 主人画像')) return [];
  const capsule = input.sessionFragments?.find(
    ({ complete, text }) => complete && text.startsWith('## 主人画像\n') && input.body.includes(text),
  );
  const digest = capsule ? await input.digest(capsule.text) : 'unresolved';
  return [{ owner: 'home_state', ref: encodeProfileSourceRef('capsule', digest) }];
}
