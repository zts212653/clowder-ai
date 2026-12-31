import { relayClient } from "../relayClient.ts";
import { responseToBlob } from "../relayLanStream.ts";
import { tr } from "../i18n.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly path?: string;
  readonly existing?: string[];
  readonly data?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code?: string,
    path?: string,
    existing?: string[],
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.path = path;
    this.existing = existing;
    this.data = data;
  }
}

export interface ReqOptions extends RequestInit {
  timeoutMs?: number;
}

export function assertMutePersisted(actual: boolean | undefined, expected: boolean | undefined): void {
  if (typeof expected === "boolean" && actual !== expected) {
    throw new ApiError(
      501,
      tr(
        "当前主机版本较旧，暂不支持消息免打扰，请先升级主机",
        "Host version is too old to support muting — please update the host",
      ),
      "MUTE_UNSUPPORTED",
    );
  }
}

const apiNetworkErrorListeners = new Set<(err: ApiError) => void>();

export function subscribeApiNetworkErrors(fn: (err: ApiError) => void): () => void {
  apiNetworkErrorListeners.add(fn);
  return () => {
    apiNetworkErrorListeners.delete(fn);
  };
}

function notifyApiNetworkError(err: ApiError): void {
  for (const fn of Array.from(apiNetworkErrorListeners)) {
    try {
      fn(err);
    } catch {
      // isolate listener errors
    }
  }
}

export function isBackendReachabilityError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.code === "network_error" || err.code === "timeout";
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("load failed") ||
      msg.includes("networkerror") ||
      msg.includes("fetch failed") ||
      msg.includes("econnrefused") ||
      msg.includes("err_connection_refused")
    );
  }
  return false;
}

export function formatUIStyleSaveError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "timeout") {
      return tr(
        "切换超时，未收到本地服务响应，已保留当前风格",
        "Switch timed out — no response from local service; kept current style",
      );
    }
    if (err.code === "network_error") {
      return tr(
        "无法连接到本地服务，切换未保存，已保留当前风格",
        "Cannot connect to local service — switch not saved; kept current style",
      );
    }
    return tr(
      `切换未保存（${err.message}），已保留当前风格`,
      `Switch not saved (${err.message}); kept current style`,
    );
  }
  if (isBackendReachabilityError(err)) {
    return tr(
      "无法连接到本地服务，切换未保存，已保留当前风格",
      "Cannot connect to local service — switch not saved; kept current style",
    );
  }
  if (err instanceof Error && err.message.trim()) {
    const msg = err.message.trim();
    return tr(
      `切换未保存（${msg}），已保留当前风格`,
      `Switch not saved (${msg}); kept current style`,
    );
  }
  return tr("切换未保存，已保留当前风格", "Switch not saved; kept current style");
}

function toRequestTransportError(err: unknown, isRemote: boolean, timedOut: boolean): ApiError {
  if (isRemote) {
    const rawMsg = err instanceof Error && err.message.trim() ? err.message.trim() : "";
    const isTimeout = timedOut || /超时|timeout|timed out/i.test(rawMsg);
    const msg =
      rawMsg ||
      (isTimeout
        ? tr("远程请求超时", "Remote request timed out")
        : tr("远程连接异常，请稍后重试", "Remote connection error — please try again"));
    return new ApiError(0, msg, isTimeout ? "timeout" : "network_error");
  }
  const apiErr = timedOut
    ? new ApiError(
        0,
        tr("请求超时，未收到本地服务响应", "Request timed out — no response from local service"),
        "timeout",
      )
    : new ApiError(
        0,
        tr(
          "无法连接到本地服务，请确认服务正在运行",
          "Cannot connect to local service — please make sure it is running",
        ),
        "network_error",
      );
  notifyApiNetworkError(apiErr);
  return apiErr;
}

interface JsonResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json: () => Promise<unknown> | unknown;
}

export async function req<T>(path: string, init?: ReqOptions, hostId?: string): Promise<T> {
  const { timeoutMs, signal: callerSignal, ...fetchInit } = init ?? {};
  // hostId semantics: undefined -> current active host; "" -> explicitly bound to localhost; non-empty -> bound remote host.
  const isRemote = hostId !== undefined ? hostId !== "" : relayClient.isRemoteMode();
  const targetHostId = hostId !== undefined && hostId !== "" ? hostId : undefined;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let onCallerAbort: (() => void) | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (!isRemote && timeoutMs && timeoutMs > 0 && typeof AbortController !== "undefined") {
    controller = new AbortController();
    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      if (callerSignal) {
        onCallerAbort = () => {
          clearTimer();
          controller?.abort(callerSignal.reason);
        };
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
      timer = setTimeout(() => {
        timer = null;
        timedOut = true;
        controller?.abort();
      }, timeoutMs);
    }
  }

  let res: JsonResponse | undefined;
  try {
    if (isRemote) {
      res = await relayClient.request(path, {
        ...fetchInit,
        timeoutMs,
        headers: {
          "Content-Type": "application/json",
          ...fetchInit.headers,
        },
      }, targetHostId);
    } else {
      res = await fetch(path, {
        ...fetchInit,
        signal: controller ? controller.signal : callerSignal,
        headers: {
          "Content-Type": "application/json",
          ...fetchInit.headers,
        },
      });
    }
    // fetch resolves at headers. Keep the timeout and caller cancellation
    // connected until the response body has also been consumed.
    return await readJsonResponse<T>(res);
  } catch (err) {
    if (callerSignal?.aborted) throw err;
    // Preserve HTTP errors and malformed JSON instead of reporting an outage.
    if (res && (!res.ok || !timedOut)) throw err;
    throw toRequestTransportError(err, isRemote, timedOut);
  } finally {
    clearTimer();
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

async function readJsonResponse<T>(res: JsonResponse): Promise<T> {
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    let errPath: string | undefined;
    let existing: string[] | undefined;
    let payloadData: Record<string, unknown> | undefined;
    try {
      const data = (await res.json()) as Record<string, unknown>;
      if (data && typeof data === "object") {
        payloadData = data;
        if (typeof data.error === "string" && data.error) msg = data.error;
        if (typeof data.code === "string" && data.code) code = data.code;
        if (typeof data.path === "string" && data.path) errPath = data.path;
        if (Array.isArray(data.existing)) {
          existing = data.existing.filter((x): x is string => typeof x === "string");
        }
      }
    } catch {
      // ignore non-JSON
    }
    throw new ApiError(res.status, msg, code, errPath, existing, payloadData);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function fetchAttachment(
  url: string,
): Promise<{ ok: boolean; blob: () => Promise<Blob> }> {
  if (!relayClient.isRemoteMode()) {
    return fetch(url);
  }
  const res = await relayClient.request(url, { method: "GET", stream: true });
  return {
    ok: res.ok,
    blob: async () => responseToBlob(res),
  };
}
