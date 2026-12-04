import {
  type AgentAccessDetection,
  type AgentAccessReadiness,
  agentAccessDetectionSchema,
  agentAccessReadinessSchema,
} from '@clowder-ai/agent-contract';
import { apiFetch } from '@/utils/api-client';

const discoveryResponse = agentAccessDetectionSchema.extend({ readiness: agentAccessReadinessSchema });

export type AgentAccessReadinessView = AgentAccessReadiness & { reason?: string };
type DetectionView = AgentAccessDetection & { readiness: AgentAccessReadinessView };

export function readAgentAccessDetection(refresh: boolean): Promise<DetectionView> {
  const failed = (reason: string): DetectionView => ({
    readiness: { state: 'failed', action: 'retry', reason },
    candidates: [],
  });
  return apiFetch('/api/agent-access/v1/detect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh }),
  })
    .then(async (response) => {
      if (!response.ok) return failed(`HTTP ${response.status}`);
      const result = discoveryResponse.safeParse(await response.json());
      return result.success ? result.data : failed('Invalid Agent Access detection response');
    })
    .catch((error: unknown) => failed(error instanceof Error ? error.message : 'detect failed'));
}
