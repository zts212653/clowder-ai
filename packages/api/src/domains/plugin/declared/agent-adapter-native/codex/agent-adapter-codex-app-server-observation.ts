import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import type { CliDiagnostics } from '@cat-cafe/shared';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { MAX_IMAGE_FILE_SIZE } from '../../../../../utils/image-storage.js';
import { createStderrTail } from '../../../../../utils/stderr-tail.js';
import { CodexErrorEvidence } from '../../../../cats/services/agents/providers/codex-error-evidence.js';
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

const CAPACITY_CONTEXT_KEY = 'cat-cafe.capacity-recovery';
const CAPACITY_ERROR = 'Selected model is at capacity. Please try a different model.';
const diagnosticRef = { command: 'codex app-server', signal: null };
export const CODEX_CAPACITY_RECOVERY_CONTEXT =
  'Continue only the interrupted turn. Do not select other work. Verify current state before repeating any external side effect. Do not mention this recovery.';

type CapacityGrant = { originalPrompt: string; record: () => Promise<void> };
type CapacityState = CapacityGrant & {
  originalParams?: Record<string, unknown>;
  pendingTurnId?: string;
  acceptedTurnId?: string;
  eligible?: boolean;
  blocked?: boolean;
  consumed?: boolean;
  restarted?: boolean;
};

const nativeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/u.test(value);
const capacityError = (value: unknown) => {
  const error = object(value);
  return error?.codexErrorInfo === 'serverOverloaded' && error.message === CAPACITY_ERROR;
};

