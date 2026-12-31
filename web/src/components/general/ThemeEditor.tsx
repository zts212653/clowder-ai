import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Checkbox } from "../../ui/Checkbox";
import { Moon, Sun, X } from "lucide-react";
import { tr, useI18n } from "../../lib/i18n";
import { useAppearance } from "../../lib/appearance";
import {
  ThemeRequestError,
  inspectTheme,
  writeTheme,
  type Mode,
  type Preview,
  type ThemeAction,
  type ThemeValues,
} from "../../lib/themeEditor";
import { accentColors, applyThemeEdits, themeColors, contrast } from "../../lib/themePalette";
import { checkWallpaper, decodeWallpaper } from "../../lib/wallpaperImage";
import { draftWallpaper, saveDraftWallpaper } from "../../lib/wallpaperPrefs";
import { ThemePreview, previewSheet, type BaseColors } from "./ThemePreview";
import { WallpaperPicker } from "./WallpaperSettings";
import "./ThemeEditor.css";

type Props = {
  action: ThemeAction;
  onCancel: () => void;
  onSaved: (id: string, name: string, apply: boolean, warning: string) => void;
};
const message = (err: unknown) =>
  err instanceof Error ? err.message : tr("操作失败，请重试", "Please try again");
type Background = { url?: string; file?: File | null; fade: number; dirty?: boolean };
type Loaded = { preview: Preview; sheet: string };

// A draft never borrows the active theme's object URL or changes its wallpaper.
function useBackground(setError: (message: string) => void) {
  const [busy, setBusy] = useState(false);
  const [background, setBackground] = useState<Background>({ fade: 0 });
  const sequence = useRef(0);
  const imageURL = useRef("");
  function replace(next: Background) {
    if (imageURL.current) URL.revokeObjectURL(imageURL.current);
    imageURL.current = next.url ?? "";
    setBackground(next);
  }
  useEffect(() => () => {
    sequence.current++;
    if (imageURL.current) URL.revokeObjectURL(imageURL.current);
  }, []);

  async function load(source: string | File | null) {
    const seq = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      const restore = typeof source === "string";
      const { file, fade } = restore ? await draftWallpaper(source) : { file: source, fade: source ? 40 : 0 };
      if (seq !== sequence.current) return;
      if (file && await checkWallpaper(file))
        throw new Error(tr("请选择 20 MiB 内的 PNG、JPEG 或 WebP 图片", "Choose a PNG, JPEG or WebP up to 20 MiB"));
      const url = file ? await decodeWallpaper(file) : "";
      if (seq === sequence.current) replace({ url, fade, ...(!restore && { file: source, dirty: true }) });
      else if (url) URL.revokeObjectURL(url);
    } catch (err) {
      if (seq === sequence.current) setError(message(err));
    } finally {
      if (seq === sequence.current) setBusy(false);
    }
  }
  return {
    background, busy, load,
    forCopy() { if (!background.file) replace({ fade: 0 }); },
    adjustFade(fade: number) { setBackground(prev => ({ ...prev, dirty: true, fade })); },
  };
}

