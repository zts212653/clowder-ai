export type DesktopUpdateState =
  | "idle"
  | "checking"
  | "auth_required"
  | "up_to_date"
  | "available"
  | "downloading"
  | "installing"
  | "restarting"
  | "waiting_idle"
  | "error";

export type UpdateChannel = "stable" | "beta";

export type ChangelogCategory = "feature" | "improvement" | "fix";

export interface ChangelogItem {
  category: ChangelogCategory;
  text: string;
}

export interface ChangelogEntry {
  version: string;
  date?: string;
  items: ChangelogItem[];
}

export interface ChangelogResponse {
  currentVersion: string;
  fromVersion?: string;
  toVersion?: string;
  totalReleases: number;
  displayedReleases: number;
  rangeStart?: string;
  rangeEnd?: string;
  releases: ChangelogEntry[];
}

export interface UpdateReleaseNote {
  tag: string;
  name?: string;
  body?: string;
  items?: ChangelogItem[];
  htmlUrl?: string;
  publishedAt?: string;
  prerelease?: boolean;
}

export type UpdateProgressPhase =
  | "release"
  | "checksum"
  | "connecting"
  | "downloading"
  | "verifying"
  | "installing";

export type UpdateTarget = "cli" | "desktop";

export interface UpdateProgress {
  phase: UpdateProgressPhase;
  target: UpdateTarget;
  downloadedBytes: number;
  totalBytes?: number;
  bytesPerSecond: number;
  elapsedMs: number;
  idleMs?: number;
  stalled?: boolean;
}

export interface UpdateProgressEvent {
  progress: UpdateProgress;
}

export interface UpdateStatus {
  managed: boolean;
  runtimeKind: "desktop" | "server" | string;
  supportsHotHandover?: boolean;
  sourceName?: string;
  currentVersion: string;
  buildDate?: string;
  channel?: UpdateChannel;
  state: DesktopUpdateState;
  authRequired?: boolean;
  authLabel?: string;
  authHint?: string;
  available: boolean;
  latestVersion?: string;
  latestPrerelease?: boolean;
  releaseName?: string;
  releaseBody?: string;
  releaseUrl?: string;
  publishedAt?: string;
  releases?: UpdateReleaseNote[];
  canSelfUpdate: boolean;
  unsupportedReason?: string;
  workingTopics?: string[];
  progress?: UpdateProgress;
  error?: string;
  checkedAt?: string;
}

export const BETA_EXPIRY_DAYS = 14;

const DESCRIBE_SUFFIX_RE = /(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$/;
const DAY_MS = 86_400_000;

export function isPrereleaseVersion(raw?: string): boolean {
  if (!raw) return false;
  const norm = raw
    .trim()
    .replace(/^[vV]/, "")
    .split("+")[0]
    .replace(DESCRIBE_SUFFIX_RE, "");
  return /^\d+\.\d+(\.\d+)?-[0-9A-Za-z.-]+$/.test(norm);
}

export interface BetaExpiryInfo {
  expired: boolean;
  ageDays: number;
}

/**
 * Evaluates the soft shelf-life window for Beta prerelease builds using embedded buildDate.
 * Stable and local dev/commit builds never expire (returns null).
 */
export function getBetaExpiryInfo(
  currentVersion?: string,
  buildDate?: string,
  nowMs = Date.now(),
): BetaExpiryInfo | null {
  if (!isPrereleaseVersion(currentVersion)) return null;
  const raw = (buildDate || "").trim();
  if (!raw || raw.toLowerCase() === "unknown") return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || !Number.isFinite(nowMs)) return null;
  const ageDays = Math.floor((nowMs - parsed) / DAY_MS);
  if (ageDays < 0) return null;
  return { expired: ageDays >= BETA_EXPIRY_DAYS, ageDays };
}