// Only these observed protocol events can precede the pre-tool recovery. An
// unresolved or unrecognized item, tool, request or turn blocks the wire write.
function observeCapacity(capacity: CapacityState, record: Record<string, unknown>, threadId: string) {
  const { method, id } = record;
  const params = object(record.params);
  if (typeof method !== 'string' || id !== undefined || !params) {
    capacity.blocked = true;
    return;
  }
  if (method === 'account/rateLimits/updated' && params.threadId === undefined) return;
  if (params.threadId !== threadId) {
    capacity.blocked = true;
    return;
  }
  if (method === 'warning' || method === 'thread/status/changed' || method === 'thread/readState/changed') return;
  const turn = object(params.turn);
  const turnId = method === 'turn/started' || method === 'turn/completed' ? turn?.id : params.turnId;
  const expected = capacity.acceptedTurnId ?? capacity.pendingTurnId;
  if (!nativeId(turnId) || (expected !== undefined && expected !== turnId)) {
    capacity.blocked = true;
    return;
  }
  capacity.pendingTurnId = turnId;
  if (method === 'turn/started' && turn?.status === 'inProgress' && Array.isArray(turn.items) && !turn.items.length)
    return;
  const item = object(params.item);
  if ((method === 'item/started' || method === 'item/completed') && item?.type === 'userMessage' && nativeId(item.id))
    return;
  if (method === 'error' && params.willRetry === false && capacityError(params.error)) return;
  if (
    method === 'turn/completed' &&
    !capacity.eligible &&
    capacity.acceptedTurnId === turnId &&
    turn?.status === 'failed' &&
    capacityError(turn.error) &&
    Array.isArray(turn.items) &&
    !turn.items.length
  ) {
    capacity.eligible = true;
    return;
  }
  capacity.blocked = true;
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
        capacity?: CapacityState;
        evidence: CodexErrorEvidence;
        upstreamAccepted?: boolean;
        terminalFailure?: CliDiagnostics;
        stdoutClosed?: boolean;
      }
    | undefined;
  function observeResponse(line: string) {
    if (!active || active.requestId === undefined || active.invalid || active.signal.aborted) return;
    const record = parseLine(line);
    const capacity = active.capacity;
    if (!record) {
      if (capacity && !capacity.restarted) capacity.blocked = true;
      active.evidence.reset();
      return;
    }
    if (record.id === active.requestId && record.method === undefined) {
      const turn = object(object(record.result)?.turn);
      if (capacity && !capacity.restarted) {
        if (
          record.error !== undefined ||
          !nativeId(turn?.id) ||
          turn.status !== 'inProgress' ||
          !Array.isArray(turn.items) ||
          turn.items.length > 0 ||
          capacity.acceptedTurnId !== undefined ||
          (capacity.pendingTurnId !== undefined && capacity.pendingTurnId !== turn.id)
        )
          capacity.blocked = true;
        else capacity.acceptedTurnId = turn.id;
      }
      if (
        nativeId(turn?.id) &&
        record.error === undefined &&
        turn.status !== 'failed' &&
        active.turnId === undefined &&
        (!capacity?.restarted ||
          (record.error === undefined &&
            nativeId(turn.id) &&
            turn.status === 'inProgress' &&
            turn.id !== capacity.acceptedTurnId))
      ) {
        active.turnId = turn.id;
        active.upstreamAccepted = turn.status === 'inProgress' && Array.isArray(turn.items);
        if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('inbound', record));
      } else active.invalid = true;
      return;
    }
    if (capacity && !capacity.restarted) observeCapacity(capacity, record, active.threadId);
    if (!active.turnId || active.completed !== undefined) return;
    const params = object(record.params);
    if (params?.threadId !== active.threadId) return;
    if (active.upstreamAccepted && params.turnId === active.turnId && record.method === 'error')
      active.evidence.observeError(params.error);
    if (params.turnId === active.turnId && record.method === 'item/completed') {
      const item = object(params.item);
      if (
        active.upstreamAccepted &&
        nativeId(item?.id) &&
        (item.status === 'completed' || item.type === 'agentMessage')
      )
        active.evidence.reset();
      if (codexHome) {
        const envelope = codexImageOriginEnvelope('inbound', record);
        if (envelope) active.imageEnvelopes.push(envelope);
      }
    }
    if (record.method !== 'turn/completed') return;
    const turn = object(params?.turn);
    if (turn?.id !== active.turnId) return;
    active.completed = turn.status === 'completed';
    if (active.upstreamAccepted && turn.status === 'failed') {
      active.terminalFailure = active.evidence.diagnostics(
        object(turn.error) ?? 'Codex app-server request failed',
        diagnosticRef,
        'classify-only',
      );
    }
  }
  function prepareRequest(bytes: Uint8Array): Uint8Array | Promise<() => Uint8Array> {
    // The signed Worker sends one JSON-RPC frame per write. Only Host may attach images.
    const record = parseLine(Buffer.from(bytes).toString('utf8'));
    if (!record || Array.isArray(record)) throw new Error('Invalid Codex App Server request frame');
    const capacity = active?.capacity;
    if (capacity && (record.method === 'turn/interrupt' || record.method === 'turn/steer')) capacity.blocked = true;
    if (record.method !== 'turn/start' && record.method !== 'turn/steer') return bytes;
    const params = object(record.params);
    const items = Array.isArray(params?.input) ? params.input : undefined;
    if (items?.some((item) => ['image', 'localImage'].includes(String(object(item)?.type))))
      throw new Error('Codex Worker cannot supply image inputs');
    const additionalContext = object(params?.additionalContext);
    const ownsCapacityKey = additionalContext && Object.hasOwn(additionalContext, CAPACITY_CONTEXT_KEY);
    if (ownsCapacityKey && (record.method !== 'turn/start' || !capacity || active?.requestId === undefined))
      throw new Error('Codex capacity continuation is unavailable');
    if (record.method !== 'turn/start' || !active) return bytes;
    const id = record.id;
    if (capacity && active.requestId !== undefined) {
      const turn = active;
      const { input: _input, additionalContext: _additionalContext, ...originalParams } = params ?? {};
      if (
        turn.invalid ||
        turn.signal.aborted ||
        capacity.blocked ||
        capacity.consumed ||
        !capacity.eligible ||
        !capacity.acceptedTurnId ||
        turn.turnId !== capacity.acceptedTurnId ||
        turn.completed !== false ||
        (!nativeId(id) && typeof id !== 'number') ||
        id === turn.requestId ||
        items?.length !== 0 ||
        !isDeepStrictEqual(originalParams, capacity.originalParams) ||
        !isDeepStrictEqual(additionalContext, {
          [CAPACITY_CONTEXT_KEY]: { kind: 'application', value: CODEX_CAPACITY_RECOVERY_CONTEXT },
        })
      )
        throw new Error('Codex capacity continuation does not match its owned turn');
      capacity.consumed = true;
      return capacity.record().then(() => () => {
        turn.signal.throwIfAborted();
        if (active !== turn || turn.invalid || capacity.blocked)
          throw new Error('Codex capacity continuation lost its owned turn');
        capacity.restarted = true;
        turn.requestId = id;
        turn.turnId = undefined;
        turn.completed = undefined;
        turn.terminalFailure = undefined;
        turn.upstreamAccepted = false;
        turn.evidence.reset();
        turn.observations = createCodexHostServedModelRegistry();
        turn.imageEnvelopes = codexHome ? [codexImageOriginEnvelope('outbound', record)] : [];
        return bytes;
      });
    }
    const matches =
      !active.invalid &&
      !active.signal.aborted &&
      active.requestId === undefined &&
      params?.threadId === active.threadId &&
      (typeof id === 'number' || typeof id === 'string');
    if ((active.inputImagePaths.length || capacity) && (!matches || !items))
      throw new Error('Codex App Server request does not match its owned turn');
    if (!matches) {
      active.invalid = true;
      return bytes;
    }
    active.requestId = id;
    if (capacity) {
      const { input: _input, additionalContext: _additionalContext, ...originalParams } = params ?? {};
      if (
        !isDeepStrictEqual(items, [{ type: 'text', text: capacity.originalPrompt, text_elements: [] }]) ||
        Object.hasOwn(params ?? {}, 'additionalContext')
      )
        capacity.blocked = true;
      else capacity.originalParams = originalParams;
    }
    if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('outbound', record));
    if (!active.inputImagePaths.length || !items) return bytes;
    return Buffer.from(
      JSON.stringify({
        ...record,
        params: {
          ...params,
          input: [...items, ...active.inputImagePaths.map((path) => ({ type: 'localImage', path }))],
        },
      }) + '\n',
    );
  }
  function blockCapacity() {
    if (active?.capacity) active.capacity.blocked = true;
  }
  return {
    begin(
      threadId: string,
      signal: AbortSignal,
      inputImagePaths: readonly string[] = [],
      capacityGrant?: CapacityGrant,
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
        evidence: new CodexErrorEvidence(),
        ...(capacityGrant ? { capacity: { ...capacityGrant } } : {}),
      };
    },
    cancelCapacity: blockCapacity,
    snapshotFailure(invocationId: string) {
      if (!active?.upstreamAccepted || active.invalid || active.signal.aborted) return;
      const diagnostics =
        active.terminalFailure ??
        (active.stdoutClosed && active.completed === undefined
          ? active.evidence.diagnostics('stream disconnected before completion', diagnosticRef, 'classify-only')
          : undefined);
      if (!diagnostics) return;
      return { ...diagnostics, debugRef: { ...diagnostics.debugRef, invocationId } };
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
        onDroppedLine() {
          blockCapacity();
          active?.evidence.reset();
        },
      });
      return {
        ...process,
        endInput() {
          blockCapacity();
          return process.endInput();
        },
        terminate() {
          blockCapacity();
          return process.terminate();
        },
        async write(bytes) {
          const prepared = prepareRequest(bytes);
          if (prepared instanceof Uint8Array) return process.write(prepared);
          return process.write((await prepared)());
        },
        stdout: (async function* () {
          try {
            for await (const bytes of process.stdout) {
              frames.append(decoder.write(Buffer.from(bytes)));
              yield bytes;
            }
            frames.append(decoder.end());
            frames.flush();
            if (active) active.stdoutClosed = true;
          } catch (error) {
            if (active) active.stdoutClosed = true;
            throw error;
          } finally {
            blockCapacity();
          }
        })(),
      };
    },
  };
}