type Controls = { values: ThemeValues; setEdits: Dispatch<SetStateAction<Partial<ThemeValues>>> };
function useThemeDraft({ action, onCancel, onSaved }: Props) {
  const { L } = useI18n();
  const { active } = useAppearance();
  const [loaded, setLoaded] = useState<Loaded>();
  const [base, setBase] = useState<BaseColors>();
  const [edits, setEdits] = useState<Partial<ThemeValues>>({});
  const [name, setName] = useState("");
  const [copy, setCopy] = useState(false);
  const [error, setError] = useState("");
  const wallpaper = useBackground(setError);
  const { background } = wallpaper;
  const [phase, setPhase] = useState<"idle" | "refreshing" | "writing">("idle");
  const [stale, setStale] = useState(false);
  const releaseSheet = useRef<(() => void) | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const saving = useRef(false);
  const busy = wallpaper.busy || phase !== "idle";
  const v = loaded?.preview;
  const values = useMemo(() => applyThemeEdits(v?.values, edits), [v, edits]);
  const importing = action.kind === "import";
  const inPlace = action.kind === "edit" && v?.editable && !copy;
  const activeID = useRef(active?.id);
  activeID.current = active?.id;
  const sync = inPlace && v.manifest.id === active?.id;
  // Opening and rebasing use one loader. Edits stay separate from the saved source.
  async function loadSource(signal: AbortSignal) {
    const preview = await inspectTheme(action, signal);
    if (signal.aborted) return;
    const { css: sheet, dispose } = await previewSheet(preview);
    if (signal.aborted) {
      dispose();
      return;
    }
    releaseSheet.current?.();
    releaseSheet.current = dispose;
    setBase(undefined);
    setLoaded({ preview, sheet });
    return preview;
  }

  useEffect(() => {
    const ctl = new AbortController();
    request.current = ctl;
    void loadSource(ctl.signal).then(preview => {
      if (!preview || ctl.signal.aborted) return;
      const edit = action.kind === "edit" && preview.editable;
      const duplicate = importing ? preview.conflict : !edit;
      const { name, theme, id } = preview.manifest;
      setCopy(duplicate);
      setName(action.kind === "new" ? "" : duplicate ? name + L(" 副本", " copy") : name);
      if (edit && theme.wallpaper) void wallpaper.load(id);
    }).catch(err => {
      if (!ctl.signal.aborted) setError(message(err));
    });
    return () => {
      ctl.abort();
      releaseSheet.current?.();
    };
  }, [action]);
  const close = () => {
    if (!saving.current) onCancel();
  };
  async function save(apply: boolean) {
    const signal = request.current?.signal;
    if (!v || !signal || saving.current || busy) return;
    setError("");
    saving.current = true;
    setPhase("writing");
    try {
      const result = await writeTheme(action, v, values, name, copy);
      let warning = "";
      if (!importing && background.dirty) {
        try {
          await saveDraftWallpaper(result.id, background.file, background.fade);
        } catch {
          warning = L(
            "主题已保存，但本机背景未完整保存，请重新设置。",
            "Theme saved. Set the local background again.",
          );
        }
      }
      if (!signal.aborted) onSaved(result.id, result.name, apply && activeID.current === active?.id, warning);
    } catch (err) {
      if (signal.aborted) return;
      if (!(err instanceof ThemeRequestError)) {
        setError(L("没收到保存回执，主题可能已经保存。请先检查列表，再决定是否重试。",
          "No save confirmation. Check the theme list before retrying."));
      } else if (!importing && err.status === 412) {
        setStale(true);
        setError(L("原主题已变化。另存副本会保留你改过的项，其余沿用最新版。",
          "Source changed. A copy keeps your edits and takes all other settings from the latest version."));
      } else {
        setError(err.message);
        if (importing && !copy && err.status === 409) {
          setCopy(true);
          setName(name + L(" 副本", " copy"));
        }
      }
    } finally {
      saving.current = false;
      if (!signal.aborted) setPhase("idle");
    }
  }

  async function duplicate() {
    const signal = request.current?.signal;
    if (!v || busy || !signal) return;
    try {
      if (stale) setPhase("refreshing");
      const source = stale ? await loadSource(signal) : v;
      if (!source || signal.aborted) return;
      setStale(false);
      setCopy(true);
      setName(n => n === v.manifest.name ? source.manifest.name + L(" 副本", " copy") : n);
      wallpaper.forCopy();
      setError("");
    } catch (err) {
      if (!signal.aborted) setError(message(err));
    } finally {
      if (!signal.aborted) setPhase("idle");
    }
  }
  const ready = !!v && !!base && !busy && !stale && !!name.trim();
  return {
    loaded, base, setBase, values, setEdits, wallpaper,
    copy, name, setName, error, setError,
    phase, busy, stale, inPlace, sync, ready,
    save, duplicate, close,
  };
}

