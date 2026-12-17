import { readAgentAccessDetection } from './agent-access-discovery';
import type { RuntimeChoice } from './member-runtime-draft';

export async function readMemberRuntimes(): Promise<RuntimeChoice[]> {
  const { readiness, candidates } = await readAgentAccessDetection(false, true);
  if (readiness.state !== 'ready') throw Error('dsh_setup_custom_startup');
  return candidates;
}
