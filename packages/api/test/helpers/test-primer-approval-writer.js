import { join } from 'node:path';
import {
  StaleProfileUpdateError,
  writeProfilePrimer,
  writeProfileProvenance,
  writeProfileTarget,
} from '../../dist/domains/cats/services/profile/writeProfileUpdate.js';

export function testCorpusApprovalWriter(repository) {
  return approvalWriter(repository, 'corpus', 'corpus/shared-facts.md', (proposal, directory, options) => {
    writeProfileTarget(proposal, join(directory, proposal.targetPath), options);
  });
}

export function testPrimerApprovalWriter(
  repository,
  { writePrimer = writeProfilePrimer, writeProvenance = writeProfileProvenance } = {},
) {
  return (owner, relationshipKey, input) =>
    approvalWriter(
      repository,
      'primer',
      `relationship/${relationshipKey}-primer.md`,
      (proposal, directory, options) => writePrimer(proposal, directory, relationshipKey, options),
      writeProvenance,
    )(owner, input);
}

function approvalWriter(repository, targetLayer, targetPath, writeContent, writeProvenance = writeProfileProvenance) {
  return async (owner, input) => {
    const proposal = {
      ...input,
      baseContentHash: input.expectedRevision.slice('sha256:'.length),
      targetLayer,
      targetPath,
    };
    const profileDir = repository.profileDir(owner);
    if (input.step === 'content') {
      try {
        writeContent(proposal, profileDir, { allowAlreadyApplied: input.recovering });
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
