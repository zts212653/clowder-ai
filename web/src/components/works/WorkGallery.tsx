import { ChevronLeft, ChevronRight, Grid2X2 } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { workVersionRawUrl, type WorkImageItem, type WorkTarget, type WorkVersion } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { ApiError } from "../../lib/api/client";
import { galleryZipName, saveRelayWork } from "../../lib/saveWork";
import { galleryMove, galleryView, initialGallery } from "../../lib/workGallery";
import { observeHtmlThumbVisibility } from "../../lib/workThumbScale";
import { useRelayMediaUrl } from "../../ui/RelayImage";
import { WorkDownloadStatusBar } from "./WorkPreviewHeader";
import type { useWorkPreviewData } from "./useWorkPreviewData";
import { formatWorkSize } from "./workFormat";
import "./WorkGallery.css";

interface Props {
  workId: string;
  version: WorkVersion;
  items: WorkImageItem[];
  hostId?: string;
  desktop: boolean;
  download: Pick<ReturnType<typeof useWorkPreviewData>, "downloadState" | "startDownload" | "handleRevealClick">;
}

function Picture({ src, name, hostId, thumb = false, onRetry, attempt, onLoad, onFailure }: {
  attempt: number; onLoad?: () => void; onFailure?: () => void;
  src: string; name: string; hostId?: string; thumb?: boolean; onRetry?: () => void;
}) {
  const { L } = useI18n();
  const [failed, setFailed] = useState(false);
  const media = useRelayMediaUrl(src, hostId, attempt);
  useEffect(() => {
    if (media.failed || failed) onFailure?.();
  }, [media.failed, failed, onFailure]);
  if (failed || media.failed) {
    return thumb ? <span>{L("加载失败", "Failed")}</span> : <div role="status">
      {L("图片加载失败", "Image failed to load")}{" "}
      <button type="button" className="work-act-btn" onClick={onRetry}>{L("重试加载", "Retry")}</button>
    </div>;
  }
  if (media.loading) return <span role="status">…</span>;
  return <img src={media.resolvedUrl} alt={name} loading={thumb ? "lazy" : "eager"}
    decoding="async" onLoad={onLoad} onError={() => setFailed(true)} />;
}

function Thumbnail({ src, name, hostId, active, select, grid, attempt, onFailure }: {
  attempt: number; onFailure: () => void;
  src: string; name: string; hostId?: string; active: boolean; select: () => void; grid: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (ref.current) return observeHtmlThumbVisibility(ref.current, setVisible);
  }, []);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, grid]);
  return <button type="button" ref={ref} aria-label={name} title={name} aria-current={active} onClick={select}>
    {visible && <Picture thumb attempt={attempt}
      onFailure={onFailure} src={src} name={name} hostId={hostId} />}
    {grid && <span>{name}</span>}
  </button>;
}

function GalleryDownloads({ workId, version, items, desktop, hostId, index, download }: Props & { index: number }) {
  const { L } = useI18n();
  const { downloadState, startDownload, handleRevealClick } = download;
  const target = downloadState?.target ?? downloadState?.saved?.target;
  const [remoteError, setRemoteError] = useState<{ message: string; oversized: boolean } | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const filename = (t: WorkTarget) => t.bundle ? galleryZipName(version.fileName) : items[t.item - 1].name;
  const save = async (t: WorkTarget) => {
    if (busyRef.current || downloadState?.phase === "downloading") return;
    if (!relayClient.isRemoteMode()) return startDownload(t);
    setBusy(true);
    setRemoteError(null);
    try {
      await saveRelayWork(workVersionRawUrl(workId, version.version, true, t), filename(t), hostId, busyRef);
    } catch (error) {
      setRemoteError({ message: String(error), oversized: !!t.bundle && error instanceof ApiError && error.status === 413 });
    } finally {
      setBusy(false);
    }
  };
  const action = (t: WorkTarget, label: string) => {
    const cls = "work-act-btn" + (t.bundle ? " is-primary" : "");
    return desktop || relayClient.isRemoteMode()
      ? <button className={cls} type="button" disabled={busy || downloadState?.phase === "downloading"}
          onClick={() => void save(t)}>{label}</button>
      : <a className={cls} href={workVersionRawUrl(workId, version.version, true, t)} download>{label}</a>;
  };
  return <>
    <div className="work-gallery-actions">
      {action({ item: index + 1 }, L("下载当前图", "Download image"))}
      {action({ bundle: "zip" }, L("下载整套 (.zip)", "Download set (.zip)"))}
    </div>
    {remoteError && <div role="alert">{remoteError.oversized ? <>
      {L("整套压缩包超过跨机中继单次传输上限，请逐张下载。", "This ZIP exceeds the relay transfer limit. Download images individually.")}
      {action({ item: index + 1 }, L("下载当前图", "Download image"))}
    </> : remoteError.message}</div>}
    {target && downloadState?.version === version.version && downloadState.workId === workId && <WorkDownloadStatusBar activeVer={{ ...version, fileName: filename(target) }}
      activeDownload={downloadState} onDownloadClick={() => void save(target)} onRevealClick={handleRevealClick} />}
  </>;
}

