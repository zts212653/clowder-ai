import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { hasPinnedWork } from "../../lib/approvalCard";
import {
  api,
  workHTMLPreviewUrl,
  workVersionRawUrl,
  type Work,
  type WorkCardRef,
  type WorkVersion,
  type WorkTarget,
} from "../../lib/api";
import { tr } from "../../lib/i18n";
import {
  deleteCached,
  deleteCachedByPrefix,
  fetchCached,
  getCached,
  setCached,
  VIEW_CACHE_KEYS,
} from "../../lib/viewCache";
import {
  createWorkDownloadController,
  workDownloadKey,
  type WorkDownloadState,
} from "../../lib/workDownload";
import { resolveWorkFileKind, resolveWorkVersionKind } from "../../lib/workFileKind";
import { buildWorkSyncKey, resolveWorkLiveSyncState } from "../../lib/workPreviewSync";
import { useContentProvider } from "../../ui/PluginViewFrame";
import { useRelayMediaUrl } from "../../ui/RelayImage";
import { workDetailCacheKey, workTextCacheKey } from "./workFormat";

const HTML_PROBE_MAX_BYTES = 2 * 1024 * 1024;

interface UseWorkPreviewDataArgs {
  workId: string;
  initialWork: Work | null;
  initialVersion?: number | null;
  hostId?: string;
  fallbackRef?: WorkCardRef;
  htmlMode: "preview" | "source";
  onWorkResolved?: (work: Work, version: number) => void;
  onWorkUpdated?: (work: Work) => void;
  onWorkDeleted?: (workId: string) => void;
}

interface UseWorkDetailLoaderArgs {
  workId: string;
  initialWork: Work | null;
  initialVersion?: number | null;
  hostId?: string;
  fallbackRef?: WorkCardRef;
  retry: number;
  fallbackRefRef: RefObject<WorkCardRef | undefined>;
}

function readSeedWork(workId: string, hostId: string | undefined, fallback: Work | null, pinned?: WorkCardRef): Work | null {
  return pinned ? null : getCached<Work>(workDetailCacheKey(workId, hostId)) ?? fallback ?? null;
}

function useWorkDetailLoader(a: UseWorkDetailLoaderArgs) {
  const { workId, initialWork, initialVersion, hostId, fallbackRef, retry, fallbackRefRef } = a;
  const initialWorkRef = useRef<Work | null>(initialWork);
  initialWorkRef.current = initialWork;

  const seedWork = readSeedWork(workId, hostId, initialWork, fallbackRef);
  const [work, setWork] = useState<Work | null>(seedWork);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(initialVersion ?? seedWork?.latestVersion ?? null);
  const [titleDraft, setTitleDraft] = useState(seedWork?.title ?? "");

  const loadEpochRef = useRef(0);
  const prevScopeKeyRef = useRef("");
  const workRef = useRef<Work | null>(work);
  workRef.current = work;
  const selectedVersionRef = useRef<number | null>(selectedVersion);
  selectedVersionRef.current = selectedVersion;
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;

  const scopeKey = `${workId}:${initialVersion ?? ""}:${hostId ?? ""}:${fallbackRef?.workId ?? ""}:${fallbackRef?.version ?? ""}:${retry}`;
  const initialWorkSyncKey = buildWorkSyncKey(initialWork);

  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    let cancelled = false;
    const pinned = fallbackRefRef.current;
    const isScopeChange = prevScopeKeyRef.current !== scopeKey;
    prevScopeKeyRef.current = scopeKey;

    if (isScopeChange) {
      const cached = readSeedWork(workId, hostId, initialWorkRef.current, pinned);
      setWork(cached);
      if (cached) {
        setTitleDraft(cached.title);
        setSelectedVersion(initialVersion ?? cached.latestVersion);
      }
      setLoading(true);
      setError(null);
    } else if (!workRef.current) {
      setLoading(true);
    }

    void fetchCached(workDetailCacheKey(workId, hostId), () => api.getWork(workId, hostId), {
      force: Boolean(pinned || retry || !isScopeChange),
      bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
      maxBucketEntries: 24,
    })
      .then((res) => {
        if (cancelled || loadEpochRef.current !== epoch) return;
        if (pinned && !hasPinnedWork(res, pinned)) {
          setWork(null);
          setError(tr("原版本已失效", "Pinned version unavailable"));
          return;
        }
        const resolved = resolveWorkLiveSyncState({
          isScopeChange,
          prevWork: workRef.current,
          nextWork: res,
          curSelectedVersion: selectedVersionRef.current,
          curTitleDraft: titleDraftRef.current,
          initialVersion,
        });
        setWork(res);
        setError(null);
        setTitleDraft(resolved.nextTitleDraft);
        setSelectedVersion(resolved.nextSelectedVersion);
      })
      .catch((e) => {
        if (!cancelled && loadEpochRef.current === epoch && (isScopeChange || !workRef.current)) {
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled && loadEpochRef.current === epoch) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workId, initialVersion, retry, hostId, scopeKey, initialWorkSyncKey, fallbackRefRef]);

  return { work, setWork, loading, error, setError, selectedVersion, setSelectedVersion, titleDraft, setTitleDraft };
}

