import type { AuthMethodSpec, LoginFlowSnapshot } from "./api";

export const LOGIN_OUTPUT_STALL_MS = 7000;

const INTERACTIVE_MENU_CUES = [
  "↑↓",
  "↵ confirm",
  "esc cancel",
  "how would you like to log in",
  "select ·",
  "press enter",
];

/**
 * Detects whether raw CLI output looks like an interactive TUI menu waiting for
 * TTY input rather than a normal OAuth URL banner.
 */
export function hasInteractiveMenuCue(output?: string): boolean {
  if (!output) return false;
  const lower = output.toLowerCase();
  return INTERACTIVE_MENU_CUES.some((cue) => lower.includes(cue));
}

/**
 * Returns true when the CLI output panel should expand automatically so the user
 * never stares at an unexplained spinner.
 */
export function shouldAutoExpandLoginOutput(
  flow: Pick<LoginFlowSnapshot, "status" | "authUrl" | "userCode" | "browserLaunched" | "output"> | null,
  outputStalled: boolean,
): boolean {
  if (!flow?.output?.trim()) return false;
  if (flow.status === "failed") return true;
  if (
    (flow.status === "starting" || flow.status === "waiting") &&
    !flow.authUrl &&
    !flow.userCode &&
    !flow.browserLaunched
  ) {
    return hasInteractiveMenuCue(flow.output) || outputStalled;
  }
  return false;
}

/**
 * Returns the canonical terminal sign-in fallback command for a CLI harness.
 */
export function terminalLoginCommandForAdapter(
  adapter: string,
  binary?: string,
  methods?: AuthMethodSpec[],
  selectedMethod?: string,
): string {
  if (methods && methods.length > 0) {
    const picked = selectedMethod
      ? methods.find((m) => m.id === selectedMethod && m.command?.trim())
      : undefined;
    const cmd = picked?.command?.trim() || methods.find((m) => m.command?.trim())?.command?.trim();
    if (cmd) return cmd;
  }
  const id = adapter.trim().toLowerCase();
  switch (id) {
    case "pi":
      return "pi auth login <provider>";
    case "devin":
      return "devin auth login";
    case "claude":
      return "claude auth login";
    case "codex":
      return "codex login";
    case "antigravity":
      return "agy login";
    case "kimi":
      return "kimi login";
    case "opencode":
      return "opencode auth login";
    case "grok":
      return "grok login";
    case "copilot":
      return "copilot login";
    case "cursor":
      return "cursor-agent login";
    case "qwen":
      return "qwen";
    case "codebuddy":
      return "codebuddy";
    case "trae":
      return "traecli login --personal";
    case "codearts":
      return "codearts auth login";
    default: {
      const bin = binary?.trim() || id || "cli";
      return `${bin} login`;
    }
  }
}

export function missingLoginCLI(mode: string, adapter?: { id: string; installed: boolean }) {
  return mode === "oauth" && adapter && !adapter.installed ? adapter.id : undefined;
}

/**
 * Returns a deduplication key (`flowId:authUrl`) when a login flow exposes an
 * OAuth URL that Clowder should automatically open once in the system browser.
 */
export function loginAutoOpenKey(
  flow: Pick<LoginFlowSnapshot, "flowId" | "status" | "authUrl" | "browserLaunched"> | null,
  lastOpenedKey: string,
): string | null {
  if (!flow) return null;
  if (flow.status !== "starting" && flow.status !== "waiting") return null;
  if (flow.browserLaunched) return null;
  const url = flow.authUrl?.trim();
  if (!url || !flow.flowId) return null;
  const key = `${flow.flowId}:${url}`;
  return key === lastOpenedKey ? null : key;
}
