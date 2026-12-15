/**
 * Transport for the legacy migration overlay.
 *
 * - `GET /api/boot/status` is read with plain same-origin `fetch`, like the boot status banner: it is an
 *   advisory liveness surface and must not toast or await session bootstrap.
 * - Every `/api/legacy-migration/*` call goes through `apiFetch`, so owner-session cookies, the CSRF header on
 *   mutations and the one-time 401 re-establish/retry are shared with the rest of the web app. GET polling
 *   passes `notifyFailure: false`: the overlay stays silent when the API is unavailable.
 */

import { apiFetch } from '@/utils/api-client';
import {
  type LegacyScanResult,
  type LegacySourcesResult,
  type LegacyStorageStatus,
  parseLegacyBootStatus,
  parseLegacyScanResult,
  parseLegacySourcesPayload,
} from './legacy-migration-types';

const BOOT_STATUS_PATH = '/api/boot/status';
const SOURCES_PATH = '/api/legacy-migration/sources';
const START_SESSION_PATH = '/api/legacy-migration/start-session';
const DISMISS_PATH = '/api/legacy-migration/dismiss';
const SCAN_PATH = '/api/legacy-migration/scan';

export type LegacyActionResult = { ok: true } | { ok: false; error: string };

export type LegacyStartSessionOutcome = { ok: true; threadId: string; title?: string } | { ok: false; error: string };

export type LegacyScanOutcome = { ok: true; result: LegacyScanResult } | { ok: false; error: string };

const QUIET = { notifyFailure: false } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Pull a human-readable message out of the API's error envelope (`{ error }`, `{ error: { message } }`, `{ message }`). */
function errorFrom(payload: unknown, fallback: string): string {
  if (!isRecord(payload)) return fallback;
  const error = payload.error;
  const message =
    (typeof error === 'string' ? textOf(error) : isRecord(error) ? textOf(error.message) : undefined) ??
    textOf(payload.message);
  return message ?? fallback;
}

/** `GET /api/boot/status` -> `body.legacyStorage`. Never throws; returns null when unavailable or malformed. */
export async function fetchLegacyBootStatus(signal?: AbortSignal): Promise<LegacyStorageStatus | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const response = await fetch(BOOT_STATUS_PATH, {
      method: 'GET',
      signal,
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) return null;
    return parseLegacyBootStatus(await readJson(response));
  } catch {
    return null;
  }
}

/** `GET /api/legacy-migration/sources`. Never throws; returns null when unavailable or malformed. */
export async function fetchLegacySources(signal?: AbortSignal): Promise<LegacySourcesResult | null> {
  try {
    const response = await apiFetch(
      SOURCES_PATH,
      { method: 'GET', signal, headers: { Accept: 'application/json' }, cache: 'no-store' },
      QUIET,
    );
    if (!response.ok) return null;
    return parseLegacySourcesPayload(await readJson(response));
  } catch {
    return null;
  }
}

/**
 * `POST /api/legacy-migration/start-session { sourceId }`.
 * The API creates the thread and dispatches the first prompt itself; a success only needs the thread id to navigate.
 */
export async function startLegacySession(sourceId: string): Promise<LegacyStartSessionOutcome> {
  try {
    const response = await apiFetch(
      START_SESSION_PATH,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId }),
      },
      QUIET,
    );
    const payload = await readJson(response);
    if (!response.ok) return { ok: false, error: errorFrom(payload, '暂时无法启动迁移助手，请稍后再试。') };
    const threadId = isRecord(payload) ? textOf(payload.threadId) : undefined;
    if (threadId === undefined) {
      return { ok: false, error: '迁移助手已响应，但没有返回对话地址，请稍后再试。' };
    }
    const title = isRecord(payload) ? textOf(payload.title) : undefined;
    return { ok: true, threadId, ...(title !== undefined ? { title } : {}) };
  } catch {
    return { ok: false, error: '网络暂时不可用，迁移助手还没有启动，请稍后再试。' };
  }
}

/** `POST /api/legacy-migration/dismiss { sourceId }`. */
export async function dismissLegacySource(sourceId: string): Promise<LegacyActionResult> {
  try {
    const response = await apiFetch(
      DISMISS_PATH,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId }),
      },
      QUIET,
    );
    const payload = await readJson(response);
    if (!response.ok) return { ok: false, error: errorFrom(payload, '暂时无法记录「稍后处理」，请稍后再试。') };
    if (isRecord(payload) && payload.dismissed === false) {
      return { ok: false, error: '暂时无法记录「稍后处理」，请稍后再试。' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: '网络暂时不可用，还没有记录「稍后处理」，请稍后再试。' };
  }
}

/** `POST /api/legacy-migration/scan { sourceId }`. */
export async function scanLegacySource(sourceId: string): Promise<LegacyScanOutcome> {
  try {
    const response = await apiFetch(
      SCAN_PATH,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId }),
      },
      QUIET,
    );
    const payload = await readJson(response);
    if (!response.ok) return { ok: false, error: errorFrom(payload, '重新扫描没有完成，请稍后再试。') };
    const result = parseLegacyScanResult(payload, sourceId);
    if (result === null) {
      return { ok: false, error: '扫描已完成，但没有返回可展示的摘要。' };
    }
    return { ok: true, result };
  } catch {
    return { ok: false, error: '网络暂时不可用，重新扫描没有完成，请稍后再试。' };
  }
}
