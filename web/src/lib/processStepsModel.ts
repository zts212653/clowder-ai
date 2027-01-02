import type { Locale, Message, ToolEvent, ToolImage } from "./api.ts";
import { clipLivePreviewLines } from "./agentSilence.ts";
import { tr } from "./i18n.ts";
import { formatStepDuration } from "./messageTimeline.ts";

export type ToolCategory =
  | "shell"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "subagent"
  | "compaction"
  | "other";

export type ProcessItem =
  | {
      id: string;
      kind: "thinking";
      text: string;
      durationMs?: number;
      running: boolean;
    }
  | {
      id: string;
      kind: "tool";
      toolName: string;
      category: ToolCategory;
      verb: string;
      target: string;
      rawInput: string;
      rawOutput: string;
      images?: ToolImage[];
      status: "running" | "ok" | "error";
      exitCode?: number;
      durationMs?: number;
      timestamp?: string;
      count?: number;
    };

export function isScheduleWaitTool(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const withoutRun = norm.startsWith("run_") ? norm.slice(4) : norm;
  return withoutRun === "schedule";
}

function formatScheduleDurationShort(seconds: number): string {
  const totalSec = Math.max(1, Math.round(seconds));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hrs = Math.floor(totalMin / 60);
  const rem = totalMin % 60;
  return rem > 0 ? `${hrs}h${rem}m` : `${hrs}h`;
}

export function formatScheduleWaitSummary(
  rawInput: string,
  timestamp?: string,
  locale?: Locale,
): string {
  try {
    const parsed = JSON.parse(rawInput) as { DurationSeconds?: unknown; CronExpression?: unknown };
    if (typeof parsed.DurationSeconds === "number" && Number.isFinite(parsed.DurationSeconds) && parsed.DurationSeconds > 0) {
      const startMs = timestamp ? Date.parse(timestamp) : Number.NaN;
      if (Number.isFinite(startMs)) {
        const wake = new Date(startMs + parsed.DurationSeconds * 1000);
        const hh = String(wake.getHours()).padStart(2, "0");
        const mm = String(wake.getMinutes()).padStart(2, "0");
        return tr(`定时等待中 · 预计 ${hh}:${mm} 唤醒`, `Waiting for timer · ~${hh}:${mm}`, locale);
      }
      const dur = formatScheduleDurationShort(parsed.DurationSeconds);
      return tr(`定时等待中 · ${dur}`, `Waiting for timer · ${dur}`, locale);
    }
    if (typeof parsed.CronExpression === "string" && parsed.CronExpression.trim()) {
      const expr = parsed.CronExpression.trim();
      return tr(`定时等待中（${expr}）`, `Waiting for schedule (${expr})`, locale);
    }
  } catch {
    // fall through to generic waiting label
  }
  return tr("定时等待中…", "Waiting for timer…", locale);
}

export function hasPendingScheduleWait(events?: ToolEvent[]): boolean {
  if (!events || events.length === 0) return false;
  const open = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === "tool_use" && isScheduleWaitTool(ev.toolName)) {
      open.add(ev.id || `sched-${i}`);
    } else if (ev.type === "tool_result" && ev.id) {
      open.delete(ev.id);
    }
  }
  return open.size > 0;
}

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
}