export default function ThemeEditor(props: Props) {
  const { L } = useI18n();
  const { action } = props;
  const {
    loaded, base, setBase, values, setEdits, wallpaper,
    copy, name, setName, error, setError,
    phase, busy, stale, inPlace, sync, ready,
    save, duplicate, close,
  } = useThemeDraft(props);
  const [mode, setMode] = useState<Mode>(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const [regions, setRegions] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const v = loaded?.preview;
  const { background } = wallpaper;
  const importing = action.kind === "import";
  const writing = phase === "writing";
  const title = importing
    ? L("导入主题包", "Import theme")
    : inPlace
      ? L("编辑主题", "Edit theme")
      : action.kind === "new"
        ? L("新建主题", "New theme")
        : L("复制微调", "Customize a copy");
  // Closing after React has removed the dialog loses the previous focus target.
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const copyButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (stale && !busy) copyButton.current?.focus();
  }, [stale, busy]);
  const nameInput = useRef<HTMLInputElement>(null);
  const showCopyButton = !!(inPlace || stale);
  const offeredCopy = useRef(false);
  useLayoutEffect(() => {
    if (offeredCopy.current && !showCopyButton) nameInput.current?.focus();
    offeredCopy.current = showCopyButton;
  }, [showCopyButton]);
  return createPortal(
    <dialog
      className="theme-studio"
      ref={dialog}
      aria-label={title}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      {loaded ? (
        <ThemePreview
          key={loaded.preview.revision}
          preview={loaded.preview}
          sheet={loaded.sheet}
          mode={mode}
          values={values}
          onColors={setBase}
          onEscape={close}
          onScope={setRegions}
          image={background.url}
          fade={background.fade}
        />
      ) : (
        <div className="theme-empty">
          {error ? L("预览不可用", "Preview unavailable") : L("正在读取主题…", "Loading theme…")}
        </div>
      )}
      <aside className="theme-drawer">
        <header>
          <strong>{title}</strong>
          <span>{L("工作区预览", "Workspace preview")}</span>
          <button type="button" className="btn" aria-label={L("关闭", "Close")} disabled={writing} onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className="theme-fields" inert={phase !== "idle"}>
          {v && (
            <>
              <Choices label={L("明暗预览", "Preview mode")} value={mode} onChange={setMode}
                items={[
                  ["light", <><Sun size={15} />{L("浅色", "Light")}</>],
                  ["dark", <><Moon size={15} />{L("深色", "Dark")}</>],
                ]} />
              {importing && <ImportSummary preview={v} />}
              {v.flattened && (
                <p role="status">
                  {L("编辑记录与样式不符，将保留当前外观作为底稿。",
                    "Editor data changed. The current appearance becomes the base.")}
                </p>
              )}
              {(!importing || copy) && (
                <label className="theme-name">
                  {L("主题名称", "Theme name")}
                  <input
                    ref={nameInput}
                    value={name}
                    maxLength={64}
                    placeholder={L("为主题取个名字", "Name your theme")}
                    onChange={(e) => {
                      setName(e.target.value);
                      setError("");
                    }}
                  />
                </label>
              )}
              {!importing && !inPlace && action.kind !== "new" && (
                <p className="theme-origin">
                  {L("来源", "From")} · {v.manifest.name} {v.manifest.version} · {Object.keys(v.assets).length}{" "}
                  {L("项资源", "assets")}
                </p>
              )}
              {(regions || importing || !action.template) && (
                <p className="theme-origin">
                  {regions && L(`${regions}使用独立强调色。`, `${regions} use a separate accent. `)}
                  {L(
                    "通知、气泡等有独立配色时，会保留原色。",
                    "Custom notification and bubble colors may stay unchanged.",
                  )}
                </p>
              )}
              {sync && (
                <p>
                  {L(
                    "正在使用此主题。保存会同步更新正在使用它的窗口。",
                    "Saving updates all windows using this theme.",
                  )}
                </p>
              )}
              {!importing && base && (
                <>
                  <ColorControls base={base} mode={mode} values={values} setEdits={setEdits} linkable={v.aliases.some(Boolean)} />
                  <ShapeControls values={values} setEdits={setEdits} />
                  {v.manifest.theme.wallpaper
                    ? <BackgroundControls {...wallpaper} />
                    : <p>{L("这个主题未提供自定义壁纸。", "This theme does not support wallpaper.")}</p>}
                </>
              )}
            </>
          )}
        </div>
        {error && (
          <div role="alert" className="theme-error">
            {error}
          </div>
        )}
        <footer>
          <button type="button" className="btn" disabled={writing} onClick={close}>{L("取消", "Cancel")}</button>
          {showCopyButton && (
            <button type="button" className="btn" ref={copyButton} disabled={busy} onClick={duplicate}>
              {L("另存副本", "Save a copy")}
            </button>
          )}
          <button type="button" className={importing || sync ? "btn primary" : "btn"}
            disabled={!ready} onClick={() => save(false)}>
            {importing
              ? copy ? L("改名另存", "Import copy") : L("确认导入", "Import")
              : sync ? L("保存并同步", "Save changes") : L("仅保存", "Save")}
          </button>
          {!importing && !sync && (
            <button type="button" className="btn primary" disabled={!ready} onClick={() => save(true)}>
              {L("保存并应用", "Save & apply")}
            </button>
          )}
        </footer>
      </aside>
    </dialog>,
    document.body,
  );
}