function useWorkDownloadState(activeWorkId: string, activeVersionNum: number) {
  const [downloadState, setDownloadState] = useState<WorkDownloadState | null>(null);
  const downloadControllerRef = useRef<ReturnType<typeof createWorkDownloadController> | null>(null);
  const downloadScopeKey =
    activeWorkId && activeVersionNum > 0 ? workDownloadKey(activeWorkId, activeVersionNum) : "";

  useEffect(() => {
    setDownloadState(null);
    if (!downloadScopeKey) {
      downloadControllerRef.current = null;
      return;
    }
    const controller = createWorkDownloadController(
      activeWorkId,
      activeVersionNum,
      api,
      (next) => setDownloadState(next),
    );
    downloadControllerRef.current = controller;
    return () => {
      if (downloadControllerRef.current === controller) {
        downloadControllerRef.current = null;
      }
      controller.dispose();
    };
  }, [downloadScopeKey, activeWorkId, activeVersionNum]);

  return {
    downloadState,
    startDownload: (target: WorkTarget) => downloadControllerRef.current?.download(target),
    handleDownloadClick: () => void downloadControllerRef.current?.download(),
    handleRevealClick: () => void downloadControllerRef.current?.reveal(),
  };
}

function useWorkTextContent({
  work,
  activeVer,
  activeKind,
  needsTextFetch,
  resolvedUrl,
  hostId,
  retry,
  htmlMode,
  fallbackRef,
  fallbackRefRef,
  setError,
}: {
  work: Work | null;
  activeVer: WorkVersion | null;
  activeKind: Work["kind"] | undefined;
  needsTextFetch: boolean;
  resolvedUrl: string;
  hostId?: string;
  retry: number;
  htmlMode: "preview" | "source";
  fallbackRef?: WorkCardRef;
  fallbackRefRef: RefObject<WorkCardRef | undefined>;
  setError: (err: string | null) => void;
}) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const textEpochRef = useRef(0);

  useEffect(() => {
    if (!work || !activeVer || !needsTextFetch || !resolvedUrl) {
      setTextContent(null);
      return;
    }
    const epoch = ++textEpochRef.current;
    let cancelled = false;
    const textKey = workTextCacheKey(work.id, activeVer.version, hostId);
    const cachedText = getCached<string>(textKey);
    if (cachedText !== undefined) {
      setTextContent(cachedText);
      setTextLoading(false);
      return;
    }
    setTextLoading(true);
    const pinned = fallbackRefRef.current;
    void fetch(resolvedUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error(tr(`加载失败 (${res.status})`, `Failed to load (${res.status})`));
        return res.text();
      })
      .then((txt) => {
        setCached(textKey, txt, {
          bucketPrefix: VIEW_CACHE_KEYS.workTextPrefix,
          maxBucketEntries: 24,
        });
        if (!cancelled && textEpochRef.current === epoch) setTextContent(txt);
      })
      .catch((e) => {
        if (!cancelled && textEpochRef.current === epoch) {
          if (pinned) {
            setError(e instanceof Error ? e.message : String(e));
            return;
          }
          const msg = e instanceof Error ? e.message : String(e);
          setTextContent(
            activeKind === "html" && htmlMode === "preview"
              ? null
              : tr(`加载内容失败：${msg}`, `Failed to load content: ${msg}`),
          );
        }
      })
      .finally(() => {
        if (!cancelled && textEpochRef.current === epoch) setTextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    work?.id,
    activeVer?.version,
    activeKind,
    needsTextFetch,
    resolvedUrl,
    hostId,
    retry,
    fallbackRef?.workId,
    fallbackRef?.version,
    fallbackRefRef,
    htmlMode,
    setError,
  ]);

  return { textContent, textLoading };
}

