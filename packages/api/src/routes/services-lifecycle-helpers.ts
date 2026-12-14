import type { FastifyReply, FastifyRequest } from 'fastify';
import { readEmbeddingDeployment, resolveRetainedG0Endpoint } from '../config/embedding/embedding-generation-config.js';
import { clearEnvironmentCache } from '../domains/services/environment-detector.js';
import type { ServiceLifecycleRunner, ServiceLifecycleRunResult } from '../domains/services/service-lifecycle.js';
import { isValidModelId } from '../domains/services/service-lifecycle.js';
import {
  getDefaultServiceModel,
  getServiceManifest,
  MODEL_ENV_VARS,
  PORT_ENV_VARS,
} from '../domains/services/service-manifest.js';
import { isTrustedLocalConsoleRequest } from '../utils/loopback-request.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';

export const DEFAULT_LIFECYCLE_TIMEOUT_MS = 30 * 60 * 1000;
const LIFECYCLE_RUN_SETTLEMENT = Symbol('lifecycleRunSettlement');
const LIFECYCLE_OWNER_ERROR = Symbol('lifecycleOwnerError');

function resolveSessionUserId(request: FastifyRequest): string | null {
  const userId = (request as FastifyRequest & { sessionUserId?: string }).sessionUserId;
  return typeof userId === 'string' && userId.trim() ? userId.trim() : null;
}

function setLifecycleOwnerError(reply: FastifyReply, error: string): void {
  (reply as FastifyReply & { [LIFECYCLE_OWNER_ERROR]?: string })[LIFECYCLE_OWNER_ERROR] = error;
}

export function requireLifecycleOwner(request: FastifyRequest, reply: FastifyReply): string | null {
  const userId = resolveSessionUserId(request);
  if (!userId) {
    reply.status(401);
    setLifecycleOwnerError(reply, 'Authentication required');
    return null;
  }
  // Settings drives service lifecycle through the local page-server proxy on a
  // packaged desktop; only a forwarded remote client falls outside this machine.
  if (!isTrustedLocalConsoleRequest(request) && !process.env.DEFAULT_OWNER_USER_ID?.trim()) {
    reply.status(403);
    setLifecycleOwnerError(
      reply,
      'Service lifecycle access from non-localhost requires DEFAULT_OWNER_USER_ID to be configured',
    );
    return null;
  }
  const gateResult = resolveOwnerGate(userId);
  if (gateResult) {
    reply.status(gateResult.status);
    setLifecycleOwnerError(reply, gateResult.error);
    return null;
  }
  return userId;
}

export function lifecycleOwnerError(reply: FastifyReply): { error: string } {
  const storedError = (reply as FastifyReply & { [LIFECYCLE_OWNER_ERROR]?: string })[LIFECYCLE_OWNER_ERROR];
  if (storedError) return { error: storedError };
  if (reply.statusCode === 401) return { error: 'Authentication required' };
  return {
    error: 'Service lifecycle writes can only be performed by the configured owner',
  };
}

export function buildLifecycleEnv(
  baseEnv: NodeJS.ProcessEnv,
  serviceId: string,
  model: unknown,
  port?: unknown,
): { ok: true; env: NodeJS.ProcessEnv } | { ok: false; error: string } {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (serviceId === 'embedding-model') {
    try {
      const retained = resolveRetainedG0Endpoint(readEmbeddingDeployment(), env);
      if (retained) env.EMBED_G0_URL = retained;
    } catch {
      return { ok: false, error: 'Invalid retained G0 loopback endpoint' };
    }
  }
  if (serviceId === 'mlx-tts' && model == null && !env.TTS_MODEL?.trim()) {
    const service = getServiceManifest(serviceId);
    if (service) model = getDefaultServiceModel(service);
  }
  if (typeof model === 'string' && model.length > 0) {
    if (!isValidModelId(model)) return { ok: false, error: 'Invalid model ID format (expected: org/model-name)' };
    const envKey = MODEL_ENV_VARS[serviceId];
    if (envKey) env[envKey] = model;
  } else if (model != null) {
    return { ok: false, error: 'Invalid model ID format (expected: org/model-name)' };
  }
  // Port: optional, must be a finite integer in [1, 65535]. Inject into the
  // service-specific *_PORT env so the install/server scripts pick it up.
  // Codex P2 3266405019 — without this, the modal could submit a custom
  // port but the install/start would silently use the default/env port.
  if (port !== undefined && port !== null) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'Invalid port (expected integer 1-65535)' };
    }
    const portKey = PORT_ENV_VARS[serviceId];
    if (portKey) env[portKey] = String(port);
  }
  return { ok: true, env };
}

export async function runWithTimeout(
  runner: ServiceLifecycleRunner,
  input: Parameters<ServiceLifecycleRunner>[0],
): Promise<ServiceLifecycleRunResult> {
  // The outer timer covers injected or custom runners; execFile.timeout still kills real child processes.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let runnerSettled = false;
  const changesEnvironment = input.action === 'install' || input.action === 'uninstall';
  if (changesEnvironment) clearEnvironmentCache();
  const runnerPromise = Promise.resolve()
    .then(() => runner(input))
    .catch((): ServiceLifecycleRunResult => ({ code: null, output: '', runnerError: true }))
    .finally(() => {
      runnerSettled = true;
      if (changesEnvironment) clearEnvironmentCache();
    });
  const settlement = runnerPromise.then(
    () => undefined,
    () => undefined,
  );
  try {
    const timeoutResult = new Promise<ServiceLifecycleRunResult>((resolve) => {
      timeout = setTimeout(() => resolve({ code: null, timedOut: true, output: '' }), input.timeoutMs);
    });
    const result = await Promise.race([runnerPromise, timeoutResult]);
    if (result.timedOut && !runnerSettled) {
      Object.defineProperty(result, LIFECYCLE_RUN_SETTLEMENT, {
        value: settlement,
        enumerable: false,
      });
    }
    return result;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function getLifecycleRunSettlement(result: ServiceLifecycleRunResult): Promise<unknown> | undefined {
  return (result as ServiceLifecycleRunResult & { [LIFECYCLE_RUN_SETTLEMENT]?: Promise<unknown> })[
    LIFECYCLE_RUN_SETTLEMENT
  ];
}

export function lifecycleFailureStatus(error: string): number {
  if (error.includes('timed out')) return 408;
  if (error.includes('not found')) return 400;
  if (error.includes('runner failed')) return 502;
  return 422;
}