export function basenameOf(raw: string): string {
  const cleaned = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

export function classifyTool(toolName: string, locale?: Locale): { category: ToolCategory; verb: string } {
  const norm = toolName.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const withoutRun = norm.startsWith("run_") ? norm.slice(4) : norm;
  if (
    norm === "context_compaction" ||
    norm === "compaction"
  ) {
    return { category: "compaction", verb: tr("压缩上下文", "Compact context", locale) };
  }
  if (
    withoutRun === "invoke_subagent" ||
    withoutRun === "agent" ||
    withoutRun === "task" ||
    withoutRun === "subagent" ||
    withoutRun === "sub_agent" ||
    withoutRun === "spawn_agent" ||
    withoutRun === "spawnagent" ||
    withoutRun === "wait_subagent" ||
    withoutRun.startsWith("subagent:") ||
    withoutRun.startsWith("collab_")
  ) {
    return { category: "subagent", verb: "Subagent" };
  }
  if (
    norm === "bash" ||
    norm === "shell" ||
    norm === "sh" ||
    norm === "zsh" ||
    norm === "run_command" ||
    norm === "execute_command" ||
    norm === "exec_command" ||
    norm === "command_execution" ||
    norm === "commandexecution" ||
    norm === "terminal"
  ) {
    return { category: "shell", verb: "Shell" };
  }
  if (
    norm === "read" ||
    norm === "read_file" ||
    norm === "view_file" ||
    norm === "view_file_outline" ||
    norm === "view_code_item" ||
    norm === "view_image" ||
    norm === "image_view" ||
    norm === "imageview" ||
    norm === "read_image" ||
    norm === "open_image" ||
    norm === "inspect_image" ||
    norm === "show_image" ||
    norm === "cat" ||
    norm === "ls" ||
    norm === "list_dir" ||
    toolName.trim().toLowerCase().startsWith("file ")
  ) {
    return { category: "read", verb: "Read" };
  }
  if (norm.includes("screenshot")) {
    return { category: "web", verb: "Screenshot" };
  }
  if (
    norm === "edit" ||
    norm === "edit_file" ||
    norm === "write" ||
    norm === "write_file" ||
    norm === "write_to_file" ||
    norm === "multiedit" ||
    norm === "multi_replace_file_content" ||
    norm === "replace_file_content" ||
    norm === "apply_patch" ||
    norm === "file_change" ||
    norm === "filechange" ||
    norm === "notebookedit"
  ) {
    return { category: "edit", verb: "Edit" };
  }
  if (
    norm === "grep" ||
    norm === "glob" ||
    norm === "ripgrep" ||
    norm === "grep_search" ||
    norm === "find_by_name" ||
    norm === "search_files" ||
    norm === "find"
  ) {
    return { category: "search", verb: "Search" };
  }
  if (
    norm === "websearch" ||
    norm === "web_search" ||
    norm === "search_web" ||
    norm === "webfetch" ||
    norm === "web_fetch" ||
    norm === "read_url_content" ||
    norm === "fetch"
  ) {
    return { category: "web", verb: "Web" };
  }
  return { category: "other", verb: toolName.replace(/\s+/g, " ").trim() || tr("工具", "Tool", locale) };
}

function tryParseJSONObject(raw: string): Record<string, unknown> | null {
  const s = raw.trim();
  if (!s.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed or partial JSON
  }
  return null;
}

const MAX_TARGET_SUMMARY_CHARS = 96;
const PRIMARY_TEXT_KEYS = [
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
  "title",
  "subject",
  "text",
  "content",
  "message",
  "body",
  "summary",
  "sql",
  "expression",
  "script",
  "code",
  "tool",
] as const;

function compactInlineText(raw: string, maxChars = MAX_TARGET_SUMMARY_CHARS): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

function indexLowerKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (!(lk in out)) out[lk] = v;
  }
  return out;
}

function pickString(byLower: Record<string, unknown>, keys: readonly string[]): { key: string; value: string } | null {
  for (const key of keys) {
    const v = byLower[key];
    if (typeof v === "string" && v.trim()) {
      return { key, value: v.trim() };
    }
  }
  return null;
}

function formatCompactValue(v: unknown, maxStrChars: number, depth = 0): string {
  if (typeof v === "string") return compactInlineText(v, maxStrChars);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const parts = v
      .slice(0, 3)
      .map((item) => formatCompactValue(item, Math.min(maxStrChars, 24), depth + 1))
      .filter(Boolean);
    if (parts.length === 0) return "";
    return `[${parts.join(", ")}${v.length > 3 ? ", …" : ""}]`;
  }
  if (v && typeof v === "object" && depth < 1) {
    const nested = formatObjectPairs(v as Record<string, unknown>, depth + 1);
    return nested ? `{${nested}}` : "";
  }
  return "";
}

function formatObjectPairs(obj: Record<string, unknown>, depth = 0): string {
  const entries = Object.entries(obj);
  const maxStrChars = entries.length > 1 ? 48 : MAX_TARGET_SUMMARY_CHARS;
  const parts: string[] = [];
  let approxLen = 0;
  for (const [key, value] of entries) {
    const formatted = formatCompactValue(value, maxStrChars, depth);
    if (!formatted) continue;
    const pair = `${key}=${formatted}`;
    parts.push(pair);
    approxLen += pair.length + 2;
    if (approxLen > MAX_TARGET_SUMMARY_CHARS) break;
  }
  return compactInlineText(parts.join(", "));
}

