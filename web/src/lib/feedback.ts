import { tokenizeComposerHighlights } from "./composerHighlight.ts";
import type { Agent, CatCafePreset } from "./api.ts";
import { tr } from "./i18n.ts";

export type FeedbackType = "bug" | "feature" | "ux";

export interface FeedbackRecord {
  number: number;
  url: string;
  title: string;
  type: FeedbackType;
  createdAt: string;
  analysisTopicId?: string;
  analysisTopicTitle?: string;
}

export interface FeedbackStatus {
  version?: string;
  os?: string;
  pluginId?: string;
  provider?: string;
  repo?: string;
  repoUrl?: string;
  issuesUrl?: string;
  newIssueUrl?: string;
  cliName?: string;
  cliInstallUrl?: string;
  cliInstallHint?: string;
  cliLoginCmd?: string;
  cliInstalled?: boolean;
  cliLoggedIn?: boolean;
  ghInstalled: boolean;
  ghLoggedIn: boolean;
  canBrowserAuth?: boolean;
  authLabel?: string;
  authMethod?: string;
  authExpired?: boolean;
  authMessage?: string;
  directReady?: boolean;
  records?: FeedbackRecord[];
}

export interface ResolvedFeedbackChannel {
  pluginId: string;
  provider: string;
  isGitHub: boolean;
  repo: string;
  repoUrl: string;
  issuesUrl: string;
  newIssueUrl: string;
  cliName: string;
  cliInstallUrl: string;
  cliInstallHint: string;
  cliLoginCmd: string;
  cliInstalled: boolean;
  cliLoggedIn: boolean;
  canBrowserAuth: boolean;
  authLabel: string;
  authMethod: string;
  authExpired: boolean;
  authMessage: string;
  directReady: boolean;
}

export interface FeedbackSubmitRequest {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  analysisTopicId?: string;
  analysisTopicTitle?: string;
}

export interface FeedbackSubmitResponse {
  record: FeedbackRecord;
  historySaved: boolean;
}

export interface FeedbackDraft {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  analysisTopicId: string;
  analysisTopicTitle: string;
  adoptedMessageId?: string;
}

interface FeedbackInput {
  type: FeedbackType;
  title: string;
  description: string;
  includeVersion: boolean;
  includeOS: boolean;
  version?: string;
  os?: string;
  newIssueUrl?: string;
}

const FEEDBACK_REPO = "zts212653/clowder-ai";
const FEEDBACK_GITHUB_BASE = `https://github.com/${FEEDBACK_REPO}`;
const FEEDBACK_ISSUE_NEW_URL = `${FEEDBACK_GITHUB_BASE}/issues/new`;
const FEEDBACK_MAX_EXTERNAL_URL = 4096;
export const FEEDBACK_DRAFT_STORAGE_KEY = "clowder-feedback-draft-v1";
export const FEEDBACK_DRAFT_ACTION = "feedback.draft";

