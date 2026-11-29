import {
  parseServicePort,
  resolveConfiguredServiceEndpoint,
  TTS_ENDPOINT,
} from '../../../runtime/services/service-config-core.mjs';
import { maskUrlCredentials } from '../../config/env-registry.js';

export { parseServicePort } from '../../../runtime/services/service-config-core.mjs';

import { getServiceConfig } from './service-config.js';

export type ServiceLifecycleStateAction = 'install' | 'start' | 'stop' | 'uninstall' | 'toggle';
export type ServiceStatus =
  | 'healthy'
  | 'unhealthy'
  | 'not_configured'
  | 'installing'
  | 'starting'
  | 'stopping'
  | 'uninstalling';

export interface ServiceManifest {
  id: string;
  name: string;
  description: string;
  category: 'voice' | 'memory' | 'audio';
  type?: 'python' | 'node' | 'binary';
  port?: number;
  features: string[];
  envVars: string[];
  endpointEnvVars: string[];
  portFallback?: {
    envVar: string;
    host: string;
  };
  defaultEndpoint: string | null;
  healthPath: '/health' | '/status';
  /**
   * Optional deep health check path for synthesis-capable services.
   * When set, lifecycle startService probes this AFTER shallow health passes
   * to detect zombie processes (HTTP alive but inference pipeline broken).
   * Must return 200 when synthesis works, 503 when degraded.
   */
  deepHealthPath?: string;
  /** Timeout in ms for deep health probe (default 20000). Must be much longer
   *  than the standard 1500ms health timeout because synthesis probes are slow. */
  deepHealthTimeoutMs?: number;
  /** Optional health-payload identity contract. A 2xx response is not enough
   *  when one service id can dispatch multiple model/backend implementations. */
  healthIdentity?: 'asr-model-backend' | 'tts-stream-route-v1';
  prerequisites?: {
    runtime?: string;
    venvPath?: string;
    packages?: string[];
    models?: {
      name: string;
      size: string;
      autoDownload: boolean;
      isDefault?: boolean;
      description?: string;
    }[];
    estimatedMinutes?: number;
  };
  scripts?: {
    install?: string;
    start?: string;
    uninstall?: string;
    /** Additional Python scripts this service may launch at runtime.
     *  Used for multi-backend services where the start script dispatches
     *  to different API scripts based on the selected model (#863). */
    additionalRuntimeScripts?: string[];
  };
}

export interface ServiceHealthResult {
  ok: boolean;
  status?: number;
  error?: string | null;
  details?: Record<string, unknown>;
}

export interface ServiceConfig {
  installed?: boolean;
  enabled: boolean;
  selectedModel?: string;
  port?: number;
}

export interface ServiceState {
  id: string;
  name: string;
  description: string;
  category: 'voice' | 'memory' | 'audio';
  features: string[];
  envVars: string[];
  endpointEnvVars: string[];
  portFallback?: {
    envVar: string;
    host: string;
  };
  defaultEndpoint: string | null;
  healthPath: '/health' | '/status';
  endpoint: string | null;
  configured: boolean;
  status: ServiceStatus;
  httpStatus: number | null;
  error: string | null;
  installed: boolean;
  enabled: boolean;
  selectedModel?: string;
  // Persisted port (from services.json); the reconfigure modal needs this
  // to pre-fill the port input. endpoint already encodes the port in its
  // URL, but parsing strings client-side just to recover an int we already
  // have is fragile under masked endpoints and portFallback hosts.
  port?: number;
  installable: boolean;
  prerequisites?: Omit<NonNullable<ServiceManifest['prerequisites']>, 'venvPath'>;
}

export const MODEL_ENV_VARS: Record<string, string> = {
  'whisper-stt': 'WHISPER_MODEL',
  'mlx-tts': 'TTS_MODEL',
  'embedding-model': 'EMBED_MODEL',
  'llm-postprocess': 'LLM_POSTPROCESS_MODEL',
};