export function summarizeToolTarget(toolName: string, rawInput: string, locale?: Locale): string {
  const normName = toolName.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((normName === "context_compaction" || normName === "compaction") && !rawInput.trim()) {
    return "";
  }
  const obj = tryParseJSONObject(rawInput);
  if (obj) {
    const byLower = indexLowerKeys(obj);
    const subagent = pickString(byLower, ["role", "agentpath", "subagent_type"]);
    if (subagent) {
      const desc = typeof byLower.description === "string" ? byLower.description.trim() : "";
      if (subagent.key === "subagent_type" && desc) {
        return `${desc} (${subagent.value})`;
      }
      return subagent.value.replace(/\s+/g, " ");
    }
    const cmd = pickString(byLower, ["command", "cmd", "commandline"]);
    if (cmd) return cmd.value.replace(/\s+/g, " ");
    const file = pickString(byLower, ["file_path", "path", "filepath", "file", "target_file", "targetfile"]);
    if (file) {
      const start = byLower.start_line ?? byLower.startline ?? byLower.offset;
      const end = byLower.end_line ?? byLower.endline;
      const range =
        typeof start === "number" && typeof end === "number"
          ? ` (L${start}-L${end})`
          : typeof start === "number" && start > 1
            ? ` (L${start}+)`
            : "";
      return `${file.value}${range}`;
    }
    const primary = pickString(byLower, PRIMARY_TEXT_KEYS);
    if (primary) return compactInlineText(primary.value);
    const pairs = formatObjectPairs(obj);
    if (pairs) return pairs;
    return toolName || tr("工具", "Tool", locale);
  }
  const plain = rawInput.replace(/\s+/g, " ").trim();
  if (plain) return plain;
  return toolName || tr("工具", "Tool", locale);
}

function formatEditInputPayload(obj: Record<string, unknown>, rawInput: string, locale?: Locale) {
  const filePath = String(obj.file_path ?? obj.path ?? obj.filepath ?? obj.Path ?? obj.TargetFile ?? "").trim();
  const oldStr = typeof obj.old_string === "string" ? obj.old_string : typeof obj.Target === "string" ? obj.Target : typeof obj.TargetContent === "string" ? obj.TargetContent : null;
  const newStr = typeof obj.new_string === "string" ? obj.new_string : typeof obj.Replacement === "string" ? obj.Replacement : typeof obj.ReplacementContent === "string" ? obj.ReplacementContent : null;
  if (oldStr !== null && newStr !== null) {
    const diff: DiffLine[] = [];
    for (const l of oldStr.split("\n")) diff.push({ kind: "del", text: `- ${l}` });
    for (const l of newStr.split("\n")) diff.push({ kind: "add", text: `+ ${l}` });
    return { label: tr("编辑内容", "Changes", locale), text: rawInput, diff, diffPath: filePath || undefined };
  }
  if (Array.isArray(obj.Edits) || Array.isArray(obj.edits)) {
    const edits = (obj.Edits ?? obj.edits) as Array<Record<string, unknown>>;
    const diff: DiffLine[] = [];
    edits.forEach((ed, idx) => {
      if (idx > 0) diff.push({ kind: "ctx", text: "···" });
      const o = typeof ed.Target === "string" ? ed.Target : typeof ed.old_string === "string" ? ed.old_string : "";
      const n = typeof ed.Replacement === "string" ? ed.Replacement : typeof ed.new_string === "string" ? ed.new_string : "";
      if (o) for (const l of o.split("\n")) diff.push({ kind: "del", text: `- ${l}` });
      if (n) for (const l of n.split("\n")) diff.push({ kind: "add", text: `+ ${l}` });
    });
    if (diff.length > 0) return { label: tr("编辑内容", "Changes", locale), text: rawInput, diff, diffPath: filePath || undefined };
  }
  return null;
}

