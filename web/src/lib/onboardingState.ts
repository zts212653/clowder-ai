import { isAgentReady, type Agent, type DetectedHarness } from "./api.ts";

export type OnboardingState =
  | "ready"
  | "no_cli"
  | "installed_unauth"
  | "ready_no_members"
  | "members_unavailable";

export interface OnboardingSnapshot {
  state: OnboardingState;
  readyAgents: Agent[];
  unavailableAgents: Agent[];
  installedHarnesses: DetectedHarness[];
  readyUnaddedHarnesses: DetectedHarness[];
  unauthInstalledHarnesses: DetectedHarness[];
}

/**
 * True only when the backend explicitly advertises interactive login methods.
 * Go serializes `CanLogin` with `json:"canLogin,omitempty"`, so an omitted field means `false`.
 */
export function canLaunchHarnessLogin(
  harness: Pick<DetectedHarness, "canLogin" | "authProvider"> | null | undefined,
): boolean {
  return harness?.canLogin === true && !harness.authProvider;
}

export function providerHint(
  h: DetectedHarness | undefined,
  L: (zh: string, en: string) => string,
): string {
  if (!h?.authProvider || h.authStatus !== "logged_out") return "";
  return [h.authProvider, h.authDetail, L(
    "请在系统环境变量或 ~/.codex/.env 中配置后重新检测",
    "Set it in your environment or ~/.codex/.env, then check again",
  )].join(" · ");
}

export function classifyOnboardingState(
  agents: readonly Agent[],
  harnesses: readonly DetectedHarness[],
): OnboardingSnapshot {
  const readyAgents = agents.filter((a) => isAgentReady(a));
  const unavailableAgents = agents.filter((a) => !isAgentReady(a));
  const installedHarnesses = harnesses.filter((h) => h.installed);
  const existingAdapters = new Set(agents.map((a) => a.adapter));
  const loggedInUnadded: DetectedHarness[] = [];
  const unknownUnadded: DetectedHarness[] = [];
  for (const h of installedHarnesses) {
    if (h.authStatus === "logged_out" || existingAdapters.has(h.id)) continue;
    if (h.authStatus === "logged_in") {
      loggedInUnadded.push(h);
    } else {
      unknownUnadded.push(h);
    }
  }
  const readyUnaddedHarnesses = [...loggedInUnadded, ...unknownUnadded];
  const unauthInstalledHarnesses = installedHarnesses.filter(
    (h) => h.authStatus === "logged_out",
  );

  let state: OnboardingState;
  if (readyAgents.length > 0) {
    state = "ready";
  } else if (agents.length > 0) {
    state = "members_unavailable";
  } else if (readyUnaddedHarnesses.length > 0) {
    state = "ready_no_members";
  } else if (unauthInstalledHarnesses.length > 0) {
    state = "installed_unauth";
  } else {
    state = "no_cli";
  }

  return {
    state,
    readyAgents,
    unavailableAgents,
    installedHarnesses,
    readyUnaddedHarnesses,
    unauthInstalledHarnesses,
  };
}
