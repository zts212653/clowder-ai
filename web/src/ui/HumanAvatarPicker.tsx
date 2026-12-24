import { Camera, X } from "lucide-react";
import { useRef, useState } from "react";
import { resizeImageToHumanAvatarDataURL } from "../lib/humanAvatar";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE } from "./AgentAvatar";
import { HumanAvatar } from "./HumanAvatar";

export interface HumanAvatarPickerProps {
  name?: string;
  avatar?: string;
  seed?: string;
  size?: number;
  disabled?: boolean;
  onChangeAvatar: (nextAvatar: string) => Promise<void> | void;
  onError?: (message: string) => void;
}

export function HumanAvatarPicker({
  name,
  avatar,
  seed,
  size = AVATAR_SIZE.hero,
  disabled = false,
  onChangeAvatar,
  onError,
}: HumanAvatarPickerProps) {
  const { L } = useI18n();
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasCustomAvatar = (avatar ?? "").trim() !== "";
  const radius = Math.max(6, Math.round(size * 0.27));

  const reportError = (err: unknown, fallback: string) => {
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : fallback;
    onError?.(msg);
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    setBusy(true);
    try {
      const dataUrl = await resizeImageToHumanAvatarDataURL(file);
      await onChangeAvatar(dataUrl);
    } catch (err) {
      reportError(err, L("图片处理失败，请更换图片重试", "Failed to process image"));
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (disabled || busy) return;
    setBusy(true);
    try {
      await onChangeAvatar("");
    } catch (err) {
      reportError(err, L("头像恢复失败，请重试", "Failed to reset avatar"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="human-avatar-picker">
      <button
        type="button"
        className={`human-avatar-trigger${busy ? " is-busy" : ""}`}
        style={{ borderRadius: radius }}
        disabled={disabled || busy}
        title={
          hasCustomAvatar
            ? L("点击更换头像图片", "Click to upload a new avatar image")
            : L("点击上传头像图片", "Click to upload an avatar image")
        }
        aria-label={
          hasCustomAvatar
            ? L("更换头像图片", "Change avatar image")
            : L("上传头像图片", "Upload avatar image")
        }
        onClick={() => fileInputRef.current?.click()}
      >
        <HumanAvatar name={name} avatar={avatar} seed={seed} size={size} />
        <span className="human-avatar-hover" aria-hidden="true">
          <Camera size={15} strokeWidth={2} />
        </span>
      </button>

      {hasCustomAvatar && (
        <button
          type="button"
          className="human-avatar-clear"
          disabled={disabled || busy}
          title={L("恢复默认首字头像", "Restore default initial avatar")}
          aria-label={L("恢复默认首字头像", "Restore default initial avatar")}
          onClick={() => void handleReset()}
        >
          <X size={10} strokeWidth={2.5} />
        </button>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          e.target.value = "";
          void handleFileChange(file);
        }}
      />
    </div>
  );
}