export function WorkGallery(props: Props) {
  const { workId, version, items, hostId } = props;
  const { L } = useI18n();
  const [{ grid, index, attempts, thumbs }, dispatch] = useReducer(galleryView, initialGallery);
  const pictureKey = (i: number) => i + ":" + (attempts[i] ?? 0);
  const [checks, setChecks] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const current = items[index];
  const url = (i: number) => workVersionRawUrl(workId, version.version, false, { item: i + 1 });
  const go = (i: number) => {
    dispatch({ select: i });
    root.current?.focus({ preventScroll: true });
  };
  useEffect(() => { root.current?.focus({ preventScroll: true }); }, []);
  return <div ref={root} tabIndex={-1} className={"work-gallery" + (checks ? " has-checks" : "")}
    onKeyDown={(e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
      const next = galleryMove(e.key, index, items.length);
      if (next !== null) go(next);
      else if (e.key.toLowerCase() === "g") dispatch({ grid: !grid });
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
    <div className="work-gallery-tools">
      <div className="seg seg-sm">
        {[L("单张", "Single"), L("总览", "Overview")].map((label, i) =>
          <button type="button" key={label} className={"seg-btn" + (grid === !!i ? " is-active" : "")}
            aria-pressed={grid === !!i} onClick={() => dispatch({ grid: !!i })}>{label}</button>)}
      </div>
      <button type="button" className="icon-btn" aria-pressed={checks} title={L("透明棋盘", "Checkerboard")}
        aria-label={L("透明棋盘", "Checkerboard")} onClick={() => setChecks(!checks)}><Grid2X2 size={15} /></button>
      <GalleryDownloads {...props} index={index} />
    </div>
    <div className="work-gallery-info" aria-live="polite">
      <span>{index + 1} / {items.length}</span>
      <span title={current.name}>{current.name}</span>
      <span>{formatWorkSize(current.size)}</span>
    </div>
    {!grid && <div className="work-gallery-view">
      <button className="icon-btn" type="button" aria-label={L("上一张", "Previous image")}
        disabled={!index} onClick={() => go(index - 1)}><ChevronLeft size={18} /></button>
      <Picture key={pictureKey(index)} attempt={attempts[index] ?? 0} onLoad={() => dispatch({ loaded: index })}
        onRetry={() => { dispatch({ retry: index }); root.current?.focus(); }}
         src={url(index)} name={current.name} hostId={hostId} />
      <button className="icon-btn" type="button" aria-label={L("下一张", "Next image")}
        disabled={index === items.length - 1} onClick={() => go(index + 1)}><ChevronRight size={18} /></button>
    </div>}
    <div className={"work-gallery-thumbs" + (grid ? " is-grid" : "")}>
      {items.map((item, i) => <Thumbnail key={pictureKey(i) + ":" + (thumbs[i]?.generation ?? 0)} src={url(i)} hostId={hostId} name={item.name}
        attempt={attempts[i] ?? 0} onFailure={() => dispatch({ thumbFailed: i })} grid={grid} active={i === index} select={() => go(i)} />)}
    </div>
  </div>;
}
