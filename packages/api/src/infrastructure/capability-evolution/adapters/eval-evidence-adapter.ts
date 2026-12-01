/**
 * F333 切片 T6-B: F311 owns the Program read adapter behind the Host evidence port.
 * The projection shell (`.program`) is unwrapped once here, so `harness-eval` never
 * reads the evolution read-model type.
 */
import type { EvalEvidenceProgramReader, EvalEvidenceProgramRef } from '../../eval-evidence/eval-evidence-port.js';
import type { EvolutionProgramProjectionV1 } from '../read-model/program-projection.js';

export interface EvalEvidenceProgramSource {
  get(programId: string): Promise<EvolutionProgramProjectionV1>;
}

export function createEvalEvidenceProgramReader(source: EvalEvidenceProgramSource): EvalEvidenceProgramReader {
  return {
    get: async (programId: string): Promise<EvalEvidenceProgramRef> => (await source.get(programId)).program,
  };
}
