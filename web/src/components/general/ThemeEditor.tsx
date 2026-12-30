import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { accentColors, applyThemeEdits, colorKeys, contrast } from "../../lib/themePalette";
import { checkWallpaper, decodeWallpaper, wallpaperTypes } from "../../lib/wallpaperImage";
import { draftWallpaper, saveDraftWallpaper } from "../../lib/wallpaperPrefs";
import { ThemePreview, previewSheet, type BaseColors } from "./ThemePreview";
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

function useBackground(setError: (message: string) => void) {
  const { L } = useI18n();
  const [busy, setBusy] = useState(false);
  const [background, setBackground] = useState<Background>({ fade: 0 });
  const sequence = useRef(0);
  const imageURL = useRef("");
  useEffect(
    () => () => {
      sequence.current++;
      if (imageURL.current) URL.revokeObjectURL(imageURL.current);
    },
    [],
  );
  async function chooseImage(file: File | null) {
    const seq = ++sequence.current;
    setError("");
    setBusy(true);
    try {
      if (file && (await checkWallpaper(file)))
        throw new Error(L("请选择 20 MiB 内的 PNG、JPEG 或 WebP 图片", "Choose a PNG, JPEG or WebP up to 20 MiB"));
      const url = file ? await decodeWallpaper(file) : "";
      if (sequence.current !== seq) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (imageURL.current) URL.revokeObjectURL(imageURL.current);
      imageURL.current = url;
      setBackground({ file, url, fade: file ? 40 : 0, dirty: true });
    } catch (err) {
      if (sequence.current === seq) setError(message(err));
    } finally {
      if (sequence.current === seq) setBusy(false);
    }
  }

  async function restore(id: string) {
    const seq = sequence.current;
    const { file, fade } = await draftWallpaper(id);
    if (sequence.current !== seq) return;
    const url = file ? await decodeWallpaper(file) : "";
    if (sequence.current !== seq) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    imageURL.current = url;
    setBackground({ url, fade });
  }
  function forCopy() {
    ++sequence.current;
    if (!background.file) {
      if (imageURL.current) URL.revokeObjectURL(imageURL.current);
      imageURL.current = "";
      setBackground({ fade: 0 });
    }
  }
  function adjustFade(fade: number) {
    sequence.current++;
    setBusy(false);
    setBackground((prev) => ({ ...prev, dirty: true, fade }));
  }
  return { background, chooseImage, restore, forCopy, adjustFade, busy };
}

