import { execFile } from 'node:child_process';
import { macProcessEnvironmentCommand } from '#process-environment-snapshot';
import { isLoopbackHost } from './host-readings.js';

/**
 * F325: what one of the API's own children says about itself in its environment. Every carrier starts
 * a turn's processes with that turn's `CAT_CAFE_INVOCATION_ID` (the callback identity), and everything
 * a process starts inherits it, so the marker names the turn the whole tree was started for. A cat
 * whose account points at a model gateway on this machine (Devin's magpie on 127.0.0.1:3425) sends
 * its requests there, and the gateway forwards them out.
 */
export interface ProcessMarkers {
  /** The turn this process was started for. */
  invocationId?: string;
  /** Loopback ports of the process's model endpoint; Clowder AI's own API is never one. */
  gatewayPorts: number[];
}

const INVOCATION_KEY = 'CAT_CAFE_INVOCATION_ID';
const API_URL_KEY = 'CAT_CAFE_API_URL';
/**
 * Set by a carrier that hands the CLI its model endpoint some other way than these variables (Codex
 * turns `OPENAI_BASE_URL` into `--config model_providers.custom.base_url` and deletes it), so the
 * endpoint the process really uses stays readable here.
 */
export const MODEL_ENDPOINT_ENV = 'CAT_CAFE_MODEL_ENDPOINT';
const MODEL_ENDPOINT_KEYS = [MODEL_ENDPOINT_ENV, 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'];
/** Only these keys come back from the environment read; everything else stays in the worker. */
export const PROCESS_MARKER_KEYS = [INVOCATION_KEY, API_URL_KEY, ...MODEL_ENDPOINT_KEYS];
const MARKER_READ_TIMEOUT_MS = 2_000;
const DEFAULT_PORT: Record<string, number> = { 'http:': 80, 'https:': 443 };

/** Markers from `KEY=value` words; the environment follows the arguments, so the last one wins. */
export function parseProcessMarkers(text: string): ProcessMarkers {
  const values = new Map<string, string>();
  for (const word of text.split(/\s+/)) {
    const at = word.indexOf('=');
    const key = word.slice(0, at);
    if (at > 0 && PROCESS_MARKER_KEYS.includes(key)) values.set(key, word.slice(at + 1));
  }
  const apiPort = loopbackPortOf(values.get(API_URL_KEY));
  const gatewayPorts = new Set<number>();
  for (const key of MODEL_ENDPOINT_KEYS) {
    const port = loopbackPortOf(values.get(key));
    if (port !== undefined && port !== apiPort) gatewayPorts.add(port);
  }
  const invocationId = values.get(INVOCATION_KEY);
  return { ...(invocationId ? { invocationId } : {}), gatewayPorts: [...gatewayPorts] };
}

function loopbackPortOf(url: string | undefined): number | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!isLoopbackHost(parsed.hostname)) return undefined;
    return parsed.port ? Number(parsed.port) : DEFAULT_PORT[parsed.protocol];
  } catch {
    return undefined;
  }
}

/**
 * Markers of `pids`, read through the process-environment worker so only the keys above leave it; null
 * when the read failed this time. A process missing from the result has exited.
 */
export function readProcessMarkers(pids: readonly number[]): Promise<Map<number, ProcessMarkers> | null> {
  if (pids.length === 0) return Promise.resolve(new Map());
  if (process.platform !== 'darwin') return Promise.resolve(null);
  const command = macProcessEnvironmentCommand({ pids, markers: [], retainEnvironmentKeys: PROCESS_MARKER_KEYS });
  return new Promise((resolve) => {
    execFile(
      command.file,
      command.args,
      { encoding: 'utf8', timeout: MARKER_READ_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const markers = new Map<number, ProcessMarkers>();
        for (const line of stdout.split('\n')) {
          const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1]);
          if (pid > 0) markers.set(pid, parseProcessMarkers(line));
        }
        resolve(markers);
      },
    );
  });
}
