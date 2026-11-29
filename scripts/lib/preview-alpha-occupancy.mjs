import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { recoveryFile } from './preview-alpha-recovery-evidence.mjs';
import { isQuiescentHistoricalPredecessor } from './preview-standard-alpha-predecessor.mjs';

export function assertNoOtherAlphaGeneration(config, coordinates, record, deps = {}) {
  const names = readdirSync(config.stateDir);
  if (names.length > 16384) throw new Error('preview registry observation exceeds its bound');
  for (const name of names.filter((n) => /^[a-f0-9]{16}\.json$/.test(n))) {
    const path = join(config.stateDir, name);
    if (path === config.recordPath) continue;
    const other = recoveryFile(path).value;
    // A foreign historical registration is read-only evidence, not a current
    // reservation. Reuse the standard path's chronological and liveness proof;
    // missing target identity or uncertain/newer generations still block.
    if (
      (Object.values(coordinates.ports).includes(other.port) || other.command?.includes(coordinates.instance)) &&
      !isQuiescentHistoricalPredecessor(config, record, name.slice(0, 16), other, deps)
    )
      throw new Error('another registered Alpha generation is active or unsettled, including pre-listener builds');
  }
}