function useThemeDraft({ action, onCancel, onSaved }: Props) {
  const { L } = useI18n();
  const { active } = useAppearance();
  const dialog = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<Loaded>();
  const [base, setBase] = useState<BaseColors>();
  const [mode, setMode] = useState<Mode>(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const [edits, setEdits] = useState<Partial<ThemeValues>>({});
  const [name, setName] = useState("");
  const [copy, setCopy] = useState(false);
  const [error, setError] = useState("");
  const wallpaper = useBackground(setError);
  const { background, chooseImage, adjustFade } = wallpaper;
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const releaseSheet = useRef<(() => void) | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const saving = useRef(false);
  const [writing, setWriting] = useState(false);
  const alive = useRef(false);
  const busy = wallpaper.busy || writing || refreshing;
  const v = loaded?.preview;
  const values = useMemo(() => applyThemeEdits(v?.values, edits), [v, edits]);
  const importing = action.kind === "import";
  const inPlace = action.kind === "edit" && v?.editable && !copy;
  const activeID = useRef(active?.id);
  activeID.current = active?.id;
  const sync = inPlace && v.manifest.id === active?.id;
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
  useEffect(() => {
    alive.current = true;
    const abort = new AbortController();
    request.current = abort;
    async function load() {
      const preview = await inspectTheme(action, abort.signal);
      if (abort.signal.aborted) return;
      const { css: sheet, dispose } = previewSheet(preview);
      releaseSheet.current = dispose;
      const edit = action.kind === "edit" && preview.editable;
      setName(
        action.kind === "new"
          ? ""
          : edit || (action.kind === "import" && !preview.conflict)
            ? preview.manifest.name
            : preview.manifest.name + L(" 副本", " copy"),
      );
      setCopy(action.kind === "import" ? preview.conflict : !edit);
      setLoaded({ preview, sheet });
      if (edit && preview.manifest.theme.wallpaper) await wallpaper.restore(preview.manifest.id);
    }
    void load().catch((err) => {
      if (!abort.signal.aborted) setError(message(err));
    });
    return () => {
      abort.abort();
      releaseSheet.current?.();
      alive.current = false;
    };
  }, [action]);
  const close = () => {
    if (!saving.current) onCancel();
  };
  async function save(apply: boolean) {
    if (!v || saving.current || busy) return;
    setError("");
    saving.current = true;
    setWriting(true);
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
      if (alive.current) onSaved(result.id, result.name, apply && activeID.current === active?.id, warning);
    } catch (err) {
      if (!alive.current) return;
      setError(
        err instanceof ThemeRequestError
          ? message(err)
          : L(
              "没收到保存回执，主题可能已经保存。请先检查列表，再决定是否重试。",
              "No save confirmation. Check the theme list before retrying.",
            ),
      );
      if (!importing && err instanceof ThemeRequestError && err.status === 412) {
        setStale(true);
        setError(
          L(
            "原主题已变化。另存副本会保留你改过的项，其余沿用最新版。",
            "Source changed. A copy keeps your edits and takes all other settings from the latest version.",
          ),
        );
      }
      if (importing && !copy && err instanceof ThemeRequestError && err.status === 409) {
        setCopy(true);
        setName(name + L(" 副本", " copy"));
      }
    } finally {
      saving.current = false;
      if (alive.current) {
        setWriting(false);
      }
    }
  }
  async function duplicate() {
    const ctl = request.current;
    if (!v || busy || !ctl) return;
    let sourceName = v.manifest.name;
    if (stale) {
      setRefreshing(true);
      try {
        const preview = await inspectTheme(action, ctl.signal);
        if (ctl.signal.aborted) return;
        const { css: sheet, dispose } = previewSheet(preview);
        releaseSheet.current?.();
        releaseSheet.current = dispose;
        sourceName = preview.manifest.name;
        setBase(undefined);
        setLoaded({ preview, sheet });
        setStale(false);
      } catch (error) {
        if (!ctl.signal.aborted) setError(message(error));
        return;
      } finally {
        if (!ctl.signal.aborted) setRefreshing(false);
      }
    }
    setCopy(true);
    setName((n) => (n === v.manifest.name ? sourceName + L(" 副本", " copy") : n));
    wallpaper.forCopy();
    setError("");
  }
  const ready = !!v && !!base && !busy && !stale && !!name.trim();
  return {
    stale,
    refreshing,
    dialog,
    loaded,
    setBase,
    base,
    mode,
    setMode,
    values,
    setEdits,
    name,
    setName,
    copy,
    error,
    setError,
    busy,
    background,
    adjustFade,
    writing,
    v,
    importing,
    inPlace,
    sync,
    title,
    close,
    chooseImage,
    save,
    duplicate,
    ready,
  };
}