export function formatInputPayload(category: ToolCategory, rawInput: string, locale?: Locale): {
  label: string;
  text: string;
  isCmd?: boolean;
  diff?: DiffLine[];
  diffPath?: string;
} {
  const obj = tryParseJSONObject(rawInput);
  if (obj) {
    if (category === "subagent") {
      const lines: string[] = [];
      const addField = (label: string, ...keys: string[]) => {
        for (const k of keys) {
          const v = obj[k];
          if (typeof v === "string" && v.trim()) { lines.push(`${label}: ${v.trim()}`); return; }
        }
      };
      addField(tr("角色", "Role", locale), "Role", "role", "agentPath");
      addField(tr("类型", "Type", locale), "TypeName", "subagent_type", "tool", "kind");
      addField(tr("模型", "Model", locale), "Model", "model");
      addField(tr("强度", "Effort", locale), "reasoningEffort");
      addField(tr("说明", "Description", locale), "description");
      const prompt = typeof obj.Prompt === "string" ? obj.Prompt.trim() : typeof obj.prompt === "string" ? obj.prompt.trim() : "";
      if (prompt) { if (lines.length > 0) lines.push(""); lines.push(prompt); }
      if (lines.length > 0) return { label: tr("子代理任务", "Subagent task", locale), text: lines.join("\n") };
    }
    if (category === "shell") {
      const cmd = obj.command ?? obj.cmd ?? obj.CommandLine;
      if (typeof cmd === "string" && cmd.trim()) return { label: tr("命令", "Command", locale), text: cmd.trim(), isCmd: true };
    }
    if (category === "edit") {
      const formatted = formatEditInputPayload(obj, rawInput, locale);
      if (formatted) return formatted;
    }
    if (category === "read") {
      const lines = Object.entries(obj)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
      if (lines.length > 0) return { label: tr("读取参数", "Read parameters", locale), text: lines.join("\n") };
    }
    return { label: tr("输入参数", "Input", locale), text: JSON.stringify(obj, null, 2) };
  }
  return {
    label: category === "shell" ? tr("命令", "Command", locale) : tr("输入", "Input", locale),
    text: rawInput.trim(),
    isCmd: category === "shell",
  };
}

export function tryParseUnifiedDiff(rawOutput: string): DiffLine[] | null {
  const s = rawOutput.trim();
  if (!s) return null;
  const lines = s.split("\n");
  let addCount = 0;
  let delCount = 0;
  let hasHeader = false;
  for (const line of lines) {
    if (line.startsWith("@@ ") || line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      hasHeader = true;
    } else if (line.startsWith("+")) {
      addCount++;
    } else if (line.startsWith("-")) {
      delCount++;
    }
  }
  if (!hasHeader && (addCount === 0 || delCount === 0)) return null;
  return lines.map((line) => {
    if (line.startsWith("+") && !line.startsWith("+++")) return { kind: "add", text: line };
    if (line.startsWith("-") && !line.startsWith("---")) return { kind: "del", text: line };
    return { kind: "ctx", text: line };
  });
}

function mergeToolResultIntoTimeline(
  items: ProcessItem[],
  toolIndexById: Map<string, number>,
  unmatchedToolUseIdx: Set<number>,
  ev: ToolEvent,
  index: number,
  locale?: Locale,
  skipTargetSummary = false,
): void {
  let matchIdx: number | undefined = ev.id ? toolIndexById.get(ev.id) : undefined;
  if (matchIdx === undefined) {
    for (let j = items.length - 1; j >= 0; j--) {
      const cand = items[j];
      if (cand.kind === "tool" && unmatchedToolUseIdx.has(j) && (cand.status === "running" || cand.rawOutput === "") && (!ev.toolName || cand.toolName === ev.toolName)) {
        matchIdx = j;
        break;
      }
    }
  }
  const nextStatus: "ok" | "error" =
    ev.status === "error" || (typeof ev.exitCode === "number" && ev.exitCode !== 0) ? "error" : "ok";
  if (matchIdx !== undefined) {
    unmatchedToolUseIdx.delete(matchIdx);
    const target = items[matchIdx];
    if (target.kind === "tool") {
      target.rawOutput = ev.output ?? "";
      if (ev.images && ev.images.length > 0) target.images = target.images ? [...target.images, ...ev.images] : [...ev.images];
      target.status = nextStatus;
      if (ev.exitCode !== undefined) target.exitCode = ev.exitCode;
      if (ev.durationMs !== undefined && ev.durationMs > 0) target.durationMs = ev.durationMs;
      if (!target.toolName && ev.toolName) {
        const cls = classifyTool(ev.toolName, locale);
        target.toolName = ev.toolName;
        target.category = cls.category;
        target.verb = cls.verb;
      }
      const explicitInput = ev.input?.trim() ?? "";
      const titleInput =
        !target.rawInput && ev.toolName && ev.toolName.trim() !== target.toolName.trim()
          ? ev.toolName.trim()
          : "";
      const lateInput = explicitInput || titleInput;
      if (lateInput && (!target.rawInput || Boolean(explicitInput))) {
        target.rawInput = lateInput;
        if (!skipTargetSummary) {
          target.target = summarizeToolTarget(target.toolName, target.rawInput, locale);
        }
      }
    }
    return;
  }
  const fallbackTool = tr("工具", "Tool", locale);
  const { category, verb } = classifyTool(ev.toolName || fallbackTool, locale);
  const rawInput = ev.input ?? "";
  items.push({
    id: ev.id || `result-${index}`, kind: "tool", toolName: ev.toolName || fallbackTool,
    category, verb,
    target: skipTargetSummary ? "" : summarizeToolTarget(ev.toolName || tr("工具返回", "Tool result", locale), rawInput, locale),
    rawInput, rawOutput: ev.output ?? "",
    images: ev.images && ev.images.length > 0 ? [...ev.images] : undefined,
    status: nextStatus, exitCode: ev.exitCode, durationMs: ev.durationMs,
    count: ev.count && ev.count > 1 ? ev.count : undefined,
  });
}

