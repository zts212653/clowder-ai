import { ImagePlus, RotateCcw } from "lucide-react";
import { useId, useRef, useSyncExternalStore } from "react";
import { useAppearanceFeature } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import { wallpaperTypes } from "../../lib/wallpaperImage";
import { changeWallpaper, getWallpaper, setTransparency, subscribeWallpaper } from "../../lib/wallpaperPrefs";
import "./WallpaperSettings.css";

export function WallpaperSettings() {
  const enabled = useAppearanceFeature("wallpaper");
  return enabled ? <WallpaperControls /> : null;
}

export function WallpaperPicker({ onChoose, busy, hasImage = false }: {
  onChoose: (file: File) => void; busy: boolean; hasImage?: boolean;
}) {
  const { L } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const choose = hasImage ? L("更换图片", "Change image") : L("选择图片", "Choose image");
  return (
    <>
      <input ref={input} type="file" hidden accept={wallpaperTypes} aria-label={choose}
        onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) onChoose(file);
        }} />
      <button type="button" className="btn btn-sm wallpaper-choose" disabled={busy} onClick={() => input.current?.click()}>
        <ImagePlus size={15} aria-hidden="true" />
        {busy ? L("处理中…", "Loading…") : choose}
      </button>
    </>
  );
}

function WallpaperControls() {
  const { L } = useI18n();
  const { hasImage, transparency, busy, error } = useSyncExternalStore(subscribeWallpaper, getWallpaper, getWallpaper);
  const slider = useId();
  const reset = L("恢复默认背景", "Reset background");
  const hint = L("数值越高，背景越淡", "Higher values fade the background");
  const messages = {
    type: L("请选择 JPG、PNG 或 WebP 图片。", "Choose a JPG, PNG or WebP image."),
    size: L("请选择不超过 20 MB 的图片。", "Choose an image up to 20 MB."),
    invalid: L("无法打开这张图片，请换一张。", "Could not open this image. Try another."),
    storage: L("本机保存失败，请检查浏览器的存储权限和可用空间。", "Could not save. Check browser permissions and available storage."),
    read: L("无法读取已保存的背景，请重新选择图片。", "Could not load the saved background. Choose an image again."),
  };
  return (
    <div className="inset-group wallpaper-settings" role="group" aria-label={L("背景设置", "Wallpaper settings")}>
      <div className="wallpaper-controls">
        <span className="wallpaper-sample" aria-hidden="true" />
        <div className="general-row-inline wallpaper-title">
          <span className="general-row-title">{L("背景图片", "Background image")}</span>
          <span className="general-row-hint">{L("仅保存在本机", "Stored on this device")}</span>
        </div>
        <div className="wallpaper-actions">
          {(hasImage || transparency > 0 || error) && (
            <button
              type="button"
              className="btn btn-sm ghost wallpaper-reset"
              aria-label={reset}
              title={reset}
              disabled={busy}
              onClick={() => {
                void changeWallpaper(null);
                document.getElementById(slider)?.focus({ preventScroll: true });
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{L("恢复默认", "Reset")}</span>
            </button>
          )}
          <WallpaperPicker onChoose={changeWallpaper} busy={busy} hasImage={hasImage} />
        </div>
        <div className="general-row-inline wallpaper-label">
          <label htmlFor={slider} className="general-row-title">{L("背景透明度", "Transparency")}</label>
          <span className="general-row-hint" id={slider + "-hint"}>{hint}</span>
        </div>
        <div className="wallpaper-slider">
          <div className="font-step-track">
            <span className="font-step-bg" />
            <span className="font-step-fill" style={{ width: transparency + "%" }} />
            <input
              type="range" className="font-step-range" min={0} max={100} step={1} id={slider}
              aria-describedby={slider + "-hint"} aria-valuetext={transparency + "%"}
              value={transparency} onChange={e => setTransparency(e.currentTarget.valueAsNumber)}
            />
          </div>
          <output htmlFor={slider}>{transparency}%</output>
        </div>
      </div>
      {error && <div role="alert" className="wallpaper-error">{messages[error]}</div>}
    </div>
  );
}
