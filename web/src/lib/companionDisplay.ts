import { isAuthErrorText } from "./authError.ts";
import { parseLoopDeepLink } from "./loopLink.ts";
import { parseTopicDeepLink } from "./topicLink.ts";

function normalizeInlineLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const ENV_VAR_NAME_RE =
  /\b[A-Z][A-Z0-9]{1,}_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|TOKEN|KEY)\b/;
const SECRET_VALUE_RE =
  /\b(?:sk-[a-z0-9_-]{8,}|bearer\s+[a-z0-9._~+/=-]{8,}|(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret)\s*[:=]\s*["']?[^\s"',;]{6,}["']?)/gi;

const TECHNICAL_ERROR_MARKERS = [
  "internal error:",
  "turn failed:",
  "no api key",
  "missing api key",
  "api key not found",
  "api key is required",
  "provider route",
  "credentials service",
  "export ",
  "http 401",
  "http 403",
  "http 429",
  "http 500",
  "http 502",
  "http 503",
  "context deadline exceeded",
  "executable file not found",
  "not found in path",
];

function looksLikeTechnicalError(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (ENV_VAR_NAME_RE.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return TECHNICAL_ERROR_MARKERS.some((marker) => lower.includes(marker));
}

function redactDiagnosticSecrets(raw: string): string {
  return raw.trim().replace(SECRET_VALUE_RE, "[REDACTED]");
}

export function sanitizeCompanionReadinessReason(
  reason: string | undefined,
  isEn: boolean,
): string {
  const clean = normalizeInlineLabel(reason ?? "");
  if (!clean) return "";
  if (looksLikeTechnicalError(clean)) {
    return isEn
      ? "Not signed in or missing valid credentials"
      : "未登录或缺少有效凭证";
  }
  return clean;
}

export interface FormattedCompanionOrganizeError {
  message: string;
  diagnostic: string;
}

export function formatCompanionOrganizeError(
  error: string | undefined,
  detail: string | undefined,
  isEn: boolean,
): FormattedCompanionOrganizeError {
  const cleanErr = (error ?? "").trim();
  const cleanDetail = redactDiagnosticSecrets(detail ?? "");
  if (!cleanErr) {
    return { message: "", diagnostic: "" };
  }
  if (!looksLikeTechnicalError(cleanErr)) {
    return { message: cleanErr, diagnostic: cleanDetail };
  }

  const lower = cleanErr.toLowerCase();
  const diagnostic = cleanDetail || redactDiagnosticSecrets(cleanErr);
  if (
    lower.includes("no api key") ||
    lower.includes("missing api key") ||
    lower.includes("api key") ||
    ENV_VAR_NAME_RE.test(cleanErr)
  ) {
    return {
      message: isEn
        ? "Main Cat is missing valid credentials. Configure an account in Settings → Members or switch to a ready Main Cat."
        : "主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
      diagnostic,
    };
  }
  if (isAuthErrorText(cleanErr) || /\bhttp 403\b/i.test(cleanErr)) {
    return {
      message: isEn
        ? "Main Cat sign-in or authentication expired. Sign in again in Settings → Members or switch to a ready Main Cat."
        : "主猫登录或鉴权已失效，请前往「设置 → 成员」重新登录或切换已就绪主猫",
      diagnostic,
    };
  }
  if (
    lower.includes("not found in path") ||
    lower.includes("executable file not found") ||
    lower.includes("permission denied")
  ) {
    return {
      message: isEn
        ? "Main Cat CLI is unavailable or blocked. Check CLI installation in Settings or switch to a ready Main Cat."
        : "主猫运行环境不可用或权限受限，请检查 CLI 安装状态或切换已就绪主猫",
      diagnostic,
    };
  }
  if (lower.includes("context deadline exceeded") || lower.includes("timeout")) {
    return {
      message: isEn
        ? "Memory organization timed out waiting for Main Cat. Try again later or check Main Cat settings."
        : "整理等待主猫响应超时，请稍后重试或检查主猫配置",
      diagnostic,
    };
  }
  if (lower.includes("429") || lower.includes("rate limit")) {
    return {
      message: isEn
        ? "Model service is rate-limited or busy. Auto-organize will retry later."
        : "上游模型服务当前限流或繁忙，稍后将自动重试",
      diagnostic,
    };
  }
  return {
    message: isEn
      ? "Memory organization could not complete. Try again later or check Main Cat settings."
      : "记忆整理未能完成，请稍后重试或检查主猫配置",
    diagnostic,
  };
}

export interface CompanionSidebarStatusInput {
  organizing?: boolean;
  working?: boolean;
  unread?: boolean;
  mainAgentUnavailable?: boolean;
  lastOrganizeSummary?: string | null;
  isEn: boolean;
}

export function buildCompanionSidebarStatus({
  organizing,
  working,
  unread,
  mainAgentUnavailable,
  lastOrganizeSummary,
  isEn,
}: CompanionSidebarStatusInput): string {
  if (organizing) {
    return isEn ? "Organizing memories…" : "正在整理记忆…";
  }
  if (working) {
    return isEn ? "Working…" : "回复中…";
  }
  if (unread) {
    return isEn ? "Unread messages" : "有未读消息";
  }
  if (mainAgentUnavailable) {
    return isEn ? "Main Cat not ready · auto-organize paused" : "主猫未就绪 · 自动整理已暂停";
  }
  const cleanSummary = normalizeInlineLabel(lastOrganizeSummary ?? "");
  if (cleanSummary) {
    return cleanSummary;
  }
  return isEn ? "Chat anytime — I'll remember for you" : "平时聊聊天，我来记住你";
}

export function buildCompanionSidebarTooltip({
  displayName,
  statusText,
  isEn,
}: {
  displayName?: string | null;
  statusText?: string;
  isEn: boolean;
}): string {
  const title = isEn ? "Companion" : "伙伴";
  const cleanName = normalizeInlineLabel(displayName ?? "");
  if (!cleanName) {
    return isEn
      ? `${title}\nNo Main Cat yet · Set up a member to start`
      : `${title}\n尚未配置主猫 · 点击去配置添加成员`;
  }
  const cleanStatus =
    normalizeInlineLabel(statusText ?? "") ||
    (isEn ? "Chat anytime — I'll remember for you" : "平时聊聊天，我来记住你");
  return isEn
    ? `${title}\nMain Cat: ${cleanName} · ${cleanStatus}`
    : `${title}\n常驻主猫：${cleanName} · ${cleanStatus}`;
}

export function buildCompanionTopbarTooltip(displayName: string, isEn: boolean): string {
  const cleanName = normalizeInlineLabel(displayName) || (isEn ? "Main Cat" : "主猫");
  return isEn
    ? `Companion · ${cleanName}\nClick to switch Main Cat`
    : `伙伴 · ${cleanName}\n点击切换常驻主猫`;
}

const RAW_LOOP_ID_RE = /^loop_[0-9a-f]{4,}$/i;
const RAW_MEM_ID_RE = /^mem_[0-9a-f]{4,}$/i;
const RAW_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRawInternalCueId(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  const lower = s.toLowerCase();
  if (
    lower.startsWith("clowder://loop/") ||
    lower.startsWith("clowder://topic/") ||
    lower.startsWith("loop:") ||
    lower.startsWith("topic:")
  ) {
    return true;
  }
  return RAW_LOOP_ID_RE.test(s) || RAW_MEM_ID_RE.test(s) || RAW_UUID_RE.test(s);
}

export interface ParsedProactiveRoutingNote {
  isProactive: boolean;
  cue: string;
  plainNote: string;
}

export interface ProactiveCueLookup {
  loopTitles?: ReadonlyMap<string, string>;
  topicTitles?: ReadonlyMap<string, string>;
}

export function isProactiveRoutingNote(routingNote?: string): boolean {
  const trimmed = (routingNote ?? "").trim();
  return trimmed === "proactive" || trimmed.startsWith("proactive:");
}

export function parseProactiveRoutingNote(
  routingNote: string | undefined,
  lookup?: ProactiveCueLookup,
): ParsedProactiveRoutingNote {
  const trimmed = (routingNote ?? "").trim();
  if (!trimmed) {
    return { isProactive: false, cue: "", plainNote: "" };
  }
  if (trimmed === "proactive") {
    return { isProactive: true, cue: "", plainNote: "" };
  }
  if (!trimmed.startsWith("proactive:")) {
    return { isProactive: false, cue: "", plainNote: trimmed };
  }

  const raw = trimmed.slice("proactive:".length).trim();
  if (!raw) {
    return { isProactive: true, cue: "", plainNote: "" };
  }

  const loopLink = parseLoopDeepLink(raw);
  if (loopLink) {
    const title = lookup?.loopTitles?.get(loopLink.loopId)?.trim();
    if (title) return { isProactive: true, cue: title, plainNote: "" };
    const label = loopLink.label?.trim() ?? "";
    if (label && !isRawInternalCueId(label)) {
      return { isProactive: true, cue: label, plainNote: "" };
    }
    return { isProactive: true, cue: "", plainNote: "" };
  }

  const topicLink = parseTopicDeepLink(raw);
  if (topicLink) {
    const title = lookup?.topicTitles?.get(topicLink.topicId)?.trim();
    if (title) return { isProactive: true, cue: title, plainNote: "" };
    const label = topicLink.label?.trim() ?? "";
    if (label && !isRawInternalCueId(label)) {
      return { isProactive: true, cue: label, plainNote: "" };
    }
    return { isProactive: true, cue: "", plainNote: "" };
  }

  const lower = raw.toLowerCase();
  if (lower.startsWith("loop:")) {
    const id = raw.slice("loop:".length).trim();
    return { isProactive: true, cue: lookup?.loopTitles?.get(id)?.trim() ?? "", plainNote: "" };
  }
  if (RAW_LOOP_ID_RE.test(raw)) {
    return { isProactive: true, cue: lookup?.loopTitles?.get(raw)?.trim() ?? "", plainNote: "" };
  }
  if (lower.startsWith("topic:")) {
    const id = raw.slice("topic:".length).trim();
    return { isProactive: true, cue: lookup?.topicTitles?.get(id)?.trim() ?? "", plainNote: "" };
  }
  if (RAW_UUID_RE.test(raw)) {
    return { isProactive: true, cue: lookup?.topicTitles?.get(raw)?.trim() ?? "", plainNote: "" };
  }
  if (RAW_MEM_ID_RE.test(raw)) {
    return { isProactive: true, cue: "", plainNote: "" };
  }

  return { isProactive: true, cue: raw, plainNote: "" };
}
