import type { Work } from "./api";

export function buildWorkSyncKey(work: Work | null | undefined): string {
  if (!work) return "";
  return `${work.id}:${work.latestVersion}:${work.updatedAt ?? ""}:${work.title}:${work.versions?.length ?? 0}`;
}

export interface WorkLiveSyncInput {
  isScopeChange: boolean;
  prevWork: Work | null;
  nextWork: Work;
  curSelectedVersion: number | null;
  curTitleDraft: string;
  initialVersion?: number | null;
}

export interface WorkLiveSyncResolution {
  nextTitleDraft: string;
  nextSelectedVersion: number;
}

/**
 * Resolves title draft and selected version when fresh work metadata arrives.
 * - On scope change: always adopts the freshly loaded title and pinned/latest version.
 * - On same-work live refresh (e.g. SSE v1 -> v2): advances selected version when user was
 *   following latest, preserves user's chosen historical version if still available, and
 *   preserves an actively edited title draft.
 */
export function resolveWorkLiveSyncState({
  isScopeChange,
  prevWork,
  nextWork,
  curSelectedVersion,
  curTitleDraft,
  initialVersion,
}: WorkLiveSyncInput): WorkLiveSyncResolution {
  const nextTitleDraft =
    isScopeChange || !prevWork || curTitleDraft === prevWork.title ? nextWork.title : curTitleDraft;

  if (initialVersion && nextWork.versions?.some((v) => v.version === initialVersion)) {
    return { nextTitleDraft, nextSelectedVersion: initialVersion };
  }
  const stillExists =
    curSelectedVersion != null && Boolean(nextWork.versions?.some((v) => v.version === curSelectedVersion));
  const shouldFollowLatest =
    isScopeChange ||
    curSelectedVersion == null ||
    !prevWork ||
    curSelectedVersion === prevWork.latestVersion ||
    !stillExists;

  return {
    nextTitleDraft,
    nextSelectedVersion: shouldFollowLatest ? nextWork.latestVersion : curSelectedVersion,
  };
}