/** Env var each server script reads to bind its listening port. */
export const PORT_ENV_VARS: Record<string, string> = {
  'whisper-stt': 'WHISPER_PORT',
  'mlx-tts': TTS_ENDPOINT.portEnvKey,
  'embedding-model': 'EMBED_PORT',
  'llm-postprocess': 'LLM_POSTPROCESS_PORT',
  'audio-capture': 'AUDIO_SERVICE_PORT',
};

export const LEGACY_SERVICE_ENABLED_ENV_VARS: Record<string, string> = {
  'whisper-stt': 'ASR_ENABLED',
  'mlx-tts': 'TTS_ENABLED',
  'embedding-model': 'EMBED_ENABLED',
  'llm-postprocess': 'LLM_POSTPROCESS_ENABLED',
  'audio-capture': 'AUDIO_SERVICE_ENABLED',
};

export const API_SERVICE_ENABLED_ENV_VARS: Record<string, string> = {
  'whisper-stt': 'CAT_CAFE_SERVICE_ASR_ENABLED',
  'mlx-tts': 'CAT_CAFE_SERVICE_TTS_ENABLED',
  'embedding-model': 'CAT_CAFE_SERVICE_EMBED_ENABLED',
  'llm-postprocess': 'CAT_CAFE_SERVICE_LLM_POSTPROCESS_ENABLED',
  'audio-capture': 'CAT_CAFE_SERVICE_AUDIO_ENABLED',
};

/**
 * Env var fallbacks for merged services (#863). When checking whether a
 * service should auto-start via legacy env bridge, also check the old
 * service's env vars. Keys are current service IDs.
 */
const LEGACY_ENV_FALLBACKS: Record<
  string,
  {
    enabled?: string[];
    apiEnabled?: string[];
    model?: string[];
    /** Default model when activation came from this legacy service's env vars
     *  but no model env was set.  Without this the manifest default (which may
     *  be a different backend) would silently replace the old service's model. */
    defaultModel?: string;
  }
> = {
  'whisper-stt': {
    enabled: ['QWEN3_ASR_ENABLED'],
    apiEnabled: ['CAT_CAFE_SERVICE_QWEN3_ASR_ENABLED'],
    model: ['QWEN3_ASR_MODEL'],
    defaultModel: 'mlx-community/Qwen3-ASR-1.7B-8bit',
  },
};

type ServiceModel = NonNullable<NonNullable<ServiceManifest['prerequisites']>['models']>[number];

function serviceModel(name: string, size: string, description: string, isDefault = false): ServiceModel {
  const model: ServiceModel = { name, size, autoDownload: true, description };
  if (isDefault) model.isDefault = true;
  return model;
}