function useWorkPreviewMutations({
  work,
  titleDraft,
  setWork,
  setTitleDraft,
  setError,
  onWorkUpdated,
  onWorkDeleted,
}: {
  work: Work | null;
  titleDraft: string;
  setWork: (w: Work | null) => void;
  setTitleDraft: (title: string) => void;
  setError: (err: string | null) => void;
  onWorkUpdated?: (work: Work) => void;
  onWorkDeleted?: (workId: string) => void;
}) {
  const commitTitle = async () => {
    if (!work) return;
    const next = titleDraft.trim();
    if (!next || next === work.title) {
      setTitleDraft(work.title);
      return;
    }
    try {
      const updated = await api.updateWorkTitle(work.id, next);
      setCached(workDetailCacheKey(work.id), updated, {
        bucketPrefix: VIEW_CACHE_KEYS.workDetailPrefix,
        maxBucketEntries: 24,
      });
      setWork(updated);
      setTitleDraft(updated.title);
      onWorkUpdated?.(updated);
    } catch {
      setTitleDraft(work.title);
    }
  };

  const deleteCurrentWork = async () => {
    if (!work) return;
    try {
      await api.deleteWork(work.id);
      deleteCached(workDetailCacheKey(work.id));
      deleteCachedByPrefix(`${VIEW_CACHE_KEYS.workTextPrefix}${work.id}:`);
      onWorkDeleted?.(work.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return { commitTitle, deleteCurrentWork };
}

export function useWorkPreviewData(args: UseWorkPreviewDataArgs) {
  const { workId, initialWork, initialVersion, hostId, fallbackRef, htmlMode, onWorkResolved, onWorkUpdated, onWorkDeleted } = args;
  const [retry, setRetry] = useState(0);
  const fallbackRefRef = useRef<WorkCardRef | undefined>(fallbackRef);
  fallbackRefRef.current = fallbackRef;

  const detail = useWorkDetailLoader({ workId, initialWork, initialVersion, hostId, fallbackRef, retry, fallbackRefRef });
  const { work, loading, error } = detail;

  const versions = fallbackRef
    ? work?.versions?.filter((v) => v.version === initialVersion) ?? []
    : work?.versions ?? (work?.latest ? [work.latest] : []);

  const activeVer: WorkVersion | null = useMemo(() => {
    if (!versions.length) return null;
    if (detail.selectedVersion != null) {
      const hit = versions.find((v) => v.version === detail.selectedVersion);
      if (hit || initialVersion) return hit ?? null;
    }
    return versions[0];
  }, [versions, detail.selectedVersion, initialVersion]);

  useEffect(() => {
    if (!loading && !error && work?.id === workId && activeVer) onWorkResolved?.(work, activeVer.version);
  }, [loading, error, work, workId, activeVer, onWorkResolved]);

  const activeKind = useMemo(
    () => (work && activeVer ? resolveWorkVersionKind(activeVer.fileName, activeVer.mimeType, work.kind) : work?.kind),
    [work, activeVer],
  );

  const mediaUrl =
    work && activeVer && (activeVer.itemCount ?? activeVer.items?.length ?? 0) <= 1
      ? activeKind === "html" && htmlMode === "preview"
        ? workHTMLPreviewUrl(work.id, activeVer.version)
        : workVersionRawUrl(work.id, activeVer.version)
      : null;
  const media = useRelayMediaUrl(mediaUrl, hostId, retry);
  const download = useWorkDownloadState(work?.id ?? "", activeVer?.version ?? 0);
  const provider = useContentProvider(activeVer?.fileName);
  const docKind =
    work && activeKind === "doc" && activeVer
      ? resolveWorkFileKind(activeVer.fileName, activeVer.mimeType, Boolean(provider))
      : null;

  const shouldProbeHtml = Boolean(
    work && activeVer && activeKind === "html" && htmlMode === "preview" && activeVer.sizeBytes <= HTML_PROBE_MAX_BYTES,
  );
  const needsTextFetch = Boolean(
    work &&
      activeVer &&
      (docKind === "text" || docKind === "markdown" || (activeKind === "html" && (htmlMode === "source" || shouldProbeHtml))),
  );

  const { textContent, textLoading } = useWorkTextContent({
    work, activeVer, activeKind, needsTextFetch, resolvedUrl: media.resolvedUrl,
    hostId, retry, htmlMode, fallbackRef, fallbackRefRef, setError: detail.setError,
  });

  const { commitTitle, deleteCurrentWork } = useWorkPreviewMutations({
    work, titleDraft: detail.titleDraft, setWork: detail.setWork, setTitleDraft: detail.setTitleDraft,
    setError: detail.setError, onWorkUpdated, onWorkDeleted,
  });

  return {
    work, loading, error, setError: detail.setError, retry,
    triggerRetry: () => setRetry((n) => n + 1),
    selectedVersion: detail.selectedVersion, setSelectedVersion: detail.setSelectedVersion,
    versions, activeVer, activeKind, titleDraft: detail.titleDraft, setTitleDraft: detail.setTitleDraft,
    commitTitle, deleteCurrentWork, media, hostId,
    startDownload: download.startDownload,
    downloadState: download.downloadState,
    handleDownloadClick: download.handleDownloadClick,
    handleRevealClick: download.handleRevealClick,
    provider, docKind, shouldProbeHtml, textContent, textLoading,
  };
}
