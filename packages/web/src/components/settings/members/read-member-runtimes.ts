import { readAgentAccessDetection } from './agent-access-discovery';

export async function readMemberRuntimes() {
  const { readiness, candidates, partialFailures } = await readAgentAccessDetection(false, true);
  if (readiness.state !== 'ready') throw Error('dsh_setup_custom_startup');
  return { candidates, partialFailures };
}
