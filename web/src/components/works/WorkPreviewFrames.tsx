import type { Work, WorkVersion } from "../../lib/api";
import { interceptRemoteDownloadClick } from "../../lib/desktopDownload";
import { useI18n } from "../../lib/i18n";
import type { useWorkPreviewFit } from "./useWorkPreviewFit";
import { WorkLinkPrompt } from "./WorkLinkPrompt";

type FrameProps = { work: Work; activeVer: WorkVersion; rawUrl: string };

export function WorkPreviewPdfStage({ work, activeVer, rawUrl }: FrameProps) {
  return <iframe key={`${work.id}-${activeVer.version}-pdf`} src={rawUrl} title={work.title} className="work-detail-iframe" />;
}

export function WorkPreviewHtmlStage({
  work,
  harmony,
  remoteHtml = false,
  activeVer,
  rawUrl,
  downloadUrl = "",
  shouldProbeHtml,
  textContent,
  fit,
}: FrameProps & {
  harmony: boolean;
  remoteHtml?: boolean;
  downloadUrl?: string;
  shouldProbeHtml: boolean;
  textLoading?: boolean;
  textContent: string | null;
  fit: ReturnType<typeof useWorkPreviewFit>;
}) {
  const { L } = useI18n();
  const inlineOnly = harmony || remoteHtml;
  if (shouldProbeHtml && textContent === null) {
    return (
      <div className="works-empty" role="status">
        <p>{L("正在加载作品…", "Loading work…")}</p>
      </div>
    );
  }
  if (inlineOnly && (!shouldProbeHtml || fit.htmlPreviewSrcDoc === null)) {
    const limitMB = harmony ? 8 : 16;
    return (
      <div className="works-empty" role="status">
        <p>
          {L(
            `作品超过 ${limitMB} MB，请下载后查看原文件`,
            `Over ${limitMB} MB. Download to view the original file.`,
          )}
        </p>
        {downloadUrl && (
          <a
            className="work-act-btn is-primary"
            href={downloadUrl}
            download={activeVer.fileName}
            onClick={(e) => {
              interceptRemoteDownloadClick(e, downloadUrl, activeVer.fileName);
            }}
          >
            {L("下载文件", "Download")}
          </a>
        )}
      </div>
    );
  }
  const scaledBox =
    fit.htmlFit.scaled && fit.htmlFit.scaledWidth && fit.htmlFit.scaledHeight
      ? { width: fit.htmlFit.scaledWidth, height: fit.htmlFit.scaledHeight }
      : undefined;
  return (
    <div className={scaledBox ? "work-fit-frame-wrap" : "work-fit-frame-plain"} style={scaledBox}>
      <iframe
        ref={fit.htmlIframeRef}
        key={`frame-${work.id}-${activeVer.version}`}
        src={harmony ? "/work-frame.html" : fit.htmlPreviewSrcDoc === null ? rawUrl : undefined}
        srcDoc={harmony ? undefined : fit.htmlPreviewSrcDoc ?? undefined}
        title={work.title}
        className="work-detail-iframe"
        style={
          fit.htmlFit.scaled && fit.htmlFit.virtualWidth && fit.htmlFit.virtualHeight
            ? {
                width: fit.htmlFit.virtualWidth,
                height: fit.htmlFit.virtualHeight,
                transform: `scale(${fit.htmlFit.scale})`,
              }
            : undefined
        }
        sandbox={harmony ? "allow-scripts" : "allow-scripts allow-downloads"}
        allowFullScreen
        allow="fullscreen *"
      />
      {harmony && fit.htmlPreviewSrcDoc !== null && (
        <WorkLinkPrompt key={`prompt-${work.id}-${activeVer.version}`} frame={fit.htmlIframeRef} html={fit.htmlPreviewSrcDoc} />
      )}
    </div>
  );
}
