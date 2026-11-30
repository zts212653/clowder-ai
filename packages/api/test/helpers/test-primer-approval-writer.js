import {
  StaleProfileUpdateError,
  writeProfilePrimer,
  writeProfileProvenance,
} from '../../dist/domains/cats/services/profile/writeProfileUpdate.js';

export function testPrimerApprovalWriter(
  repository,
  { writePrimer = writeProfilePrimer, writeProvenance = writeProfileProvenance } = {},
) {
  return async (owner, relationshipKey, input) => {
    const proposal = {
      ...input,
      baseContentHash: input.expectedRevision.slice('sha256:'.length),
      targetLayer: 'primer',
      targetPath: `relationship/${relationshipKey}-primer.md`,
    };
    const profileDir = repository.profileDir(owner);
    if (input.step === 'content') {
      try {
        writePrimer(proposal, profileDir, relationshipKey, { allowAlreadyApplied: input.recovering });
      } catch (error) {
        if (error instanceof StaleProfileUpdateError) return { outcome: 'stale_revision' };
        throw error;
      }
    } else {
      writeProvenance(proposal, profileDir);
    }
    return { outcome: 'written' };
  };
}
