import { StringDecoder } from 'node:string_decoder';
import type { CliDiagnostics } from '@cat-cafe/shared';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { MAX_IMAGE_FILE_SIZE } from '../../../../../utils/image-storage.js';
import { createStderrTail } from '../../../../../utils/stderr-tail.js';
import { CodexErrorEvidence } from '../../../../cats/services/agents/providers/codex-error-evidence.js';
import { scanAndPublishCodexImages } from '../../../../cats/services/agents/providers/codex-image-scanner.js';
import { codexImageOriginEnvelope } from '../../../../cats/services/agents/providers/codex-native-image-origin.js';
import type { CodexServedModelFacts } from '../../../../cats/services/agents/providers/codex-served-model.js';
import { readAgentServedModelObservation } from '../../agent-adapter/agent-served-model-observation.js';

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
        servedModel?: CodexServedModelFacts;
        imageEnvelopes: unknown[];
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
  function observeRequest(bytes: Uint8Array) {
    const record = parseLine(Buffer.from(bytes).toString('utf8'));
    if (record?.method !== 'turn/start' || !active) return;
    const id = record.id;
    if (
      active.invalid ||
      active.signal.aborted ||
      active.requestId !== undefined ||
      object(record.params)?.threadId !== active.threadId ||
      (typeof id !== 'number' && typeof id !== 'string')
    ) {
      active.invalid = true;
      return;
    }
    active.requestId = id;
    if (codexHome) active.imageEnvelopes.push(codexImageOriginEnvelope('outbound', record));
  }
  return {
    begin(threadId: string, signal: AbortSignal) {
      if (active) {
        active.invalid = true;
        return;
      }
      active = {
        threadId,
        signal,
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
      active.servedModel = undefined;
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
      const observed = readAgentServedModelObservation(line);
      if (observed?.facts.carrier === 'app_server' && observed.nativeSessionId === active.threadId)
        active.servedModel = observed.facts;
    },
    snapshot(): CodexServedModelFacts | undefined {
      if (!active?.completed || active.invalid || active.signal.aborted) return;
      const result = active.servedModel;
      if (result?.eventType !== 'response.failed') return result;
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
          observeRequest(bytes);
          return process.write(bytes);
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
