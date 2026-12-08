import { createModuleLogger } from '../../../../infrastructure/logger.js';
import type { AgentServiceOptions, ProviderRequestGenerationCommitV1 } from '../../../cats/services/types.js';
import { agentAdapterEventSchema } from './agent-adapter-session-wire.js';

const log = createModuleLogger('declared-agent-input-delivery');

function isInitialInputRead(raw: unknown, deliveryId: string): boolean {
  const event = agentAdapterEventSchema.safeParse(raw);
  return event.success && event.data.type === 'input_read' && event.data.deliveryId === deliveryId;
}

export function observeFirstAdapterInputDelivery(
  stream: AsyncIterable<unknown>,
  input: {
    initialDeliveryId: unknown;
    body: string;
    request?: ProviderRequestGenerationCommitV1;
    onDelivered?: AgentServiceOptions['onProviderInputDelivered'];
    signal: AbortSignal;
  },
): AsyncIterable<unknown> {
  const { initialDeliveryId, body, request, onDelivered, signal } = input;
  if (
    typeof initialDeliveryId !== 'string' ||
    !request ||
    !onDelivered ||
    typeof stream?.[Symbol.asyncIterator] !== 'function'
  ) {
    return stream;
  }

  const witness = { request, body, deliveryId: initialDeliveryId };
  const deliver = async () => {
    try {
      await onDelivered(witness);
    } catch {
      log.warn('Agent input-delivery observer failed');
    }
  };

  return (async function* () {
    let open = true;
    for await (const raw of stream) {
      const type = raw && typeof raw === 'object' && 'type' in raw ? raw.type : undefined;
      if (type === 'done') open = false;
      if (open && !signal.aborted && type === 'input_read' && isInitialInputRead(raw, initialDeliveryId)) {
        // The Worker emits this only after native model evidence for the exact first message.
        open = false;
        await deliver();
      }
      yield raw;
    }
  })();
}
