import { existsSync, readFileSync } from 'node:fs';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { type KimiRuntimePaths, resolveKimiRuntimePaths } from '../../../../../utils/kimi-cli-runtime.js';

const log = createModuleLogger('kimi-config');

export const DEFAULT_KIMI_BASE_URL = 'https://api.moonshot.ai/v1';
export const DEFAULT_KIMI_MODEL_ALIAS = 'kimi-code/kimi-for-coding';

function normalizeKimiApiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname === 'api.kimi.com' && /^\/coding\/?$/i.test(parsed.pathname)) {
      parsed.pathname = '/coding/v1';
      return parsed.toString().replace(/\/$/, '');
    }
  } catch {
    // Fall through to raw string when baseUrl is not a fully-qualified URL.
  }
  return trimmed;
}

function resolveKimiConfigPath(callbackEnv?: Record<string, string>, paths?: KimiRuntimePaths): string {
  return (paths ?? resolveKimiRuntimePaths(callbackEnv ?? {})).configPath;
}

/**
 * Observe the model selected by the local CLI's own config.toml.
 *
 * This is identity evidence only: a native_tool member without an explicit
 * model deliberately lets the CLI own the request, so the observed value must
 * never be injected as `--model`. Returns undefined when the config cannot be
 * read, which keeps callers conservative instead of guessing a model.
 */
export function readKimiConfiguredModel(
  callbackEnv?: Record<string, string>,
  paths?: KimiRuntimePaths,
): string | undefined {
  const configPath = resolveKimiConfigPath(callbackEnv, paths);
  try {
    const raw = readFileSync(configPath, 'utf-8');
    const value = raw.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function resolveKimiModelAlias(
  model: string,
  callbackEnv?: Record<string, string>,
  paths?: KimiRuntimePaths,
): string {
  if (callbackEnv?.CAT_CAFE_KIMI_API_KEY) return model;
  if (model.includes('/')) return model;

  const configPath = resolveKimiConfigPath(callbackEnv, paths);
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, 'utf-8');
      const match = raw.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m);
      if (match?.[1]) return match[1].trim();
    } catch {
      // Fall through to baked-in alias.
    }
  }

  return DEFAULT_KIMI_MODEL_ALIAS;
}

export function buildApiKeyEnv(model: string, callbackEnv?: Record<string, string>): Record<string, string> | null {
  const apiKey = callbackEnv?.CAT_CAFE_KIMI_API_KEY;
  if (!apiKey) return null;
  const baseUrl = normalizeKimiApiBaseUrl(callbackEnv?.CAT_CAFE_KIMI_BASE_URL || DEFAULT_KIMI_BASE_URL);
  const configuredModelName = model.trim();
  return {
    // Current Kimi uses the explicit KIMI_MODEL_* provider channel. Keep the
    // older aliases on the same selected credential/endpoint for older CLIs.
    KIMI_MODEL_API_KEY: apiKey,
    KIMI_MODEL_BASE_URL: baseUrl,
    KIMI_API_KEY: apiKey,
    KIMI_BASE_URL: baseUrl,
    KIMI_MODEL_NAME: configuredModelName,
    KIMI_MODEL_MAX_CONTEXT_SIZE: callbackEnv?.KIMI_MODEL_MAX_CONTEXT_SIZE || '262144',
    ...(callbackEnv?.KIMI_MODEL_CAPABILITIES ? { KIMI_MODEL_CAPABILITIES: callbackEnv.KIMI_MODEL_CAPABILITIES } : {}),
  };
}