/**
 * Pure function that builds an ordered, paired timeline of thinking blocks and tool calls
 * while staying backward-compatible with legacy messages that only stored flat `thinking`
 * + un-paired `toolEvents`.
 */
export function buildProcessTimeline(
  message: Pick<Message, "thinking" | "toolEvents" | "status">,
  locale?: Locale,
  opts?: { skipTargetSummary?: boolean },
): ProcessItem[] {
  const events: ToolEvent[] = message.toolEvents ?? [];
  const isStreaming = message.status === "streaming";
  const skipTargetSummary = Boolean(opts?.skipTargetSummary);
  const items: ProcessItem[] = [];
  const toolIndexById = new Map<string, number>();
  const unmatchedToolUseIdx = new Set<number>();
  let hasInlineThinking = false;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === "thinking") {
      const text = (ev.output ?? ev.input ?? "").trim();
      if (!text && !isStreaming) continue;
      hasInlineThinking = true;
      items.push({ id: ev.id || `think-${i}`, kind: "thinking", text: ev.output ?? ev.input ?? "", durationMs: ev.durationMs, running: false });
    } else if (ev.type === "tool_use") {
      const { category, verb } = classifyTool(ev.toolName, locale);
      const id = ev.id || `tool-${i}`;
      const idx = items.length;
      items.push({
        id, kind: "tool", toolName: ev.toolName, category, verb,
        target: skipTargetSummary ? "" : summarizeToolTarget(ev.toolName, ev.input ?? "", locale),
        rawInput: ev.input ?? "", rawOutput: ev.output ?? "",
        status: isStreaming ? "running" : ev.status === "error" ? "error" : "ok",
        exitCode: ev.exitCode, durationMs: ev.durationMs, timestamp: ev.timestamp,
        count: ev.count && ev.count > 1 ? ev.count : undefined,
      });
      unmatchedToolUseIdx.add(idx);
      if (ev.id) toolIndexById.set(ev.id, idx);
    } else if (ev.type === "tool_result") {
      mergeToolResultIntoTimeline(items, toolIndexById, unmatchedToolUseIdx, ev, i, locale, skipTargetSummary);
    }
  }

  if (!hasInlineThinking && message.thinking && message.thinking.trim().length > 0) {
    items.unshift({ id: "think-legacy", kind: "thinking", text: message.thinking, running: false });
  }
  if (isStreaming && items.length > 0 && items[items.length - 1].kind === "thinking") {
    (items[items.length - 1] as Extract<ProcessItem, { kind: "thinking" }>).running = true;
  }
  return items;
}

