import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { MAX_IMAGE_FILE_SIZE } from '../../../../../utils/image-storage.js';
import { createStderrTail } from '../../../../../utils/stderr-tail.js';
import { scanAndPublishCodexImages } from '../../../../cats/services/agents/providers/codex-image-scanner.js';
import { codexImageOriginEnvelope } from '../../../../cats/services/agents/providers/codex-native-image-origin.js';
import {
  type CodexServedModelFacts,
  createCodexHostServedModelRegistry,
  snapshotFromHostEntry,
} from '../../../../cats/services/agents/providers/codex-served-model.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function parseLine(line: string) {
  try {
    return object(JSON.parse(line));
  } catch {
    return undefined;
  }
}

interface InitialInputDelivery {
  body: string;
  observed(deliveryId: string): void | Promise<void>;
}

/** The observer belongs to one approved App Server process, never a profile or global registry. */
export function createCodexAppServerObservation(codexHome?: string) {
  let active:
    | {
        threadId: string;
        signal: AbortSignal;
        requestId?: number | string;
        turnId?: string;
        completed?: boolean;
        invalid?: boolean;
        observations: ReturnType<typeof createCodexHostServedModelRegistry>;
        imageEnvelopes: unknown[];
        inputImagePaths: readonly string[];
        inputDelivery?: InitialInputDelivery & { id: string; receivedTurnId?: string; acknowledged?: Promise<void> };
      }
    | undefined;
  function confirmInput() {
    const delivery = active?.inputDelivery;
    if (!active || !delivery || !active.turnId || delivery.receivedTurnId !== active.turnId || delivery.acknowledged)
      return;
    delivery.acknowledged = Promise.resolve()
      .then(() => delivery.observed(delivery.id))
      .catch(() => undefined);
  }
  function observeResponse(line: string) {
    if (!active || active.requestId === undefined || active.invalid || active.signal.aborted) return;
    const record = parseLine(line);
    if (!record) return;
    if (record.id === active.requestId && !record.method) {
      const turn = object(object(record.result)?.turn);
      if (typeof turn?.id === 'string' && turn.id && turn.status !== 'failed') {
        active.turnId = turn.id;
        confirmInput();
        if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('inbound', record));
      } else active.invalid = true;
      return;
    }
    if (active.inputDelivery && active.completed === undefined && record.method === 'item/completed') {
      const params = object(record.params);
      const item = object(params?.item);
      if (
        params?.threadId === active.threadId &&
        typeof params.turnId === 'string' &&
        item?.type === 'userMessage' &&
        item.clientId === active.inputDelivery.id &&
        (!active.turnId || params.turnId === active.turnId)
      ) {
        active.inputDelivery.receivedTurnId = params.turnId;
        confirmInput();
      }
    }
    if (codexHome && active.turnId && active.completed === undefined && record.method === 'item/completed') {
      const params = object(record.params);
      if (params?.threadId === active.threadId && params.turnId === active.turnId) {
        const evidence = codexImageOriginEnvelope('inbound', record);
        if (evidence) active.imageEnvelopes.push(evidence);
      }
    }
    if (!active.turnId || record.method !== 'turn/completed') return;
    const params = object(record.params);
    const turn = object(params?.turn);
    if (params?.threadId !== active.threadId || turn?.id !== active.turnId) return;
    active.completed ??= turn.status === 'completed';
  }
  function prepareRequest(bytes: Uint8Array): Uint8Array {
    // The signed Worker sends one JSON-RPC frame per write. Only Host may attach images.
    const record = parseLine(Buffer.from(bytes).toString('utf8'));
    if (!record || Array.isArray(record)) throw new Error('Invalid Codex App Server request frame');
    if (record.method !== 'turn/start' && record.method !== 'turn/steer') return bytes;
    const params = object(record.params);
    const items = Array.isArray(params?.input) ? params.input : undefined;
    if (items?.some((item) => ['image', 'localImage'].includes(String(object(item)?.type))))
      throw new Error('Codex Worker cannot supply image inputs');
    if (record.method !== 'turn/start' || !active) return bytes;
    const id = record.id;
    const matches =
      !active.invalid &&
      !active.signal.aborted &&
      active.requestId === undefined &&
      params?.threadId === active.threadId &&
      (typeof id === 'number' || typeof id === 'string');
    if (active.inputImagePaths.length && (!matches || !items))
      throw new Error('Codex App Server image request does not match its owned turn');
    if (!matches) {
      active.invalid = true;
      return bytes;
    }
    const delivery = active.inputDelivery;
    if (delivery) {
      const text = items?.filter((item) => object(item)?.type === 'text');
      if (text?.length !== 1 || object(text[0])?.text !== delivery.body || params?.clientUserMessageId !== undefined)
        throw new Error('Codex App Server message does not match the committed request');
    }
    active.requestId = id;
    if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('outbound', record));
    if (!delivery && !active.inputImagePaths.length) return bytes;
    return Buffer.from(
      JSON.stringify({
        ...record,
        params: {
          ...params,
          ...(delivery ? { clientUserMessageId: delivery.id } : {}),
          input: [...(items ?? []), ...active.inputImagePaths.map((path) => ({ type: 'localImage', path }))],
        },
      }) + '\n',
    );
  }
  return {
    begin(
      threadId: string,
      signal: AbortSignal,
      inputImagePaths: readonly string[] = [],
      inputDelivery?: InitialInputDelivery,
    ) {
      if (active) {
        active.invalid = true;
        return;
      }
      active = {
        threadId,
        signal,
        inputImagePaths,
        observations: createCodexHostServedModelRegistry(),
        imageEnvelopes: [],
        ...(inputDelivery ? { inputDelivery: { ...inputDelivery, id: randomUUID() } } : {}),
      };
    },
    observeStderr(line: string) {
      if (active?.requestId === undefined || active.invalid || active.completed !== undefined || active.signal.aborted)
        return;
      active.observations.ingestStderrLine(line);
    },
    snapshot(): CodexServedModelFacts | undefined {
      if (!active?.completed || active.invalid || active.signal.aborted) return;
      const entry = active.observations.lookup(active.threadId);
      if (!entry || entry.eventType === 'response.failed') return;
      return { ...snapshotFromHostEntry(entry), carrier: 'app_server', eventType: entry.eventType };
    },
    async publishImages(invocationId: string, uploadDir?: string) {
      if (
        !codexHome ||
        !active?.completed ||
        active.invalid ||
        active.signal.aborted ||
        active.imageEnvelopes.length < 3
      )
        return [];
      return scanAndPublishCodexImages({
        codexHome,
        codexSessionId: active.threadId,
        uploadDir,
        nativeSource: { invocationId, envelopes: active.imageEnvelopes },
      });
    },
    wrap(process: AgentAdapterProcess): AgentAdapterProcess {
      const decoder = new StringDecoder();
      const frames = createStderrTail({
        maxChars: 1,
        // Native image bytes are base64 inside an NDJSON envelope.
        ...(codexHome ? { maxLineChars: Math.ceil(MAX_IMAGE_FILE_SIZE / 3) * 4 + 16_384 } : {}),
        onLine: observeResponse,
      });
      return {
        ...process,
        async write(bytes) {
          return process.write(prepareRequest(bytes));
        },
        stdout: (async function* () {
          for await (const bytes of process.stdout) {
            frames.append(decoder.write(Buffer.from(bytes)));
            await active?.inputDelivery?.acknowledged;
            yield bytes;
          }
          frames.append(decoder.end());
          frames.flush();
        })(),
      };
    },
  };
}