export function resolveFeedbackChannel(status?: FeedbackStatus | null): ResolvedFeedbackChannel {
  const pluginId = (status?.pluginId || "").trim();
  const provider = (status?.provider || "").trim() || "GitHub";
  const isGitHub = provider.toLowerCase() === "github";
  const repo = (status?.repo || "").trim() || (isGitHub ? FEEDBACK_REPO : "");
  const repoUrl = (status?.repoUrl || "").trim() || (isGitHub ? FEEDBACK_GITHUB_BASE : "");
  const issuesUrl =
    (status?.issuesUrl || "").trim() || (repoUrl ? `${repoUrl.replace(/\/+$/, "")}/issues` : "");
  const newIssueUrl =
    (status?.newIssueUrl || "").trim() ||
    (issuesUrl ? `${issuesUrl.replace(/\/+$/, "")}/new` : FEEDBACK_ISSUE_NEW_URL);
  const cliName = (status?.cliName || "").trim() || (isGitHub ? "gh" : "");
  const cliInstallUrl =
    (status?.cliInstallUrl || "").trim() || (isGitHub ? "https://cli.github.com/" : "");
  const cliInstallHint = (status?.cliInstallHint || "").trim();
  const cliLoginCmd = (status?.cliLoginCmd || "").trim() || (isGitHub ? "gh auth login" : "");
  const cliInstalled = Boolean(status?.cliInstalled ?? status?.ghInstalled);
  const cliLoggedIn = Boolean(status?.cliLoggedIn ?? status?.ghLoggedIn);
  const canBrowserAuth = Boolean(status?.canBrowserAuth);
  const authLabel = (status?.authLabel || "").trim() || tr(`登录 ${provider}`, `Sign in to ${provider}`);
  const authMethod = (status?.authMethod || "").trim().toLowerCase();
  const authExpired = Boolean(status?.authExpired);
  const authMessage = (status?.authMessage || "").trim();
  const directReady =
    typeof status?.directReady === "boolean" ? status.directReady : Boolean(cliInstalled && cliLoggedIn);
  return {
    pluginId,
    provider,
    isGitHub,
    repo,
    repoUrl,
    issuesUrl,
    newIssueUrl,
    cliName,
    cliInstallUrl,
    cliInstallHint,
    cliLoginCmd,
    cliInstalled,
    cliLoggedIn,
    canBrowserAuth,
    authLabel,
    authMethod,
    authExpired,
    authMessage,
    directReady,
  };
}

export const FEEDBACK_TYPE_OPTIONS: { value: FeedbackType; label: string }[] = [
  { value: "bug", label: "Bug" },
  {
    value: "feature",
    get label() {
      return tr("功能建议", "Feature request");
    },
  },
  {
    value: "ux",
    get label() {
      return tr("体验问题", "UX issue");
    },
  },
];

const EMPTY_FEEDBACK_DRAFT: FeedbackDraft = {
  type: "bug",
  title: "",
  description: "",
  includeVersion: true,
  includeOS: true,
  analysisTopicId: "",
  analysisTopicTitle: "",
  adoptedMessageId: "",
};

export function feedbackTypeLabel(raw: string): string {
  const value = (raw || "").trim().toLowerCase();
  return FEEDBACK_TYPE_OPTIONS.find((opt) => opt.value === value)?.label ?? (raw || "Bug");
}

function normalizeFeedbackType(raw: unknown): FeedbackType {
  switch (typeof raw === "string" ? raw.trim().toLowerCase() : "") {
    case "feature":
      return "feature";
    case "ux":
      return "ux";
    default:
      return "bug";
  }
}

export function feedbackVersionLabel(version?: string): string {
  return (version || "").trim() || "dev";
}

export function feedbackOSLabel(os?: string): string {
  switch ((os || "").trim().toLowerCase()) {
    case "windows":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    case "":
      return tr("未知", "Unknown");
    default:
      return (os || "").trim();
  }
}

const RE_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const RE_AUTH_HEADER = /\b(authorization)\s*:\s*[^\r\n]+/gi;
const RE_COOKIE_HEADER = /\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi;
const RE_JSON_SECRET =
  /("[^"\r\n]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[^"\r\n]*"\s*:\s*)"[^"\r\n]*"/gi;