function buildCategoryPhrases(counts: Record<ToolCategory, number>, locale?: Locale): string[] {
  const phrases: string[] = [];
  if (counts.subagent > 0) {
    phrases.push(tr(`委派了 ${counts.subagent} 个子代理`, `Delegated ${counts.subagent} ${counts.subagent === 1 ? "subagent" : "subagents"}`, locale));
  }
  if (counts.shell > 0) {
    phrases.push(tr(`运行了 ${counts.shell} 个命令`, `Ran ${counts.shell} ${counts.shell === 1 ? "command" : "commands"}`, locale));
  }
  if (counts.read > 0) {
    phrases.push(tr(`读取了 ${counts.read} 个文件`, `Read ${counts.read} ${counts.read === 1 ? "file" : "files"}`, locale));
  }
  if (counts.edit > 0) {
    phrases.push(tr(`编辑了 ${counts.edit} 个文件`, `Edited ${counts.edit} ${counts.edit === 1 ? "file" : "files"}`, locale));
  }
  if (counts.search > 0) {
    phrases.push(tr(`搜索了 ${counts.search} 次`, `${counts.search} ${counts.search === 1 ? "search" : "searches"}`, locale));
  }
  if (counts.web > 0) {
    phrases.push(tr(`检索了 ${counts.web} 次网页`, `${counts.web} web ${counts.web === 1 ? "lookup" : "lookups"}`, locale));
  }
  if (counts.compaction > 0) {
    phrases.push(
      tr(
        `压缩了 ${counts.compaction} 次上下文`,
        counts.compaction === 1 ? "Compacted context" : `Compacted context ${counts.compaction} times`,
        locale,
      ),
    );
  }
  if (counts.other > 0) {
    phrases.push(tr(`调用了 ${counts.other} 次工具`, `Called ${counts.other} ${counts.other === 1 ? "tool" : "tools"}`, locale));
  }
  return phrases;
}

function summarizeLiveSubagents(
  runningSubagents: Array<Extract<ProcessItem, { kind: "tool" }>>,
  totalSubagents: number,
  phrases: string[],
  locale?: Locale,
): { text: string; meta: string; live: boolean } {
  const doneSubagents = Math.max(0, totalSubagents - runningSubagents.length);
  const meta = phrases.length > 1 ? phrases.slice(1).join(" · ") : "";
  if (runningSubagents.length >= 2) {
    const text =
      doneSubagents > 0
        ? tr(
            `${runningSubagents.length} 个子代理执行中（已完成 ${doneSubagents}/${totalSubagents}）`,
            `${runningSubagents.length} subagents running (${doneSubagents}/${totalSubagents} done)`,
            locale,
          )
        : tr(`${runningSubagents.length} 个子代理执行中`, `${runningSubagents.length} subagents running`, locale);
    return { text, meta, live: true };
  }
  const only = runningSubagents[0];
  const clipped = only.target.length > 40 ? `${only.target.slice(0, 39)}…` : only.target;
  const text =
    totalSubagents > 1
      ? tr(
          `子代理执行中（已完成 ${doneSubagents}/${totalSubagents}）· ${clipped}`,
          `Subagent running (${doneSubagents}/${totalSubagents} done) · ${clipped}`,
          locale,
        )
      : tr(`子代理执行中 · ${clipped}`, `Subagent running · ${clipped}`, locale);
  return { text, meta, live: true };
}

