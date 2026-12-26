import type { BrowserStatus, LibraryMCPCleanupResult, LibraryProblem, LibraryViewData } from "../../lib/api";
import type { SelectOption } from "../../ui/SelectField";

export function resolveBrowserConnState(browserStatus: BrowserStatus | null) {
  const list = browserStatus?.browsers ?? [];
  const embeddedConnected = Boolean(
    browserStatus?.embeddedConnected || list.some((b) => b.kind === "embedded"),
  );
  const extensionConnected = Boolean(
    browserStatus?.extensionConnected ||
      list.some((b) => b.kind === "extension" || (!b.kind && b.browser !== "Clowder")),
  );
  const connected = Boolean(browserStatus?.connected || embeddedConnected || extensionConnected);
  const extensionNames = list
    .filter((b) => b.kind === "extension" || (!b.kind && b.browser !== "Clowder"))
    .map((b) => b.browser)
    .filter(Boolean);
  return { embeddedConnected, extensionConnected, connected, extensionNames };
}

export type LibraryTab = "instructions" | "skills" | "mcp" | "projects";

export interface LibraryNotice {
  kind: "ok" | "warn" | "err";
  text: string;
  action?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
  };
}

export interface BrowserUninstallState {
  removeFolder: boolean;
  openChrome: boolean;
}

export function defaultBrowserUninstallState(connected: boolean): BrowserUninstallState {
  return { removeFolder: false, openChrome: connected };
}

export interface BrowserUninstallNoticeInput {
  closedTabs: number;
  folderRemoved: boolean;
  folderRemoveError?: string;
  extensionDir?: string;
}

export function formatBrowserUninstallNotice(
  res: BrowserUninstallNoticeInput,
  opts: { removeFolder: boolean },
  L: <T>(zh: T, en: T) => T,
): LibraryNotice {
  const removeFailed = opts.removeFolder && (!res.folderRemoved || Boolean(res.folderRemoveError?.trim()));
  if (removeFailed) {
    const parts = [
      L("已从各 Agent 撤回 Clowder Browser MCP", "Removed Clowder Browser MCP from all agents"),
    ];
    if (res.closedTabs > 0) {
      parts.push(L(`关闭了 ${res.closedTabs} 个托管标签`, `closed ${res.closedTabs} managed tab(s)`));
    }
    const dir = tildePath(res.extensionDir);
    const reason = res.folderRemoveError?.trim();
    const dirLabel = dir
      ? L(`本地扩展目录（${dir}）`, `local extension folder (${dir})`)
      : L("本地扩展目录", "local extension folder");
    const failPart = reason
      ? L(
          `但${dirLabel}未能删除（${reason}），请手动清理`,
          `but failed to delete ${dirLabel} (${reason}); please remove it manually`,
        )
      : L(
          `但${dirLabel}未能删除，请手动清理`,
          `but failed to delete ${dirLabel}; please remove it manually`,
        );
    return {
      kind: "err",
      text: `${parts.join(L("，", ", "))}${L("，", ", ")}${failPart}`,
    };
  }

  const parts = [
    L("已卸载 Clowder Browser 并从各 Agent 撤回", "Uninstalled Clowder Browser and removed from all agents"),
  ];
  if (res.closedTabs > 0) {
    parts.push(L(`关闭了 ${res.closedTabs} 个托管标签`, `closed ${res.closedTabs} managed tab(s)`));
  }
  if (opts.removeFolder && res.folderRemoved) {
    parts.push(L("删除了本地扩展目录", "deleted local extension folder"));
  } else if (!opts.removeFolder) {
    parts.push(L("已保留本地扩展目录", "kept local extension folder"));
  }
  return {
    kind: "ok",
    text: parts.join(L("，", ", ")),
  };
}

export type RunLibraryMutation = (
  fn: () => Promise<{ sync?: { changed: number; problems?: LibraryProblem[]; cleanup?: LibraryMCPCleanupResult }; view: LibraryViewData }>,
  okText?: string,
  opts?: { syncTarget?: string; onError?: (message: string) => void },
) => Promise<{ sync?: { changed: number; problems?: LibraryProblem[]; cleanup?: LibraryMCPCleanupResult }; view: LibraryViewData } | null>;

