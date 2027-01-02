import { useHarmonyStatus } from "../../lib/harmonyBridge";
import { Image as Photo, Camera, FolderOpen, Maximize2, Video } from "lucide-react";
import { useRef, type ChangeEventHandler } from "react";
import { acceptAndroidVideo, isAndroidApp, prepareAndroidVideoCapture } from "../../lib/androidBridge";
import { getTopicDraft } from "../../lib/draftStore";
import { getAttachmentUploadLimitBytes } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import "./MobileAttachmentPicker.css";

export function MobileAttachmentPicker({
  open,
  draftKey,
  onClose,
  onChange,
  onToggleExpand,
}: {
  open: boolean;
  draftKey?: string;
  onClose: () => void;
  onChange: ChangeEventHandler<HTMLInputElement>;
  onToggleExpand?: () => void;
}) {
  const { L } = useI18n();
  const images = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const limitBytes = getAttachmentUploadLimitBytes(relayClient.isRelayOnlyMode());
  const limitHint = Number.isFinite(limitBytes)
    ? L(
        `公网中继每个文件最多 ${limitBytes / (1024 * 1024)} MB`,
        `Up to ${limitBytes / (1024 * 1024)} MB per file via public relay`,
      )
    : L("直连模式不限制单个文件大小", "No file size limit over direct connection");
  const harmony = useHarmonyStatus() !== "absent";

  const onVideo: ChangeEventHandler<HTMLInputElement> = (event) => {
    const name = event.target.files?.[0]?.name;
    if (!name || !draftKey || !isAndroidApp()) return onChange(event);
    const count = getTopicDraft(draftKey).attachments.length;
    onChange(event);
    // The store adds a placeholder synchronously, unless the file or draft exceeded its limit.
    const added = getTopicDraft(draftKey).attachments[count];
    if (added?.name === name) acceptAndroidVideo(draftKey, name);
  };

  const triggerFileInput = (ref: React.RefObject<HTMLInputElement | null>) => {
    if (ref === video && draftKey && isAndroidApp()) {
      const { activeHostId, hosts } = relayClient.getSnapshot();
      const direct = hosts.some(
        (h) => h.deviceId === activeHostId && h.online && h.sessionReady && h.via === "lan",
      );
      prepareAndroidVideoCapture(draftKey, direct && draftKey.startsWith(`mobile:${activeHostId}:`));
    }
    ref.current?.click();
    onClose();
  };

  const tiles = [
    { id: "images", Icon: Photo, label: L("图片", "Photos"), onClick: () => triggerFileInput(images) },
    { id: "files", Icon: FolderOpen, label: L("文件", "Files"), onClick: () => triggerFileInput(files) },
    ...(!harmony
      ? [
          { id: "camera", Icon: Camera, label: L("拍照", "Camera"), onClick: () => triggerFileInput(camera) },
          { id: "video", Icon: Video, label: L("录视频", "Video"), onClick: () => triggerFileInput(video) },
        ]
      : []),
  ];

  if (onToggleExpand) {
    tiles.push({
      id: "expand",
      Icon: Maximize2,
      label: L("全屏稿纸", "Full screen"),
      onClick: () => {
        onClose();
        onToggleExpand();
      },
    });
  }

  // The tray closes on selection. Keep the inputs mounted until the native picker returns.
  return (
    <>
      <input hidden type="file" accept="image/*" multiple ref={images} onChange={onChange} />
      {!harmony && (
        <>
          <input hidden type="file" accept="image/*" capture="environment" ref={camera} onChange={onChange} />
          <input hidden type="file" accept="video/*" capture="environment" ref={video} onChange={onVideo} />
        </>
      )}
      <input hidden type="file" multiple ref={files} onChange={onChange} />
      {open && (
        <div
          className="m-plus-tray"
          role="region"
          aria-label={L("添加附件与工具", "Attachments and tools")}
        >
          <div className="m-plus-grid">
            {tiles.map(({ id, Icon, label, onClick }) => (
              <button key={id} type="button" className="m-plus-tile" onClick={onClick}>
                <span className="m-plus-tile-ico">
                  <Icon size={20} />
                </span>
                <span className="m-plus-tile-lbl">{label}</span>
              </button>
            ))}
          </div>
          <div className="m-plus-hint">{limitHint}</div>
        </div>
      )}
    </>
  );
}