export const SERVICE_MANIFESTS: readonly ServiceManifest[] = [
  {
    id: 'whisper-stt',
    name: 'Speech Recognition',
    description: 'Local speech-to-text endpoint (Qwen3-ASR / Whisper)',
    category: 'voice',
    type: 'python',
    port: 9876,
    features: ['voice-input', 'connector-stt'],
    envVars: ['WHISPER_URL', 'NEXT_PUBLIC_WHISPER_URL'],
    endpointEnvVars: ['WHISPER_URL', 'NEXT_PUBLIC_WHISPER_URL'],
    defaultEndpoint: 'http://localhost:9876',
    healthPath: '/health',
    deepHealthPath: '/health/deep',
    deepHealthTimeoutMs: 60_000,
    healthIdentity: 'asr-model-backend',
    prerequisites: {
      runtime: 'python3.10+',
      venvPath: '~/.cat-cafe/whisper-venv',
      packages: ['mlx-whisper', 'fastapi', 'uvicorn'],
      models: [
        serviceModel('mlx-community/Qwen3-ASR-1.7B-8bit', '~2.5GB', 'Qwen3 ASR (MLX, recommended)'),
        serviceModel('mlx-community/Qwen3-ASR-1.7B-4bit', '~1.5GB', 'Qwen3 ASR 4bit (lower memory)'),
        // Manifest default must be cross-platform for deriveLegacyServiceConfig
        // fallback; Qwen3-ASR is MLX-only.  YAML matrix recommends Qwen3 on
        // macOS arm64; this static default only matters for legacy env bridge.
        serviceModel('mlx-community/whisper-large-v3-turbo', '~1.5GB', 'Whisper turbo (MLX, fast)', true),
        serviceModel('mlx-community/whisper-large-v3-mlx', '~3GB', 'Whisper highest quality'),
        serviceModel('mlx-community/whisper-small-mlx', '~500MB', 'Whisper small (low memory)'),
      ],
      estimatedMinutes: 5,
    },
    scripts: {
      install: 'scripts/services/whisper-install.sh',
      start: 'scripts/services/whisper-server.sh',
      uninstall: 'scripts/services/whisper-uninstall.sh',
      // Legacy process recognition (#863): old qwen3-asr sidecar ran
      // qwen3-asr-api.py on the same port.  Including it here lets
      // lifecycle management detect and stop the old process after upgrade.
      additionalRuntimeScripts: ['scripts/services/qwen3-asr-api.py'],
    },
  },
  {
    id: TTS_ENDPOINT.id,
    name: 'MLX TTS',
    description: 'Local text-to-speech endpoint',
    category: 'voice',
    type: 'python',
    port: TTS_ENDPOINT.port,
    features: ['voice-output', 'voice-companion'],
    envVars: ['TTS_URL'],
    endpointEnvVars: [...TTS_ENDPOINT.endpointEnvVars],
    defaultEndpoint: TTS_ENDPOINT.defaultEndpoint,
    healthPath: '/health',
    deepHealthPath: '/health/deep',
    healthIdentity: 'tts-stream-route-v1',
    prerequisites: {
      runtime: 'python3.10+',
      venvPath: '~/.cat-cafe/tts-venv',
      packages: ['mlx-audio', 'fastapi', 'uvicorn'],
      models: [serviceModel('mlx-community/Kokoro-82M-bf16', '~160MB', 'Lightweight local speech synthesis', true)],
      estimatedMinutes: 3,
    },
    scripts: {
      install: 'scripts/services/tts-install.sh',
      start: 'scripts/services/tts-server.sh',
      uninstall: 'scripts/services/tts-uninstall.sh',
    },
  },
  {
    id: 'embedding-model',
    name: 'Embedding Model',
    description: 'Semantic memory embedding endpoint',
    category: 'memory',
    type: 'python',
    port: 9880,
    features: ['memory-semantic-search'],
    envVars: ['EMBED_URL', 'EMBED_PORT', 'EMBED_G0_URL'],
    endpointEnvVars: ['EMBED_URL'],
    portFallback: { envVar: 'EMBED_PORT', host: 'http://127.0.0.1' },
    defaultEndpoint: 'http://127.0.0.1:9880',
    healthPath: '/health',
    prerequisites: {
      runtime: 'python3.10+',
      venvPath: '~/.cat-cafe/embed-venv',
      packages: ['sentence-transformers', 'fastapi', 'uvicorn'],
      models: [
        serviceModel(
          'mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ',
          '~400MB',
          'Lightweight semantic embedding model',
          true,
        ),
      ],
      estimatedMinutes: 3,
    },
    scripts: {
      install: 'scripts/services/embed-install.sh',
      start: 'scripts/services/embed-server.sh',
      uninstall: 'scripts/services/embed-uninstall.sh',
    },
  },
  {
    id: 'llm-postprocess',
    name: 'LLM Postprocess',
    description: 'Voice post-processing endpoint',
    category: 'voice',
    type: 'python',
    port: 9878,
    features: ['voice-postprocess'],
    envVars: ['NEXT_PUBLIC_LLM_POSTPROCESS_URL'],
    endpointEnvVars: ['NEXT_PUBLIC_LLM_POSTPROCESS_URL'],
    defaultEndpoint: 'http://localhost:9878',
    healthPath: '/health',
    prerequisites: {
      runtime: 'python3.10+',
      venvPath: '~/.cat-cafe/llm-venv',
      packages: ['mlx-vlm', 'fastapi', 'uvicorn', 'pydantic'],
      models: [
        serviceModel(
          'mlx-community/Qwen3.5-35B-A3B-4bit',
          '~20GB',
          'High-quality correction, large-memory machines recommended',
          true,
        ),
        serviceModel('mlx-community/Qwen2.5-7B-Instruct-4bit', '~4GB', 'Lightweight correction model'),
        serviceModel('mlx-community/Qwen2.5-14B-Instruct-4bit', '~8GB', 'Balanced correction model'),
      ],
      estimatedMinutes: 30,
    },
    scripts: {
      install: 'scripts/services/llm-postprocess-install.sh',
      start: 'scripts/services/llm-postprocess-server.sh',
      uninstall: 'scripts/services/llm-postprocess-uninstall.sh',
    },
  },
  {
    id: 'audio-capture',
    name: 'Audio Capture',
    description: 'Meeting audio capture and transcript endpoint',
    category: 'audio',
    type: 'python',
    port: 9881,
    features: ['meeting-copilot', 'live-transcript'],
    envVars: ['AUDIO_SERVICE_URL'],
    endpointEnvVars: ['AUDIO_SERVICE_URL'],
    defaultEndpoint: 'http://127.0.0.1:9881',
    healthPath: '/status',
    deepHealthPath: '/health/deep',
    prerequisites: {
      runtime: 'python3.10+',
      venvPath: '~/.cat-cafe/audio-capture-venv',
      packages: [
        'aiohttp',
        'sounddevice',
        'numpy',
        'torch',
        'torchaudio',
        'soundfile',
        'scikit-learn',
        'modelscope[framework]',
      ],
      models: [
        serviceModel(
          'iic/speech_campplus_sv_zh-cn_16k-common',
          '~30MB',
          'CAM++ speaker embedding for enrolled voices and session-local Speaker N separation',
          true,
        ),
      ],
      estimatedMinutes: 10,
    },
    scripts: {
      install: 'scripts/services/audio-capture-install.sh',
      start: 'scripts/services/audio-capture-server.sh',
      uninstall: 'scripts/services/audio-capture-uninstall.sh',
    },
  },
];