function ImportSummary({ preview }: { preview: Preview }) {
  const { L } = useI18n();
  const { manifest, assets, conflict } = preview;
  return (
    <div className="theme-info">
      <strong>{manifest.name} · {manifest.version}</strong>
      <span>
        {manifest.author || L("未署名", "Unknown author")} · {manifest.id} · {Object.keys(assets).length} {L("项资源", "assets")}
      </span>
      <span>{L("主题能改变整个界面。请只导入可信来源，导入后不会自动切换。",
        "Only import trusted styles. Import keeps your current theme.")}</span>
      {conflict && <strong role="alert">
        {L("同名或同 ID 已存在，请改名另存。", "Name or ID in use. Save under a new name.")}
      </strong>}
    </div>
  );
}

function ColorControls({ base, mode, values, setEdits, linkable }: Controls & {
  base: BaseColors; mode: Mode; linkable: boolean;
}) {
  const { L } = useI18n();
  function patch(key: string, color: string) {
    const delta = key === "blue" ? accentColors(color, mode === "dark") : { [key]: color };
    setEdits((prev) => ({ ...prev, [mode]: { ...prev[mode], ...delta } }));
  }
  function preset(light: string, dark: string) {
    setEdits((prev) => ({
      ...prev,
      light: { ...prev.light, ...accentColors(light, false) },
      dark: { ...prev.dark, ...accentColors(dark, true) },
    }));
  }
  const pal = { ...base[mode], ...values[mode] };
  const warnings = [
    [L("正文与纸面", "Body"), contrast(pal.ink, pal.paper)],
    [L("次要文字与侧栏", "Secondary"), contrast(pal["ink-2"], pal.shell)],
    [L("强调色与纸面", "Accent"), contrast(pal.blue, pal.paper)],
    [L("按钮文字", "Button text"), contrast(pal["blue-on-solid"] || "#ffffff", pal["blue-solid"])],
  ] as const;
  const lowContrast = warnings.filter(([, ratio]) => ratio < 4.5);
  const [hexInput, setHexInput] = useState<{ key: string; text: string }>();
  return (
    <>
      <div className="theme-row">
        <span>{L("双色预设", "Both modes")}</span>
        <button type="button" className="btn" onClick={() => preset("#126048", "#82e0c2")}>
          {L("松石夜读", "Pine")}
        </button>
        <button type="button" className="btn" onClick={() => preset("#6d3b7a", "#dfa6ee")}>
          {L("暮山紫砂", "Plum")}
        </button>
      </div>
      <div className="theme-row">
        <strong>{mode === "light" ? L("浅色配色", "Light colors") : L("深色配色", "Dark colors")}</strong>
        <button type="button" className="btn" onClick={() => setEdits((prev) => ({ ...prev, [mode]: {} }))}>
          {L("恢复本次修改前", "Reset colors")}
        </button>
      </div>
      {lowContrast.length > 0 && (
        <div className="theme-info" role="alert">
          {L("对比度偏低", "Low contrast")} ·{" "}
          {lowContrast.map(([label, n]) => label + " " + n.toFixed(1) + "∶1").join(" / ")}
        </div>
      )}
      <div className="theme-colors">
        {Object.entries(themeColors(L)).map(([key, label]) => {
          const hex = (pal[key] || "#000000").slice(0, 7);
          const colorID = mode + key;
          const update = (next: string) => patch(key, next + (pal[key]?.slice(7) ?? ""));
          return (
            <div className="theme-swatch" key={key}>
              <label>
                {label}
                <input type="color" aria-label={label} value={hex} onChange={(e) => update(e.target.value)} />
              </label>
              <input
                type="text"
                spellCheck={false}
                aria-label={label + " HEX"}
                maxLength={7}
                value={hexInput?.key === colorID ? hexInput.text : hex}
                onChange={(e) => {
                  const text = e.target.value;
                  setHexInput({ key: colorID, text });
                  if (/^#?[0-9a-f]{6}$/i.test(text)) update("#" + text.slice(-6).toLowerCase());
                }}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => setHexInput(undefined)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          );
        })}
      </div>
      {linkable && (
        <Checkbox
          className="theme-link"
          checked={!values.unlinkAccent}
          onChange={(linked) => setEdits((prev) => ({ ...prev, unlinkAccent: !linked }))}
        >
          {L("让主题内关联的图标跟随强调色", "Link theme accents and icons")}
        </Checkbox>
      )}
      <label className="theme-row">
        {L("分隔线浓度", "Divider opacity")}
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round((parseInt(pal.hairline?.slice(7) || "ff", 16) * 100) / 255)}
          onChange={(e) =>
            patch(
              "hairline",
              pal.hairline.slice(0, 7) +
                Math.round(+e.target.value * 2.55)
                  .toString(16)
                  .padStart(2, "0"),
            )
          }
        />
      </label>
    </>
  );
}

