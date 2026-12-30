import { Cat, Check, Copy, Download, Pencil, Terminal } from "lucide-react";
import type { PluginInfo, UIStyle } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { ThemeAction } from "../../lib/themeEditor";

export type ThemeCardActions = { open: (a: ThemeAction, trigger: HTMLButtonElement) => void; download: (id: string) => void };

function ThumbSidebar({ isNewTopicBottom }: { isNewTopicBottom: boolean }) {
  return (
    <div className={`general-thumb-sb${isNewTopicBottom ? " is-btn-bottom" : ""}`}>
      {isNewTopicBottom ? (
        <>
          <div className="general-thumb-sb-lines">
            <span className="general-thumb-dot" />
            <span className="general-thumb-dot" />
          </div>
          <span className="general-thumb-dot is-on" />
        </>
      ) : (
        <div className="general-thumb-sb-lines">
          <span className="general-thumb-dot is-on" />
          <span className="general-thumb-dot" />
          <span className="general-thumb-dot" />
        </div>
      )}
    </div>
  );
}

export function StyleCard({
  manage,
  style,
  plugin,
  active,
  disabled,
  isNewTopicBottom,
  title,
  name,
  sub,
  onSelect,
}: {
  manage?: ThemeCardActions;
  style?: UIStyle;
  plugin?: PluginInfo;
  active: boolean;
  disabled: boolean;
  isNewTopicBottom: boolean;
  title: string;
  name: string;
  sub: string;
  onSelect: () => void;
}) {
  const isCat = style === "catcafe";
  const { L } = useI18n();
  const card = (
    <button
      type="button"
      className={`general-style-card${active ? " is-active" : ""}`}
      aria-pressed={active}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      <div
        className={`general-thumb ${plugin ? "general-thumb-package" : isCat ? "general-thumb-cat" : "general-thumb-min"}`}
        aria-hidden="true"
      >
        <ThumbSidebar isNewTopicBottom={isNewTopicBottom} />
        <div className="general-thumb-main">
          <div className="general-thumb-msg">
            <span className={`general-thumb-av ${isCat ? "is-cat" : "is-min"}`}>
              {plugin?.iconUrl ? (
                <img src={plugin.iconUrl} width={15} height={15} alt="" />
              ) : isCat ? (
                <Cat size={9} strokeWidth={2.3} />
              ) : (
                <Terminal size={9} strokeWidth={2.3} />
              )}
            </span>
            <span className="general-thumb-line" />
          </div>
          <span className="general-thumb-line is-short" />
        </div>
      </div>
      <div className="general-style-foot">
        <div className="general-style-copy">
          <span className="general-style-name">{name}</span>
          <span className="general-style-sub">{sub}</span>
        </div>
        <span className="general-check-mark" aria-hidden="true">
          <Check size={10} strokeWidth={3} />
        </span>
      </div>
    </button>
  );
  if (!manage) return card;
  const id = plugin?.id ?? style!;
  return (
    <div className="theme-card-wrap">
      {card}
      <div className="theme-card-actions">
        {plugin?.sourceType === "theme-editor" && (
          <button type="button" onClick={(e) => manage.open({ kind: "edit", id }, e.currentTarget)}>
            <Pencil size={13} />
            {L("编辑", "Edit")}
          </button>
        )}
        <button
          type="button"
          onClick={(e) => manage.open({ kind: "copy", id, template: !!style }, e.currentTarget)}
        >
          <Copy size={13} />
          {L("复制微调", "Customize copy")}
        </button>
        {plugin && (
          <button
            type="button"
            onClick={() => manage.download(id)}
            title={L("导出 ZIP，不含个人壁纸", "Export ZIP without personal wallpaper")}
          >
            <Download size={13} />
            {L("导出", "Export")}
          </button>
        )}
      </div>
    </div>
  );
}
