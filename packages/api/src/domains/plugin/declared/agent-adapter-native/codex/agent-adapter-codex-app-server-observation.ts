import { StringDecoder } from 'node:string_decoder';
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

const diagnosticRef = { command: 'codex app-server', signal: null };
const nativeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/u.test(value);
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
        evidence: CodexErrorEvidence;
        upstreamAccepted?: boolean;
        terminalFailure?: CliDiagnostics;
        stdoutClosed?: boolean;
      }
    | undefined;
  function observeResponse(line: string) {
    if (!active || active.requestId === undefined || active.invalid || active.signal.aborted) return;
    const record = parseLine(line);
    if (!record) {
      active.evidence.reset();
      return;
    }
    if (record.id === active.requestId && record.method === undefined) {
      const turn = object(object(record.result)?.turn);
      if (nativeId(turn?.id) && record.error === undefined && turn.status !== 'failed' && active.turnId === undefined) {
        active.turnId = turn.id;
        active.upstreamAccepted = turn.status === 'inProgress' && Array.isArray(turn.items);
        if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('inbound', record));
      } else active.invalid = true;
      return;
    }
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
      throw new Error('Codex App Server request does not match its owned turn');
    if (!matches) {
      active.invalid = true;
      return bytes;
    }
    active.requestId = id;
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
  return {
    begin(threadId: string, signal: AbortSignal, inputImagePaths: readonly string[] = []) {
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
      };
    },
    resetTurn() {
      if (!active) return;
      active.requestId = undefined;
      active.turnId = undefined;
      active.completed = undefined;
      active.terminalFailure = undefined;
      active.upstreamAccepted = false;
      active.evidence.reset();
      active.observations = createCodexHostServedModelRegistry();
      active.imageEnvelopes = [];
    },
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
          active?.evidence.reset();
        },
      });
      return {
        ...process,
        write(bytes) {
          return process.write(prepareRequest(bytes));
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
          }
        })(),
      };
    },
  };
}