const RE_QUOTED_KV =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*(["'])[^"'\r\n]*(["'])/gi;
const RE_BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const RE_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})\b/gi;
const RE_KV_SECRET =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)\s*(:=|[:=])\s*([^\s,;"'\r\n]+)/gi;

const PATH_CHAR = String.raw`[^\s"'<>|?*，。；：！？、)）\]】}》\x60,;]`;
const RE_LOCAL_PATH = new RegExp(
  String.raw`(^|[^A-Za-z0-9_./\\~-])(?:file:///|[A-Za-z]:[\\/]|\\\\|~/|/(?:Users|home|private|Volumes|tmp|var/folders|var/tmp|root|opt|etc|mnt|workspace)/)` +
    PATH_CHAR +
    String.raw`+(?:[ \t]+(?:` +
    PATH_CHAR +
    String.raw`*[\\/]` +
    PATH_CHAR +
    String.raw`*|` +
    PATH_CHAR +
    String.raw`+\.[A-Za-z0-9_-]{1,8}))?`,
  "gi",
);

function redactFeedbackSecrets(raw: string): string {
  if (!raw) return "";
  let s = raw;
  s = s.replace(RE_PRIVATE_KEY, "[REDACTED]");
  s = s.replace(RE_AUTH_HEADER, (_m, key: string) => `${key}: [REDACTED]`);
  s = s.replace(RE_COOKIE_HEADER, (_m, key: string) => `${key}: [REDACTED]`);
  s = s.replace(RE_JSON_SECRET, (_m, prefix: string) => `${prefix}"[REDACTED]"`);
  s = s.replace(RE_QUOTED_KV, (_m, key: string, sep: string) => `${key}${sep} "[REDACTED]"`);
  s = s.replace(RE_BEARER, (_m, scheme: string) => `${scheme} [REDACTED]`);
  s = s.replace(RE_TOKEN, "[REDACTED]");
  s = s.replace(RE_KV_SECRET, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  return s;
}

/**
 * Redacts common credentials and sensitive local absolute path segments from
 * user-authored text before it is shown publicly, sent to GitHub, or submitted.
 */
function redactFeedbackText(raw: string): string {
  const secrets = redactFeedbackSecrets(raw);
  return secrets.replace(RE_LOCAL_PATH, tr("$1[本地路径]", "$1[local path]"));
}

function redactedTitle(raw: string): string {
  return redactFeedbackText((raw || "").trim())
    .replace(/\s+/g, " ")
    .trim();
}

function localSingleLine(raw: string): string {
  return redactFeedbackSecrets((raw || "").trim())
    .replace(/\s+/g, " ")
    .trim();
}

function localBodyText(raw: string): string {
  return redactFeedbackSecrets((raw || "").trim());
}

function neutralizeMentions(
  raw: string,
  agents: readonly Agent[] = [],
  presets: readonly CatCafePreset[] = [],
): string {
  if (!raw || !raw.includes("@")) return raw;
  return tokenizeComposerHighlights(raw, agents, presets)
    .map((seg) =>
      (seg.kind === "mention" || seg.kind === "group") && seg.text.startsWith("@")
        ? `＠${seg.text.slice(1)}`
        : seg.text,
    )
    .join("");
}

function environmentLines(input: FeedbackInput, heading: string): string[] {
  if (!input.includeVersion && !input.includeOS) return [];
  const lines = ["", heading];
  if (input.includeVersion) {
    const ver = feedbackVersionLabel(input.version);
    lines.push(tr(`- 猫咖版本：${ver}`, `- Clowder version: ${ver}`));
  }
  if (input.includeOS) {
    const os = feedbackOSLabel(input.os);
    lines.push(tr(`- 操作系统：${os}`, `- Operating system: ${os}`));
  }
  return lines;
}

export function buildFeedbackIssue(input: FeedbackInput): {
  markdown: string;
  url: string;
  bodyIncluded: boolean;
} {
  const title = redactedTitle(input.title);
  const description = redactFeedbackText((input.description || "").trim());
  const lines = [
    tr("### 标题", "### Title"),
    title,
    "",
    tr("### 问题类型", "### Type"),
    feedbackTypeLabel(input.type),
    "",
    tr("### 问题描述", "### Description"),
    description,
    ...environmentLines(input, tr("### 环境", "### Environment")),
  ];
  const markdown = `${lines.join("\n")}\n`;
  const base = (input.newIssueUrl || "").trim() || FEEDBACK_ISSUE_NEW_URL;
  const titlePart = `title=${encodeURIComponent(title)}`;
  const full = `${base}?${titlePart}&body=${encodeURIComponent(markdown)}`;
  if (full.length <= FEEDBACK_MAX_EXTERNAL_URL) {
    return { markdown, url: full, bodyIncluded: true };
  }
  const titleOnly = `${base}?${titlePart}`;
  if (titleOnly.length <= FEEDBACK_MAX_EXTERNAL_URL) {
    return { markdown, url: titleOnly, bodyIncluded: false };
  }
  let cut = Array.from(title);
  while (
    cut.length > 0 &&
    `${base}?title=${encodeURIComponent(cut.join(""))}`.length > FEEDBACK_MAX_EXTERNAL_URL
  ) {
    cut = cut.slice(0, Math.max(1, Math.floor(cut.length * 0.75)));
  }
  return {
    markdown,
    url: `${base}?title=${encodeURIComponent(cut.join(""))}`,
    bodyIncluded: false,
  };
}

export function buildAnalysisTopicTitle(
  title: string,
  agents: readonly Agent[] = [],
  presets: readonly CatCafePreset[] = [],
): string {
  const safe = neutralizeMentions(localSingleLine(title), agents, presets);
  const cut = Array.from(safe).slice(0, 40).join("");
  return cut
    ? tr(`反馈分析：${cut}`, `Feedback analysis: ${cut}`)
    : tr("问题反馈分析", "Feedback analysis");
}

export function buildAnalysisInstruction(input: FeedbackInput & {
  logSummary?: string;
  provider?: string;
  cliName?: string;
  agents?: readonly Agent[];
  presets?: readonly CatCafePreset[];
}): string {
  const provider = (input.provider || "").trim() || "GitHub";
  const cliName = (input.cliName || "").trim() || (provider.toLowerCase() === "github" ? "gh" : "");
  const title = neutralizeMentions(localSingleLine(input.title), input.agents, input.presets);
  const description = neutralizeMentions(
    localBodyText(input.description),
    input.agents,
    input.presets,
  );
  const logs = neutralizeMentions(
    redactFeedbackText((input.logSummary || "").trim()),
    input.agents,
    input.presets,
  );
  const noSubmitLine = cliName
    ? tr(
        `只做本地分析与整理，不要自行创建或提交 ${provider} Issue，也不要调用 ${cliName}；等我审阅采用后，再在「设置 → 问题反馈」确认后提交。`,
        `Perform local analysis only — do not create or submit a ${provider} Issue or invoke ${cliName}. I will review and submit from Settings → Feedback.`,
      )
    : tr(
        `只做本地分析与整理，不要自行创建或提交 ${provider} Issue；等我审阅采用后，再在「设置 → 问题反馈」确认后提交。`,
        `Perform local analysis only — do not create or submit a ${provider} Issue. I will review and submit from Settings → Feedback.`,
      );
  const lines = [
    tr(
      "请先帮我分析这条猫咖问题反馈的根因，整理成结构化的复现步骤、实际/预期、根因假设、验证证据与修复建议。",
      "Please analyze the root cause of this Clowder feedback and organize it into structured reproduction steps, actual vs. expected behavior, root-cause hypotheses, verification evidence, and fix suggestions.",
    ),
    noSubmitLine,
    "",
    tr("### 反馈类型", "### Feedback Type"),
    feedbackTypeLabel(input.type),
    "",
    tr("### 标题", "### Title"),
    title,
    "",
    tr("### 问题描述", "### Description"),
    description,
    ...environmentLines(input, tr("### 勾选的环境", "### Selected Environment")),
  ];
  if (logs) {
    lines.push(
      "",
      tr(
        "### 最近错误/警告日志摘要（已脱敏，仅用于本地分析）",
        "### Recent Error/Warning Log Summary (redacted, for local analysis only)",
      ),
      logs,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function findLatestCompleteAgentReply<
  T extends {
    seq: number;
    senderType: string;
    status: string;
    channel?: string;
    content: string;
  },
>(
  messages: T[],
): T | null {
  let latest: T | null = null;
  for (const msg of messages) {
    if (msg.senderType !== "agent" || msg.status !== "complete") continue;
    if (msg.channel && msg.channel !== "public") continue;
    if (!(msg.content || "").trim()) continue;
    if (!latest || msg.seq > latest.seq) latest = msg;
  }
  return latest;
}

export function appendAdoptedAnalysis(description: string, rawReply: string): string {
  const clean = redactFeedbackText(rawReply.trim());
  if (!clean) return description;
  if (description.includes(clean)) return description;
  const base = description.trimEnd();
  return base ? `${base}\n\n---\n${clean}` : clean;
}

export function validateFeedbackInput(input: { title: string; description: string }): string {
  if (!(input.title || "").trim()) return tr("请填写问题标题", "Please enter a title");
  if (!(input.description || "").trim()) return tr("请填写问题描述", "Please enter a description");
  return "";
}

function sanitizeDraft(raw: unknown): FeedbackDraft {
  if (!raw || typeof raw !== "object") return { ...EMPTY_FEEDBACK_DRAFT };
  const obj = raw as Record<string, unknown>;
  return {
    type: normalizeFeedbackType(obj.type),
    title: redactFeedbackSecrets(typeof obj.title === "string" ? obj.title : ""),
    description: redactFeedbackSecrets(typeof obj.description === "string" ? obj.description : ""),
    includeVersion: typeof obj.includeVersion === "boolean" ? obj.includeVersion : true,
    includeOS: typeof obj.includeOS === "boolean" ? obj.includeOS : true,
    analysisTopicId: typeof obj.analysisTopicId === "string" ? obj.analysisTopicId : "",
    analysisTopicTitle: redactFeedbackSecrets(
      typeof obj.analysisTopicTitle === "string" ? obj.analysisTopicTitle : "",
    ),
    adoptedMessageId:
      typeof obj.adoptedMessageId === "string" ? obj.adoptedMessageId : "",
  };
}

export function parseFeedbackDraftPayload(
  payloadJson?: string,
): { type: FeedbackType; title: string; description: string } | null {
  if (!payloadJson) return null;
  try {
    const obj = JSON.parse(payloadJson) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const description = typeof obj.description === "string" ? obj.description.trim() : "";
    if (!title && !description) return null;
    return {
      type: normalizeFeedbackType(obj.type),
      title: redactFeedbackSecrets(title),
      description: redactFeedbackSecrets(description),
    };
  } catch {
    return null;
  }
}

export function hasNonEmptyFeedbackDraft(draft: FeedbackDraft): boolean {
  return Boolean(
    draft.title.trim() || draft.description.trim() || draft.analysisTopicId.trim(),
  );
}

export function isSameFeedbackDraft(
  existing: FeedbackDraft,
  incoming: Pick<FeedbackDraft, "type" | "title" | "description" | "analysisTopicId">,
): boolean {
  return (
    existing.type === incoming.type &&
    existing.title.trim() === incoming.title.trim() &&
    existing.description.trim() === incoming.description.trim() &&
    existing.analysisTopicId === incoming.analysisTopicId
  );
}

export function loadFeedbackDraft(): FeedbackDraft {
  if (typeof window === "undefined") return { ...EMPTY_FEEDBACK_DRAFT };
  try {
    const raw = window.localStorage.getItem(FEEDBACK_DRAFT_STORAGE_KEY);
    if (!raw) return { ...EMPTY_FEEDBACK_DRAFT };
    return sanitizeDraft(JSON.parse(raw));
  } catch {
    return { ...EMPTY_FEEDBACK_DRAFT };
  }
}

export function saveFeedbackDraft(draft: FeedbackDraft): boolean {
  if (typeof window === "undefined") return false;
  const safe = sanitizeDraft(draft);
  try {
    window.localStorage.setItem(FEEDBACK_DRAFT_STORAGE_KEY, JSON.stringify(safe));
    return true;
  } catch {
    // Caller may surface a non-blocking warning while keeping in-memory state.
    return false;
  }
}