type Draft = ReturnType<typeof useThemeDraft>;
export default function ThemeEditor(props: Props) {
  const { L } = useI18n();
  const draft = useThemeDraft(props);
  const {
    dialog,
    loaded,
    setBase,
    base,
    mode,
    setMode,
    values,
    name,
    setName,
    copy,
    error,
    setError,
    background,
    writing,
    v,
    importing,
    inPlace,
    sync,
    title,
    close,
  } = draft;
  const [regions, setRegions] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const showCopyButton = !!(inPlace || draft.stale);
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
          <button type="button" aria-label={L("关闭", "Close")} disabled={writing} onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className="theme-fields" inert={writing || draft.refreshing}>
          {v && (
            <>
              <div className="theme-mode">
                <button type="button" aria-pressed={mode === "light"} onClick={() => setMode("light")}>
                  <Sun size={15} />
                  {L("浅色", "Light")}
                </button>
                <button type="button" aria-pressed={mode === "dark"} onClick={() => setMode("dark")}>
                  <Moon size={15} />
                  {L("深色", "Dark")}
                </button>
              </div>
              {importing && (
                <div className="theme-info">
                  <strong>
                    {v.manifest.name} · {v.manifest.version}
                  </strong>
                  <span>
                    {v.manifest.author || L("未署名", "Unknown author")} · {v.manifest.id} ·{" "}
                    {Object.keys(v.assets).length} {L("项资源", "assets")}
                  </span>
                  <span>
                    {L(
                      "主题能改变整个界面。请只导入可信来源，导入后不会自动切换。",
                      "Only import trusted styles. Import keeps your current theme.",
                    )}
                  </span>
                  {v.conflict && (
                    <strong role="alert">
                      {L("同名或同 ID 已存在，请改名另存。", "Name or ID in use. Save under a new name.")}
                    </strong>
                  )}
                </div>
              )}
              {v.flattened && (
                <p role="status">
                  {L(
                    "编辑记录与样式不符，将保留当前外观作为底稿。",
                    "Editor data changed. The current appearance becomes the base.",
                  )}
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
              {v && !importing && !inPlace && props.action.kind !== "new" && (
                <p className="theme-origin">
                  {L("来源", "From")} · {v.manifest.name} {v.manifest.version} · {Object.keys(v.assets).length}{" "}
                  {L("项资源", "assets")}
                </p>
              )}
              {(regions || props.action.kind === "import" || !props.action.template) && (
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
                  <ColorControls draft={draft} v={v} />
                  <ShapeControls draft={draft} />
                  <BackgroundControls draft={draft} v={v} />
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
        <ThemeFooter draft={draft} />
      </aside>
    </dialog>,
    document.body,
  );
}

function ColorControls({ draft, v }: { draft: Draft; v: Preview }) {
  const { L } = useI18n();
  const { base, values, setEdits, mode } = draft;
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
  const pal = { ...base?.[mode], ...values[mode] };
  const labels = [
    L("侧栏", "Sidebar"),
    L("纸面", "Paper"),
    L("卡片", "Card"),
    L("正文", "Text"),
    L("次要文字", "Secondary"),
    L("强调色", "Accent"),
    L("悬停", "Hover"),
    L("按钮", "Button"),
    L("分隔线", "Divider"),
  ];
  const warnings = base
    ? [
        [L("正文与纸面", "Body"), contrast(pal.ink, pal.paper)],
        [L("次要文字与侧栏", "Secondary"), contrast(pal["ink-2"], pal.shell)],
        [L("强调色与纸面", "Accent"), contrast(pal.blue, pal.paper)],
        [L("按钮文字", "Button text"), contrast(pal["blue-on-solid"] || "#ffffff", pal["blue-solid"])],
      ].filter((pair) => Number(pair[1]) < 4.5)
    : [];
  const [hexInput, setHexInput] = useState<{ key: string; text: string }>();
  return (
    <>
      <div className="theme-row">
        <span>{L("双色预设", "Both modes")}</span>
        <button type="button" onClick={() => preset("#126048", "#82e0c2")}>
          {L("松石夜读", "Pine")}
        </button>
        <button type="button" onClick={() => preset("#6d3b7a", "#dfa6ee")}>
          {L("暮山紫砂", "Plum")}
        </button>
      </div>
      <div className="theme-row">
        <strong>{mode === "light" ? L("浅色配色", "Light colors") : L("深色配色", "Dark colors")}</strong>
        <button type="button" onClick={() => setEdits((prev) => ({ ...prev, [mode]: {} }))}>
          {L("恢复本次修改前", "Reset colors")}
        </button>
      </div>
      {warnings.length > 0 && (
        <div className="theme-info" role="alert">
          {L("对比度偏低", "Low contrast")} ·{" "}
          {warnings.map(([label, n]) => label + " " + Number(n).toFixed(1) + "∶1").join(" / ")}
        </div>
      )}
      <div className="theme-colors">
        {colorKeys.map((key, i) => {
          const hex = (pal[key] || "#000000").slice(0, 7);
          const colorID = mode + key;
          const update = (next: string) => patch(key, next + (pal[key]?.slice(7) ?? ""));
          return (
            <div className="theme-swatch" key={key}>
              <label>
                {labels[i]}
                <input type="color" aria-label={labels[i]} value={hex} onChange={(e) => update(e.target.value)} />
              </label>
              <input
                type="text"
                spellCheck={false}
                aria-label={labels[i] + " HEX"}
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
      {v.aliases.some(Boolean) && (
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

function ShapeControls({ draft: { values, setEdits } }: { draft: Draft }) {
  const { L } = useI18n();
  return (
    <>
      <Choices
        label={L("圆角", "Corners")}
        value={values.radius}
        items={[
          ["", L("原样", "Default")],
          ["small", L("小", "S")],
          ["medium", L("中", "M")],
          ["large", L("大", "L")],
        ]}
        onChange={(radius) => setEdits((prev) => ({ ...prev, radius }))}
      />
      <Choices
        label={L("字体", "Font")}
        value={values.font}
        items={[
          ["", L("原样", "Default")],
          ["system", L("系统", "System")],
          ["sans", L("无衬线", "Sans")],
          ["serif", L("衬线", "Serif")],
        ]}
        onChange={(font) => setEdits((prev) => ({ ...prev, font }))}
      />
    </>
  );
}

function BackgroundControls({ draft, v }: { draft: Draft; v: Preview }) {
  const { L } = useI18n();
  const { background, chooseImage, adjustFade } = draft;
  return (
    <>
      {v.manifest.theme.wallpaper ? (
        <div className="theme-info">
          <strong>{L("本机背景 · 不随主题导出", "Local wallpaper · excluded from export")}</strong>
          <div className="theme-row">
            <label className="theme-pick">
              {L("选图片", "Choose image")}
              <input
                type="file"
                accept={wallpaperTypes}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void chooseImage(file);
                }}
              />
            </label>
            <button type="button" onClick={() => void chooseImage(null)}>
              {L("恢复默认", "Reset")}
            </button>
          </div>
          <label className="theme-row">
            {L("淡化", "Fade")} {background.fade}%
            <input
              type="range"
              min={0}
              max={100}
              value={background.fade}
              onChange={(e) => {
                adjustFade(+e.target.value);
              }}
            />
          </label>
        </div>
      ) : (
        <p>{L("这个主题未提供自定义壁纸。", "This theme does not support wallpaper.")}</p>
      )}
    </>
  );
}

function Choices({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: [string, string][];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className="theme-row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="theme-mode">
        {items.map(([key, text]) => (
          <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

function ThemeFooter({ draft }: { draft: Draft }) {
  const { L } = useI18n();
  const { writing, close, inPlace, stale, busy, duplicate, importing, sync, ready, save, copy } = draft;
  const copyButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (stale && !busy) copyButton.current?.focus();
  }, [stale, busy]);
  return (
    <footer>
      <button type="button" disabled={writing} onClick={close}>
        {L("取消", "Cancel")}
      </button>
      {(inPlace || stale) && (
        <button type="button" ref={copyButton} disabled={busy} onClick={() => void duplicate()}>
          {L("另存副本", "Save a copy")}
        </button>
      )}
      <button
        type="button"
        className={importing || sync ? "primary" : ""}
        disabled={!ready}
        onClick={() => void save(false)}
      >
        {importing
          ? copy
            ? L("改名另存", "Import copy")
            : L("确认导入", "Import")
          : sync
            ? L("保存并同步", "Save changes")
            : L("仅保存", "Save")}
      </button>
      {!importing && !sync && (
        <button type="button" className="primary" disabled={!ready} onClick={() => void save(true)}>
          {L("保存并应用", "Save & apply")}
        </button>
      )}
    </footer>
  );
}
