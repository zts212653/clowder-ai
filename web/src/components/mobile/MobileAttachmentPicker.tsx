import { Camera, FolderOpen, Video, X } from "lucide-react";
import { useEffect, useRef, type ChangeEventHandler } from "react";
import { isAndroidApp, registerAndroidBackHandler } from "../../lib/androidBridge";
import { getAttachmentUploadLimitBytes } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { MobileBottomSheet } from "./MobileBottomSheet";

export function MobileAttachmentPicker({
  open,
  onClose,
  onChange,
}: {
  open: boolean;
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
  const options = [
    { ref: photo, Icon: Camera, label: L("拍照", "Take photo") },
    { ref: video, Icon: Video, label: L("录视频", "Record video") },
    { ref: files, Icon: FolderOpen, label: L("从相册或文件中选择", "Choose photos or files") },
  ];

  useEffect(() => {
    if (open && isAndroidApp()) {
      return registerAndroidBackHandler(() => { onClose(); return true; });
    }
  }, [open, onClose]);

  // The sheet closes on selection. Keep the inputs mounted until the native picker returns.
  return (
    <>
      <input hidden type="file" accept="image/*" capture="environment" ref={photo} onChange={onChange} />
      <input hidden type="file" accept="video/*" capture="environment" ref={video} onChange={onChange} />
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
