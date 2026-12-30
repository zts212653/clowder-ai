import { useHarmonyStatus } from "../../lib/harmonyBridge";
import { Image as Photo, Camera, FolderOpen, Video, X } from "lucide-react";
import { useEffect, useRef, type ChangeEventHandler } from "react";
import { acceptAndroidVideo, isAndroidApp, prepareAndroidVideoCapture, registerAndroidBackHandler } from "../../lib/androidBridge";
import { getTopicDraft } from "../../lib/draftStore";
import { getAttachmentUploadLimitBytes } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { MobileBottomSheet } from "./MobileBottomSheet";

export function MobileAttachmentPicker({
  open,
  draftKey,
  onClose,
  onChange,
}: {
  open: boolean;
  draftKey?: string;
  onClose: () => void;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  const { L } = useI18n();
  const photo = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const title = L("添加附件", "Add attachment");
  const limitBytes = getAttachmentUploadLimitBytes(relayClient.isRelayOnlyMode());
  const limitHint = Number.isFinite(limitBytes)
    ? L(
        `公网中继每个文件最多 ${limitBytes / (1024 * 1024)} MB`,
        `Up to ${limitBytes / (1024 * 1024)} MB per file via public relay`,
      )
    : L("直连模式不限制单个文件大小", "No file size limit over direct connection");
  const harmony = useHarmonyStatus() !== "absent";
  const options = harmony ? [
    { ref: photo, Icon: Photo, label: L("从相册选择图片", "Choose photos") },
    { ref: files, Icon: FolderOpen, label: L("选择文件", "Choose files") },
  ] : [
    { ref: photo, Icon: Camera, label: L("拍照", "Take photo") },
    { ref: video, Icon: Video, label: L("录视频", "Record video") },
    { ref: files, Icon: FolderOpen, label: L("从相册或文件中选择", "Choose photos or files") },
  ];

  useEffect(() => {
    if (open && isAndroidApp()) {
      return registerAndroidBackHandler(() => { onClose(); return true; });
    }
  }, [open, onClose]);

  const onVideo: ChangeEventHandler<HTMLInputElement> = (event) => {
    const name = event.target.files?.[0]?.name;
    if (!name || !draftKey || !isAndroidApp()) return onChange(event);
    const count = getTopicDraft(draftKey).attachments.length;
    onChange(event);
    // The store adds a placeholder synchronously, unless the file or draft exceeded its limit.
    const added = getTopicDraft(draftKey).attachments[count];
    if (added?.name === name) acceptAndroidVideo(draftKey, name);
  };

  // The sheet closes on selection. Keep the inputs mounted until the native picker returns.
  return (
    <>
      <input hidden type="file" accept="image/*" multiple={harmony} capture={harmony ? undefined : "environment"} ref={photo} onChange={onChange} />
      <input hidden type="file" accept="video/*" capture="environment" ref={video} onChange={onVideo} />
      <input hidden type="file" multiple ref={files} onChange={onChange} />
      <MobileBottomSheet
        open={open}
        onClose={onClose}
        expandable={false}
        ariaLabel={title}
        header={
          <>
            <h3>{title}</h3>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </>
        }
      >
        <div className="m-bs-group">
          {options.map(({ ref, Icon, label }, index) => (
            <div key={label}>
              {index > 0 && <div className="m-bs-div" />}
              <button
                type="button"
                className="m-bs-row"
                onClick={() => {
                  if (ref === video && draftKey && isAndroidApp()) {
                    const { activeHostId, hosts } = relayClient.getSnapshot();
                    const direct = hosts.some(h => h.deviceId === activeHostId && h.online && h.sessionReady && h.via === "lan");
                    prepareAndroidVideoCapture(draftKey, direct && draftKey.startsWith(`mobile:${activeHostId}:`));
                  }
                  ref.current?.click();
                  onClose();
                }}
              >
                <span className="m-bs-row-ico"><Icon size={16} /></span>
                <span className="m-bs-row-title">{label}</span>
              </button>
            </div>
          ))}
        </div>
        <div className="m-bs-sec">{limitHint}</div>
      </MobileBottomSheet>
    </>
  );
}