export function summarizeProcessTimeline(
  items: ProcessItem[],
  isStreaming: boolean,
  hasBodyContent: boolean,
  elapsedMs?: number,
  locale?: Locale,
): { text: string; meta: string; live: boolean } {
  const counts: Record<ToolCategory, number> = {
    shell: 0, read: 0, edit: 0, search: 0, web: 0, subagent: 0, compaction: 0, other: 0,
  };
  let sumItemMs = 0;
  let runningTool: Extract<ProcessItem, { kind: "tool" }> | null = null;
  const runningSubagents: Array<Extract<ProcessItem, { kind: "tool" }>> = [];
  let thinkingCount = 0;
  let failedCompactions = 0;

  for (const item of items) {
    if (item.durationMs && item.durationMs > 0) sumItemMs += item.durationMs;
    if (item.kind === "thinking") {
      thinkingCount++;
    } else {
      const n = item.count && item.count > 1 ? item.count : 1;
      if (item.category === "compaction") {
        if (item.status === "ok") counts.compaction += n;
        else if (item.status === "error") failedCompactions += n;
      } else {
        counts[item.category] += n;
      }
      if (item.status === "running") {
        runningTool = item;
        if (item.category === "subagent") runningSubagents.push(item);
      }
    }
  }
  const displayDurationMs = elapsedMs && elapsedMs > 0 ? elapsedMs : sumItemMs;
  const phrases = buildCategoryPhrases(counts, locale);
  const joined =
    phrases.length > 1
      ? tr(
          `${phrases.slice(0, -1).join("、")} 并 ${phrases[phrases.length - 1]}`,
          `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`,
          locale,
        )
      : phrases[0] ?? "";

  const live = isStreaming && (!hasBodyContent || Boolean(runningTool));
  if (live && runningSubagents.length > 0) {
    return summarizeLiveSubagents(runningSubagents, counts.subagent, phrases, locale);
  }
  if (live && runningTool) {
    if (isScheduleWaitTool(runningTool.toolName)) {
      return {
        text: formatScheduleWaitSummary(runningTool.rawInput, runningTool.timestamp, locale),
        meta: phrases.length > 0 ? phrases.join(" · ") : "",
        live: true,
      };
    }
    if (runningTool.category === "compaction") {
      return {
        text: tr("正在压缩上下文…", "Compacting context…", locale),
        meta: phrases.length > 0 ? phrases.join(" · ") : "",
        live: true,
      };
    }
    const shortTarget =
      runningTool.category === "read" || runningTool.category === "edit"
        ? basenameOf(runningTool.target.replace(/\s*\(L.*\)$/, ""))
        : runningTool.target;
    const clipped = shortTarget.length > 44 ? `${shortTarget.slice(0, 43)}…` : shortTarget;
    return {
      text: tr(
        `正在${runningTool.category === "read" ? "读取" : runningTool.category === "edit" ? "编辑" : "运行"} ${clipped}…`,
        `${runningTool.category === "read" ? "Reading" : runningTool.category === "edit" ? "Editing" : "Running"} ${clipped}…`,
        locale,
      ),
      meta: phrases.length > 0 ? phrases.join(" · ") : "",
      live: true,
    };
  }
  if (live && thinkingCount > 0 && phrases.length === 0) {
    return { text: tr("思考中…", "Thinking…", locale), meta: "", live: true };
  }
  if (joined) {
    return {
      text: joined,
      meta: live ? "" : formatStepDuration(displayDurationMs),
      live,
    };
  }
  if (!live && failedCompactions > 0) {
    return {
      text: tr("上下文压缩失败", "Context compaction failed", locale),
      meta: formatStepDuration(displayDurationMs),
      live: false,
    };
  }
  return {
    text: live ? tr("思考中…", "Thinking…", locale) : tr("已思考", "Thought", locale),
    meta: live ? "" : formatStepDuration(displayDurationMs),
    live,
  };
}

function lastNonEmptyProgressLine(raw: string): string {
  if (!raw) return "";
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t) return t;
  }
  return "";
}

/**
 * Builds the compact collapsed live preview shown beneath a live steps summary.
 * When multiple subagents are active in parallel, shows one live status line per subagent;
 * when one subagent is active, prioritizes that subagent's live output to match the summary;
 * otherwise clips the trailing live output of the active running tool.
 */
export function buildLivePreviewText(
  items: ProcessItem[],
  isLive: boolean,
  groupOpen: boolean,
  locale?: Locale,
): string {
  if (!isLive || groupOpen) return "";

  const runningSubagents: Array<Extract<ProcessItem, { kind: "tool" }>> = [];
  let runningTool: Extract<ProcessItem, { kind: "tool" }> | null = null;
  for (const item of items) {
    if (item.kind === "tool" && item.status === "running") {
      runningTool = item;
      if (item.category === "subagent") {
        runningSubagents.push(item);
      }
    }
  }

  if (runningSubagents.length >= 2) {
    const maxVisible = 6;
    const rows = runningSubagents.slice(0, maxVisible).map((sub) => {
      const label = sub.target.length > 32 ? `${sub.target.slice(0, 31)}…` : sub.target;
      const tail = lastNonEmptyProgressLine(sub.rawOutput);
      if (!tail) return `${label} · ${tr("执行中…", "Running…", locale)}`;
      const clippedTail = tail.length > 64 ? `${tail.slice(0, 63)}…` : tail;
      return `${label} · ${clippedTail}`;
    });
    if (runningSubagents.length > maxVisible) {
      const extra = runningSubagents.length - maxVisible;
      rows.push(
        tr(
          `… 另有 ${extra} 个子代理执行中`,
          `… ${extra} more ${extra === 1 ? "subagent" : "subagents"} running`,
          locale,
        ),
      );
    }
    return rows.join("\n");
  }

  if (runningSubagents.length === 1 && runningSubagents[0].rawOutput) {
    return clipLivePreviewLines(runningSubagents[0].rawOutput);
  }

  if (runningTool?.rawOutput) {
    return clipLivePreviewLines(runningTool.rawOutput);
  }
  return "";
}