export type FetchServiceHealth = (url: string, service: ServiceManifest) => Promise<ServiceHealthResult>;

export function getServiceManifest(id: string): ServiceManifest | null {
  for (const service of SERVICE_MANIFESTS) {
    if (service.id === id) return service;
  }
  return null;
}

function parseEnabledEnv(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
  return null;
}

export function getDefaultServiceModel(service: ServiceManifest): string | undefined {
  const models = service.prerequisites?.models;
  return (models?.find((model) => model.isDefault) ?? models?.[0])?.name;
}

export function deriveLegacyServiceConfig(
  service: ServiceManifest,
  env: NodeJS.ProcessEnv = process.env,
): ServiceConfig | undefined {
  const apiKey = API_SERVICE_ENABLED_ENV_VARS[service.id];
  const legacyKey = LEGACY_SERVICE_ENABLED_ENV_VARS[service.id];
  const apiEnabled = parseEnabledEnv(apiKey ? env[apiKey] : undefined);
  // start-dev/start-windows set CAT_CAFE_SERVICE_* only for explicit .env
  // legacy flags. When a profile is active, ignore raw *_ENABLED values so
  // profile defaults do not unexpectedly auto-start ML sidecars.
  const legacyEnabled =
    apiEnabled ?? (env.CAT_CAFE_PROFILE ? null : parseEnabledEnv(legacyKey ? env[legacyKey] : undefined));

  // Check fallback env vars from merged services (#863).  A user who had
  // QWEN3_ASR_ENABLED=true should auto-start whisper-stt after upgrade.
  // Only consult fallbacks when the primary flag is *unset* (null).  An
  // explicit disable (ASR_ENABLED=0) must not be overridden by a stale
  // legacy enable flag.
  const fallbacks = LEGACY_ENV_FALLBACKS[service.id];
  let fallbackEnabled: boolean | null = null;
  if (legacyEnabled == null && fallbacks) {
    for (const key of fallbacks.apiEnabled ?? []) {
      fallbackEnabled = parseEnabledEnv(env[key]);
      if (fallbackEnabled != null) break;
    }
    if (fallbackEnabled == null && !env.CAT_CAFE_PROFILE) {
      for (const key of fallbacks.enabled ?? []) {
        fallbackEnabled = parseEnabledEnv(env[key]);
        if (fallbackEnabled != null) break;
      }
    }
  }

  if (legacyEnabled !== true && fallbackEnabled !== true) return undefined;

  const config: ServiceConfig = { installed: true, enabled: true };
  const modelKey = MODEL_ENV_VARS[service.id];
  let model = modelKey ? env[modelKey]?.trim() : undefined;
  // If primary model env is unset, check legacy fallback model env vars.
  if (!model && fallbacks) {
    for (const key of fallbacks.model ?? []) {
      model = env[key]?.trim();
      if (model) break;
    }
  }
  if (model) {
    config.selectedModel = model;
  } else if (fallbackEnabled === true && fallbacks?.defaultModel) {
    // Activation came from legacy merged-service env vars (e.g. QWEN3_ASR_ENABLED)
    // but no model env was set.  Use the old service's implicit default so users
    // aren't silently migrated to a different backend.
    config.selectedModel = fallbacks.defaultModel;
  } else if (service.id !== 'mlx-tts') {
    // Fall back to manifest's recommended default model so that legacy
    // env bridge users (ENABLED=1 without MODEL) get a working service
    // instead of a "MODEL required" startup failure.  The manifest's
    // isDefault model is the single source of truth for defaults (see
    // b29c04d05 — hardcoded script defaults were removed intentionally).
    // TTS keeps unknown identity for existing listeners; buildLifecycleEnv
    // applies its default only when a new process actually needs launching.
    const defaultModel = getDefaultServiceModel(service);
    if (defaultModel) config.selectedModel = defaultModel;
  }
  const portKey = PORT_ENV_VARS[service.id];
  const port = parseServicePort(portKey ? env[portKey]?.trim() : undefined);
  if (port) config.port = port;
  return config;
}

