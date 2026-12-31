import type { Work, WorkVersion } from "../../lib/api";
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
  activeVer,
  rawUrl,
  shouldProbeHtml,
  textLoading,
  textContent,
  fit,
}: FrameProps & {
  harmony: boolean;
  shouldProbeHtml: boolean;
  textLoading: boolean;
  textContent: string | null;
  fit: ReturnType<typeof useWorkPreviewFit>;
}) {
  const { L } = useI18n();
  if (shouldProbeHtml && (harmony || textLoading) && textContent === null) {
    return (
      <div className="works-empty" role="status">
        <p>{L("正在加载作品…", "Loading work…")}</p>
      </div>
    );
  }
  if (harmony && !shouldProbeHtml) {
    return <div className="works-empty" role="status">
      {L("作品超过 8 MB，请用上方下载按钮保存原文件", "Over 8 MB. Use Download above to save the original.")}
    </div>;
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
