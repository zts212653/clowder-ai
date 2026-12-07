import { apiFetch } from '@/utils/api-client';
import type { RuntimeChoice } from './member-runtime-draft';

export async function readMemberRuntimes(agentAccessDetectionAvailable?: boolean): Promise<RuntimeChoice[]> {
  if (agentAccessDetectionAvailable !== false) {
    const detection = await apiFetch('/api/agent-access/v1/detect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (detection.ok) {
      const result: { readiness: { state: string }; candidates: RuntimeChoice[] } = await detection.json();
      if (result.readiness.state !== 'ready') throw Error('dsh_setup_custom_startup');
      return result.candidates;
    }
    // An older Host can omit the route status. Preserve its fallback for a missing route.
    if (detection.status !== 404) throw Error('dsh_setup_custom_startup');
  }
  const native = await apiFetch('/api/cats/native-runtimes');
  if (!native.ok) throw Error('dsh_setup_custom_startup');
  const result: { runtimes: RuntimeChoice[] } = await native.json();
  return result.runtimes.filter((runtime) => !runtime.acp?.agentProvider);
}
