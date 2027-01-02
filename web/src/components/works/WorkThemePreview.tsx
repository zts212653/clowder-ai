import { Eye, Palette } from "lucide-react";
import { useThemeSourcePreview } from "../../lib/useThemeSourcePreview";
import { useAppearance } from "../../lib/appearance";
import { useI18n } from "../../lib/i18n";
import type { ThemePaletteSwatch } from "../../lib/themeTryOn";
import "./WorkThemePreview.css";

interface WorkThemePreviewProps {
  sourceUrl: string;
  fileName: string;
  onInvalid: () => void;
}

function SwatchRow({ label, swatch }: { label: string; swatch?: ThemePaletteSwatch }) {
  if (!swatch) return null;
  const colors = [swatch.shell, swatch.paper, swatch.ink, swatch.blue].filter(Boolean) as string[];
  if (colors.length === 0) return null;
  return (
    <div className="work-theme-swatch-row">
      <span className="work-theme-swatch-label">{label}</span>
      <span className="work-theme-swatch-dots">
        {colors.map((c, idx) => (
          <span
            key={`${label}-${idx}`}
            className="work-theme-dot"
            style={{ background: c }}
            title={c}
          />
        ))}
      </span>
    </div>
  );
}

export function WorkThemePreview({ sourceUrl, fileName, onInvalid }: WorkThemePreviewProps) {
  const { L } = useI18n();
  const { active } = useAppearance();
  const { preview, loading, isTrying, starting, handleTryOn } = useThemeSourcePreview(
    sourceUrl,
    "work",
    onInvalid,
  );

  if (loading) {
    return (
      <div className="works-empty">
        <p>{L("正在校验主题包…", "Inspecting theme package…")}</p>
      </div>
    );
  }
  if (!preview) return null;

  const isCurrentActive = active?.id === preview.manifest.id;
  const assetCount = Object.keys(preview.assets ?? {}).length;

  return (
    <div className="work-theme-stage">
      <div className="unit-box work-theme-card">
        <div className="work-theme-head">
          <span className="work-theme-icon" aria-hidden="true">
            <Palette size={20} strokeWidth={1.75} />
          </span>
          <div className="work-theme-title-col">
            <div className="work-theme-name">{preview.manifest.name}</div>
            <div className="work-theme-meta">
              <span>{preview.manifest.id}</span>
              <span>v{preview.manifest.version}</span>
              {preview.manifest.author && <span>{preview.manifest.author}</span>}
              {assetCount > 0 && <span>{L(`${assetCount} 个资源`, `${assetCount} assets`)}</span>}
              {isCurrentActive && <span className="work-theme-active-tag">{L("当前使用中", "Active")}</span>}
            </div>
          </div>
          <button
            type="button"
            className={isTrying ? "btn btn-sm" : "btn btn-sm primary"}
            disabled={starting}
            onClick={() => void handleTryOn()}
          >
            <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {isTrying
                ? L("结束试穿", "Stop try-on")
                : starting
                  ? L("加载中…", "Loading…")
                  : L("真实界面试穿", "Try on live UI")}
            </span>
          </button>
        </div>

        {preview.manifest.description && (
          <p className="work-theme-desc">{preview.manifest.description}</p>
        )}

        {preview.swatches && (
          <div className="work-theme-swatches">
            <SwatchRow label={L("浅色", "Light")} swatch={preview.swatches.light} />
            <SwatchRow label={L("深色", "Dark")} swatch={preview.swatches.dark} />
          </div>
        )}

        <div className="work-theme-foot">
          <span>
            {L(
              "试穿仅临时作用于当前界面，25 秒未确认或按 Esc 自动还原；不满意可直接引用本作品让猫猫微调叠版。",
              "Try-on is temporary and auto-restores after 25s or Esc. Quote this work to iterate with your cat.",
            )}
          </span>
          <span className="work-theme-file">{fileName}</span>
        </div>
      </div>
    </div>
  );
}
