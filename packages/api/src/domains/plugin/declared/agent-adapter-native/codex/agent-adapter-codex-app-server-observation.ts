import { StringDecoder } from 'node:string_decoder';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { createStderrTail } from '../../../../../utils/stderr-tail.js';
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

/** The observer belongs to one approved App Server process, never a profile or global registry. */
export function createCodexAppServerObservation() {
  let active:
    | {
        threadId: string;
        signal: AbortSignal;
        requestId?: number | string;
        turnId?: string;
        completed?: boolean;
        invalid?: boolean;
        observations: ReturnType<typeof createCodexHostServedModelRegistry>;
      }
    | undefined;
  function observeResponse(line: string) {
    if (!active || active.requestId === undefined || active.invalid || active.signal.aborted) return;
    const record = parseLine(line);
    if (!record) return;
    if (record.id === active.requestId && !record.method) {
      const turn = object(object(record.result)?.turn);
      if (typeof turn?.id === 'string' && turn.id && turn.status !== 'failed') active.turnId = turn.id;
      else active.invalid = true;
      return;
    }
    if (!active.turnId || record.method !== 'turn/completed') return;
    const params = object(record.params);
    const turn = object(params?.turn);
    if (params?.threadId !== active.threadId || turn?.id !== active.turnId) return;
    active.completed ??= turn.status === 'completed';
  }
  function observeRequest(bytes: Uint8Array) {
    if (!active || active.invalid || active.signal.aborted) return;
    const record = parseLine(Buffer.from(bytes).toString('utf8'));
    if (record?.method !== 'turn/start') return;
    const id = record.id;
    if (active.requestId !== undefined || object(record.params)?.threadId !== active.threadId) active.invalid = true;
    else if (typeof id === 'number' || typeof id === 'string') active.requestId = id;
    else active.invalid = true;
  }
  return {
    begin(threadId: string, signal: AbortSignal) {
      if (active) {
        active.invalid = true;
        return;
      }
      active = { threadId, signal, observations: createCodexHostServedModelRegistry() };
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
    wrap(process: AgentAdapterProcess): AgentAdapterProcess {
      const decoder = new StringDecoder();
      const frames = createStderrTail({ maxChars: 1, onLine: observeResponse });
      return {
        ...process,
        write(bytes) {
          observeRequest(bytes);
          return process.write(bytes);
        },
        stdout: (async function* () {
          for await (const bytes of process.stdout) {
            frames.append(decoder.write(Buffer.from(bytes)));
            yield bytes;
          }
          frames.append(decoder.end());
          frames.flush();
        })(),
      };
    },
  };
}