export function getMcpTransportOptions(L: <T>(zh: T, en: T) => T): SelectOption<"stdio" | "http" | "sse">[] {
  return [
    { value: "stdio", label: "stdio", sub: L("本地命令", "Local command") },
    { value: "http", label: "http", sub: "Streamable HTTP" },
    { value: "sse", label: "sse", sub: "SSE" },
  ];
}

export function getBrowserIdleMinPresets(L: <T>(zh: T, en: T) => T): { value: number; label: string; sub?: string }[] {
  return [
    { value: 0, label: L("不关闭", "Never"), sub: L("常驻", "Persistent") },
    { value: 5, label: L("5 分钟", "5 min"), sub: L("省内存", "Low RAM") },
    { value: 15, label: L("15 分钟", "15 min"), sub: L("推荐", "Recommended") },
    { value: 30, label: L("30 分钟", "30 min"), sub: L("宽松", "Relaxed") },
  ];
}

export function getBrowserMaxTabsPresets(L: <T>(zh: T, en: T) => T): { value: number; label: string; sub?: string }[] {
  return [
    { value: 5, label: L("5 页", "5 tabs"), sub: L("轻量", "Light") },
    { value: 10, label: L("10 页", "10 tabs"), sub: L("标准", "Standard") },
    { value: 20, label: L("20 页", "20 tabs"), sub: L("多任务", "Multitask") },
    { value: 50, label: L("50 页", "50 tabs"), sub: L("上限", "Max") },
  ];
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
}

export function detectClientBrowserHint(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const nav = navigator as Navigator & { brave?: unknown };
  const ua = nav.userAgent || "";
  if (ua.includes("Edg/")) return "edge";
  if (nav.brave || ua.includes("Brave")) return "brave";
  if (ua.includes("Vivaldi")) return "vivaldi";
  if (ua.includes("OPR/")) return "opera";
  if (ua.includes("Arc/")) return "arc";
  if (ua.includes("Chrome/")) return "chrome";
  return undefined;
}

export function tildePath(p?: string): string {
  if (!p) return "";
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

export function firstContentLine(text: string): string {
  for (const line of (text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}

export function instrSetSummary(text: string, builtinSummary?: string): string {
  const summary = (builtinSummary || "").trim();
  if (summary) return summary;
  return firstContentLine(text);
}

export const PROBLEM_CODE_SKILL_UNMANAGED = "skill_unmanaged";
export const ERR_CODE_SKILL_EXISTS = "skill_exists";

const DISMISSED_PROBLEMS_KEY = "clowder:library:dismissedProblems";
let dismissedProblemsMemory: Set<string> | null = null;

export function libraryProblemKey(p: LibraryProblem): string {
  const base = `${p.code ?? ""}|${p.kind}|${p.scope}|${p.item ?? ""}|${p.path ?? ""}`;
  if (p.code === PROBLEM_CODE_SKILL_UNMANAGED) {
    return base;
  }
  return `${base}|${p.error}`;
}

export function loadDismissedProblemKeys(): Set<string> {
  if (dismissedProblemsMemory) {
    return new Set(dismissedProblemsMemory);
  }
  const out = new Set<string>();
  try {
    if (typeof sessionStorage !== "undefined") {
      const raw = sessionStorage.getItem(DISMISSED_PROBLEMS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string") out.add(item);
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  dismissedProblemsMemory = new Set(out);
  return out;
}

export function saveDismissedProblemKeys(keys: Set<string>): void {
  dismissedProblemsMemory = new Set(keys);
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(DISMISSED_PROBLEMS_KEY, JSON.stringify([...keys]));
    }
  } catch {
    // ignore storage errors
  }
}

export function pruneDismissedProblemKeys(
  dismissed: Set<string>,
  problems: LibraryProblem[],
): { next: Set<string>; changed: boolean } {
  if (dismissed.size === 0) {
    return { next: dismissed, changed: false };
  }
  const active = new Set(problems.map(libraryProblemKey));
  const next = new Set<string>();
  let changed = false;
  for (const key of dismissed) {
    if (active.has(key)) {
      next.add(key);
    } else {
      changed = true;
    }
  }
  return { next: changed ? next : dismissed, changed };
}

export function libraryProblemTargetAgents(p: LibraryProblem): string[] {
  if (p.agents && p.agents.length > 0) {
    return [...new Set(p.agents)];
  }
  return p.scope ? [p.scope] : [];
}

export function libraryBackupHint(dir?: string): string {
  if (!dir) return "~/.clowder-l/library/backups/";
  const normalized = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  return `${normalized}/backups/`;
}