/** Both Alpha and nonzero-offset worktree launchers reserve the shared sidecars for the runtime. */
export function isSidecarIsolatedWorktree(env: NodeJS.ProcessEnv): boolean {
  return env.CAT_CAFE_DEPLOYMENT_ID === 'alpha' || (env.WORKTREE_PORT_OFFSET || '0') !== '0';
}

export function resolveEffectiveServiceConfig(
  service: ServiceManifest,
  config: ServiceConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ServiceConfig | undefined {
  if (service.id === 'embedding-model' && isSidecarIsolatedWorktree(env)) return { enabled: false, installed: false };
  const legacy = deriveLegacyServiceConfig(service, env);
  // F195 historically used QWEN3_ASR_* before qwen3-asr and Whisper were
  // unified under whisper-stt. An explicit active Qwen contract is stronger
  // than stale persisted model identity left by a previous backend switch.
  // Primary ASR_ENABLED/WHISPER_MODEL still wins inside deriveLegacyServiceConfig.
  if (
    config &&
    service.id === 'whisper-stt' &&
    legacy?.selectedModel?.includes('Qwen3-ASR') &&
    config.selectedModel !== legacy.selectedModel
  ) {
    return { ...config, enabled: legacy.enabled, selectedModel: legacy.selectedModel };
  }
  const effective = config === undefined ? legacy : config;
  if (effective === undefined) return undefined;
  if (effective.selectedModel?.trim()) return effective;
  if (service.id === 'mlx-tts') {
    const model = env.TTS_MODEL?.trim();
    // No selection means unknown for an existing listener. The launch helper
    // applies the manifest default only when starting a new process.
    return model ? { ...effective, selectedModel: model } : effective;
  }

  // Older services.json rows predate explicit model selection. Start scripts
  // now require their MODEL env, so project the manifest default into the
  // effective config instead of repeatedly launching a guaranteed failure.
  const defaultModel = getDefaultServiceModel(service);
  return defaultModel ? { ...effective, selectedModel: defaultModel } : effective;
}

export function resolveServiceEndpoint(
  service: ServiceManifest,
  env: NodeJS.ProcessEnv = process.env,
  config: ServiceConfig | undefined = getServiceConfig(service.id),
): string | null {
  if (service.id === 'embedding-model' && isSidecarIsolatedWorktree(env)) return null;
  return resolveConfiguredServiceEndpoint(service, env, config, PORT_ENV_VARS[service.id]);
}

function buildClientServiceManifest(service: ServiceManifest) {
  return {
    id: service.id,
    name: service.name,
    description: service.description,
    category: service.category,
    features: service.features,
    envVars: service.envVars,
    endpointEnvVars: service.endpointEnvVars,
    portFallback: service.portFallback,
    defaultEndpoint: service.defaultEndpoint,
    healthPath: service.healthPath,
  };
}

export function maskServiceEndpoint(endpoint: string | null): string | null {
  return endpoint ? maskUrlCredentials(endpoint) : null;
}

export function resolveServiceHealthUrl(service: ServiceManifest, endpoint: string): string {
  try {
    const url = new URL(endpoint);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = basePath.endsWith(service.healthPath) ? basePath : `${basePath}${service.healthPath}`;
    url.hash = '';
    return url.toString();
  } catch {
    const baseEndpoint = endpoint.replace(/\/+$/, '');
    return baseEndpoint.endsWith(service.healthPath) ? baseEndpoint : `${baseEndpoint}${service.healthPath}`;
  }
}

// Endpoint map returned by `/api/services/endpoints`. By default the
// returned URLs are credential-masked so they are safe for display surfaces
// (status panels, audit logs). Callers that need to actually issue a request
// against the endpoint must pass `{ mask: false }` so URL auth (e.g.
// `https://user:pass@host`) survives intact — otherwise the masked
// `***@host` value will be sent to the wire and the request will fail even
// though the configured upstream is healthy (codex P2 2026-05-26).
export function resolveServiceEndpointMap(
  env: NodeJS.ProcessEnv = process.env,
  getConfig: (id: string) => ServiceConfig | undefined = getServiceConfig,
  options: { mask?: boolean } = {},
): Record<string, string | null> {
  const mask = options.mask !== false;
  return Object.fromEntries(
    SERVICE_MANIFESTS.map((service) => {
      const endpoint = resolveServiceEndpoint(service, env, getConfig(service.id));
      return [service.id, mask ? maskServiceEndpoint(endpoint) : endpoint];
    }),
  );
}

export async function fetchServiceHealth(
  url: string,
  service?: ServiceManifest,
  transport: typeof fetch = fetch,
): Promise<ServiceHealthResult> {
  // Deep health probes (synthesis dry-run, embedding trial, etc.) are much
  // slower than a simple HTTP /health ping.  Use the per-service timeout when
  // the URL targets a deep-health endpoint; otherwise keep the fast 1500ms
  // default for shallow probes.  (Codex P1 — PR #2122)
  const isDeepProbe = !!(service?.deepHealthPath && url.includes(service.deepHealthPath));
  const timeoutMs = isDeepProbe ? (service?.deepHealthTimeoutMs ?? 20_000) : 1500;
  try {
    const response = await transport(url, { signal: AbortSignal.timeout(timeoutMs) });
    let details: Record<string, unknown> | undefined;
    try {
      const payload: unknown = await response.json();
      if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
        details = payload as Record<string, unknown>;
      }
    } catch {
      // A malformed health response remains represented by ok/status below;
      // identity-bound services fail closed when details are absent.
    }
    return {
      ok: response.ok,
      status: response.status,
      error: response.ok ? null : `HTTP ${response.status}`,
      ...(details ? { details } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Service health check failed',
    };
  }
}

function expectedAsrBackend(model: string): 'mlx-audio' | 'mlx-whisper' | 'faster-whisper' {
  if (model.includes('Qwen3-ASR')) return 'mlx-audio';
  if (model.startsWith('mlx-community/whisper-')) return 'mlx-whisper';
  return 'faster-whisper';
}

function logSafeIdentity(value: string): string {
  return JSON.stringify(value.slice(0, 200));
}

export function serviceHealthIdentityMatches(
  service: ServiceManifest,
  config: ServiceConfig | undefined,
  health: ServiceHealthResult,
  expectedAsrSource?: string,
): { matches: boolean; reason?: string } {
  if (!service.healthIdentity) return { matches: true };
  if (service.healthIdentity === 'tts-stream-route-v1') {
    return ttsHealthIdentityMatches(config, health);
  }
  const desiredModel = config?.selectedModel?.trim();
  if (!desiredModel) return { matches: false, reason: 'desired model is not configured' };
  const liveModel = health.details?.model;
  const liveBackend = health.details?.backend;
  if (typeof liveModel !== 'string' || typeof liveBackend !== 'string') {
    return { matches: false, reason: 'health response omitted model/backend identity' };
  }
  const desiredBackend = expectedAsrBackend(desiredModel);
  if (liveModel !== desiredModel || liveBackend !== desiredBackend) {
    return {
      matches: false,
      reason:
        `desired model=${logSafeIdentity(desiredModel)} backend=${logSafeIdentity(desiredBackend)}; ` +
        `live model=${logSafeIdentity(liveModel)} backend=${logSafeIdentity(liveBackend)}`,
    };
  }
  const liveAsrSource = health.details?.asr_source_sha256;
  if (expectedAsrSource && liveAsrSource !== expectedAsrSource) {
    return {
      matches: false,
      reason: liveAsrSource
        ? 'ASR code fingerprint differs from this checkout'
        : 'ASR did not report a code fingerprint for this checkout',
    };
  }
  return { matches: true };
}

function ttsHealthIdentityMatches(
  config: ServiceConfig | undefined,
  health: ServiceHealthResult,
): { matches: boolean; reason?: string } {
  const capabilities = health.details?.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.includes('speech-stream-route-v1')) {
    return { matches: false, reason: 'health response omitted speech-stream-route-v1 capability' };
  }
  const desiredModel = config?.selectedModel?.trim();
  if (!desiredModel) return { matches: true };
  const backend = expectedTtsBackend(desiredModel);
  if (health.details?.backend != null && health.details.backend !== backend) {
    return { matches: false, reason: `TTS is not running selected backend=${logSafeIdentity(backend)}` };
  }
  if (backend === 'edge-tts' || backend === 'sapi') {
    return { matches: health.details?.backend === backend, reason: 'TTS model-less backend identity required' };
  }
  if (health.details?.model !== normalizeTtsModelId(desiredModel)) {
    return { matches: false, reason: `TTS is not running selected model=${logSafeIdentity(desiredModel)}` };
  }
  return { matches: true };
}

