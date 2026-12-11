import type { ProviderWarningSemanticEvent } from '@cat-cafe/shared';

export type ServedModelFacts = {
  provider: string;
  carrier: 'exec' | 'app_server';
  eventType: 'response.created' | 'response.completed' | 'response.failed';
  servedModel: string;
  servedResponseId: string;
  servedModelSource: 'sse_response_object' | 'ws_response_object';
  upstreamTurnStateLength?: number;
  upstreamSafetyBufferingFasterModel?: string;
  upstreamSafetyBuffering?: boolean;
};

export function servedModelMatchesRequest(requestedModel: string, servedModel: string): boolean {
  return requestedModel.trim().toLowerCase() === servedModel.trim().toLowerCase();
}

export function buildServedModelMismatchEvent({
  catId,
  requestedModel,
  servedModel,
  servedResponseId,
  occurredAt,
  invocationId,
  provider,
  carrier,
  eventType,
}: Pick<ServedModelFacts, 'servedModel' | 'servedResponseId' | 'provider' | 'carrier' | 'eventType'> & {
  catId: string;
  requestedModel: string;
  occurredAt: number;
  invocationId?: string;
}): ProviderWarningSemanticEvent | undefined {
  if (servedModelMatchesRequest(requestedModel, servedModel)) return;
  return {
    v: 1,
    id: `served-model:${provider}:${catId}:${servedResponseId}`,
    kind: 'warning',
    category: 'model_reroute',
    severity: 'warning',
    occurredAt,
    ...(invocationId ? { invocationId } : {}),
    message: `请求 ${requestedModel}，上游实际应答 ${servedModel}（response ${servedResponseId}）。这条回复来自不同的模型，签名不变但判断请按 ${servedModel} 看待。`,
    provenance: { provider, carrier, nativeType: eventType },
  };
}

const servedFactKeys = [
  'servedModel',
  'servedResponseId',
  'servedModelSource',
  'upstreamTurnStateLength',
  'upstreamSafetyBufferingFasterModel',
  'upstreamSafetyBuffering',
] as const;

export function servedFactsPayload(metadata: Partial<Record<(typeof servedFactKeys)[number], unknown>> | undefined) {
  if (!metadata || typeof metadata.servedModel !== 'string' || !metadata.servedModel) return {};
  return {
    served: Object.fromEntries(
      servedFactKeys.flatMap((key) => (metadata[key] === undefined ? [] : [[key, metadata[key]]])),
    ),
  };
}
