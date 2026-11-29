import { createHash } from 'node:crypto';

/** Shared, frozen thread/stratum draw. Independent studies supply independent seeds. */
export function watcherThreadIsTreatment(seed: string, stratum: string, threadId: string): boolean {
  const hash = createHash('sha256').update(`${seed}\n${stratum}\n${threadId}`).digest();
  return hash.readUInt32BE(0) / 0x100000000 < 0.2;
}