function expectedTtsBackend(model: string): string {
  if (model === 'edge-tts' || model === 'sapi') return model;
  if (model === 'piper' || /^(zh_CN|en_US|en_GB)-/.test(model)) return 'piper';
  return model === 'mlx-audio' || model.startsWith('mlx-community/Kokoro-') ? 'mlx-audio' : 'qwen3-clone';
}

/** The wrapper accepts this legacy provider token but loads a concrete checkpoint. */
export function normalizeTtsModelId(model = 'qwen3-clone'): string {
  if (model === 'qwen3-clone') return 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16';
  if (model === 'mlx-audio') return 'mlx-community/Kokoro-82M-bf16';
  return model === 'piper' ? 'zh_CN-huayan-medium' : model;
}

export async function resolveServiceState(
  service: ServiceManifest,
  options: {
    env?: NodeJS.ProcessEnv;
    fetchHealth?: FetchServiceHealth;
    config?: ServiceConfig;
    lifecycleAction?: ServiceLifecycleStateAction | null;
  } = {},
): Promise<ServiceState> {
  const configExists = options.config !== undefined;
  const config = options.config ?? { enabled: false };
  const installable = !!service.scripts?.install;
  const installed =
    config.installed ??
    (installable
      ? configExists && (config.enabled || (config.selectedModel === undefined && config.port === undefined))
      : true);
  const enabled = config.enabled;
  const endpoint = resolveServiceEndpoint(service, options.env, options.config);
  const selectedModel =
    typeof config.selectedModel === 'string' && config.selectedModel.trim().length > 0
      ? config.selectedModel
      : undefined;
  const persistedPort =
    typeof config.port === 'number' && config.port > 0 && config.port <= 65535 ? config.port : undefined;
  const clientPrerequisites = service.prerequisites
    ? { prerequisites: (({ venvPath: _, ...r }) => r)(service.prerequisites) }
    : {};
  const lifecycleStatus: Partial<Record<ServiceLifecycleStateAction, ServiceStatus>> = {
    install: 'installing',
    start: 'starting',
    stop: 'stopping',
    uninstall: 'uninstalling',
  };
  const activeLifecycleStatus = options.lifecycleAction ? lifecycleStatus[options.lifecycleAction] : undefined;
  if (activeLifecycleStatus) {
    return {
      ...buildClientServiceManifest(service),
      endpoint: endpoint ? maskServiceEndpoint(endpoint) : null,
      configured: !!endpoint,
      status: activeLifecycleStatus,
      httpStatus: null,
      error: null,
      installed:
        options.lifecycleAction === 'start'
          ? true
          : options.lifecycleAction === 'install'
            ? Boolean(config.installed)
            : installed,
      enabled:
        options.lifecycleAction === 'start'
          ? true
          : options.lifecycleAction === 'stop' || options.lifecycleAction === 'uninstall'
            ? false
            : enabled,
      ...(selectedModel ? { selectedModel } : {}),
      ...(persistedPort ? { port: persistedPort } : {}),
      installable,
      ...clientPrerequisites,
    };
  }
  if (!endpoint) {
    return {
      ...buildClientServiceManifest(service),
      endpoint: null,
      configured: false,
      status: 'not_configured',
      httpStatus: null,
      error: null,
      installed,
      enabled,
      ...(selectedModel ? { selectedModel } : {}),
      ...(persistedPort ? { port: persistedPort } : {}),
      installable,
      ...clientPrerequisites,
    };
  }

  if (installable && !(installed && enabled)) {
    return {
      ...buildClientServiceManifest(service),
      endpoint: maskServiceEndpoint(endpoint),
      configured: true,
      status: 'not_configured',
      httpStatus: null,
      error: null,
      installed,
      enabled,
      ...(selectedModel ? { selectedModel } : {}),
      ...(persistedPort ? { port: persistedPort } : {}),
      installable,
      ...clientPrerequisites,
    };
  }

  const healthProbe = options.fetchHealth ?? fetchServiceHealth;
  const health = await healthProbe(resolveServiceHealthUrl(service, endpoint), service);
  const status: ServiceStatus = health.ok ? 'healthy' : 'unhealthy';
  return {
    ...buildClientServiceManifest(service),
    endpoint: maskServiceEndpoint(endpoint),
    configured: true,
    status,
    httpStatus: typeof health.status === 'number' ? health.status : null,
    error: typeof health.error === 'string' ? health.error : null,
    installed,
    enabled,
    ...(selectedModel ? { selectedModel } : {}),
    ...(persistedPort ? { port: persistedPort } : {}),
    installable,
    ...clientPrerequisites,
  };
}

export async function resolveServiceStates(options: {
  env?: NodeJS.ProcessEnv;
  fetchHealth?: FetchServiceHealth;
  getConfig?: (id: string) => ServiceConfig | undefined;
  getLifecycleAction?: (id: string) => ServiceLifecycleStateAction | null;
}): Promise<ServiceState[]> {
  const getConfig = options.getConfig;
  return Promise.all(
    SERVICE_MANIFESTS.map((service) =>
      resolveServiceState(service, {
        env: options.env,
        fetchHealth: options.fetchHealth,
        config: getConfig?.(service.id),
        lifecycleAction: options.getLifecycleAction?.(service.id),
      }),
    ),
  );
}