function ShapeControls({ values, setEdits }: Controls) {
  const { L } = useI18n();
  const standard = L("原样", "Default");
  const groups = [
    { key: "radius", label: L("圆角", "Corners"), items: [
      ["", standard], ["small", L("小", "S")], ["medium", L("中", "M")], ["large", L("大", "L")],
    ] },
    { key: "font", label: L("字体", "Font"), items: [
      ["", standard], ["system", L("系统", "System")], ["sans", L("无衬线", "Sans")], ["serif", L("衬线", "Serif")],
    ] },
  ] as const;
  return groups.map(({ key, label, items }) => (
    <div className="theme-row" key={key}>
      <span>{label}</span>
      <Choices label={label} value={values[key]} items={items}
        onChange={value => setEdits(prev => ({ ...prev, [key]: value }))} />
    </div>
  ));
}

function BackgroundControls({ load, adjustFade, background, busy }: ReturnType<typeof useBackground>) {
  const { L } = useI18n();
  return (
    <div className="theme-info">
      <strong>{L("本机背景 · 不随主题导出", "Local wallpaper · excluded from export")}</strong>
      <div className="theme-row theme-pick">
        <WallpaperPicker onChoose={load} busy={busy} />
        <button type="button" className="btn" disabled={busy} onClick={() => load(null)}>
          {L("恢复默认", "Reset")}
        </button>
      </div>
      <label className="theme-row">
        {L("淡化", "Fade")} {background.fade}%
        <input type="range" min={0} max={100} disabled={busy} value={background.fade}
          onChange={e => adjustFade(e.target.valueAsNumber)} />
      </label>
    </div>
  );
}

function Choices<T extends string>({ label, items, value, onChange }: {
  label: string;
  items: readonly (readonly [T, ReactNode])[];
  value: T;
  onChange: (key: T) => void;
}) {
  return (
    <div className="seg theme-mode" role="group" aria-label={label}>
      {items.map(([key, text]) => (
        <button type="button" key={key} className={value === key ? "seg-btn is-active" : "seg-btn"}
          aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </div>
  );
}
