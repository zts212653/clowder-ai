import { z } from 'zod';

const prefix = 'agent-adapter:served-model:';
const servedModelObservation = z.strictObject({
  nativeSessionId: z.string().min(1).max(512).optional(),
  provider: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  carrier: z.enum(['exec', 'app_server']),
  eventType: z.enum(['response.created', 'response.completed', 'response.failed']),
  servedModel: z.string().min(1).max(512),
  servedResponseId: z.string().min(1).max(512),
  servedModelSource: z.enum(['sse_response_object', 'ws_response_object']),
  upstreamTurnStateLength: z.number().int().nonnegative().optional(),
  upstreamSafetyBufferingFasterModel: z.string().min(1).max(512).optional(),
  upstreamSafetyBuffering: z.boolean().optional(),
});

export function readAgentServedModelObservation(line: string) {
  if (!line.startsWith(prefix) || line.length > 4_096) return;
  try {
    const parsed = servedModelObservation.safeParse(JSON.parse(line.slice(prefix.length)));
    if (parsed.success) {
      const { nativeSessionId, ...facts } = parsed.data;
      return { nativeSessionId, facts };
    }
  } catch {
    return;
  }
}

export function retainAgentDiagnosticLine(line: string) {
  return !line.startsWith(prefix);
}
