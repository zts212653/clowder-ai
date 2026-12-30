import { useEffect, useRef, useState } from "react";
import { tr } from "../../lib/i18n";
import type { Mode, Palette, Preview, ThemeValues } from "../../lib/themeEditor";
import { asset, themeSource, validateThemeRules } from "../../lib/themeSheet";
import { colorKeys } from "../../lib/themePalette";
import tokens from "../../styles/tokens.css?inline";
import sample from "./ThemePreview.css?inline";

const mime: Record<string, string> = {
  woff2: "font/woff2",
  png: "image/png",
  webp: "image/webp",
  svg: "image/svg+xml",
};
export function previewSheet(v: Preview) {
  const { css, files } = themeSource(v.css, v.manifest.id);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  validateThemeRules(sheet, v.manifest.id);
  // One URL per distinct asset. Repeated background declarations must never
  // multiply several MiB of base64 into the stylesheet.
  const urls = new Map<string, string>();
  const dispose = () => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };
  try {
    for (const key of files) {
      if (!v.assets[key]) throw new Error(tr("主题资源缺失", "Missing theme asset"));
      const data = Uint8Array.from(atob(v.assets[key]), (c) => c.charCodeAt(0));
      const resource = new Blob([data], { type: mime[key.split(".").pop()!] });
      urls.set(key, URL.createObjectURL(resource));
    }
    return { css: css.replace(asset, (_, key: string) => 'url("' + urls.get(key) + '")'), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

// A separate, scriptless document with sample content only. Never interpolate
// imported text into HTML. Theme files cannot style the editor or the host.
function samplePage() {
  const L = tr;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src blob:; img-src blob:; base-uri 'none'; form-action 'none'"><style id="base"></style><style id="package"></style></head>
  <body><div class="sample"><aside class="sidebar"><b>Clowder Air</b>
  <button class="sb-new-topic-btn" disabled><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2v12M2 8h12"/></svg>${L("新话题", "New topic")}</button>
  <small>${L("置顶", "Pinned")}</small><nav>${L("自定义主题", "Custom theme")}</nav><small>${L("本周计划", "Weekly plan")}</small><small>${L("阅读笔记", "Reading notes")}</small><small>${L("最近", "Recent")}</small><small>${L("窗边的光", "Window light")}</small><small class="nav-rail">${L("设置", "Settings")}</small></aside>
  <main><header class="chat-topbar">${L("自定义主题 · 示例对话", "Custom theme · Sample chat")}</header><section>
  <article class="mine"><strong>${L("我", "Me")}</strong>　<small>16:27</small><br>${L("想看看新配色在对话里的效果。", "Show me these colors in a conversation.")}</article>
  <article><strong>${L("外观预览", "Appearance")}</strong>　<small>16:28</small><br>${L("试试换个强调色，看看新话题和发送按钮。", "Change the accent to preview the buttons.")}<pre></pre><small class="hint">${L("切到深色，试试代码和次要文字能不能看清。", "Try dark mode to check code and secondary text.")}</small></article></section>
  <footer><textarea aria-label="${L("示例草稿", "Example draft")}" rows="2">${L("这是一条未发送的示例草稿。", "This is an unsent example draft.")}</textarea>
  <button disabled>${L("发送", "Send")}</button></footer></main></div></body></html>`;
}
const radii: Record<string, number[]> = { small: [4, 6, 10], medium: [6, 9, 14], large: [8, 13, 20] };
const fonts: Record<string, string> = {
  system: "system-ui,sans-serif",
  serif: "ui-serif,Georgia,serif",
  sans: '"Noto Sans SC Variable",sans-serif',
};
export type BaseColors = Record<Mode, Palette>;
function readColors(doc: Document, mode: Mode): Palette {
  const root = doc.documentElement;
  root.dataset.theme = mode;
  const probe = doc.createElement("i");
  root.appendChild(probe);
  const colors: Palette = {};
  for (const key of [...colorKeys, "blue-on-solid"]) {
    probe.style.setProperty("color", "var(--" + key + ")", "important");
    const color = doc.defaultView!.getComputedStyle(probe).color;
    const nums = color.match(/[\d.]+/g)?.map(Number) ?? [];
    if (!color.startsWith("rgb")) {
      const canvas = doc.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        colors[key] =
          "#" +
          Array.from(pixel.slice(0, pixel[3] === 255 ? 3 : 4), (n) => n.toString(16).padStart(2, "0")).join("");
        continue;
      }
    }
    const [r, g, b, a = 1] = nums;
    if (nums.length >= 3)
      colors[key] =
        "#" +
        [r, g, b, ...(a < 1 ? [255 * a] : [])]
          .map((n) => Math.round(Math.min(n, 255)).toString(16).padStart(2, "0"))
          .join("");
  }
  probe.remove();
  return colors;
}
interface Props {
  preview: Preview;
  sheet: string;
  mode: Mode;
  values: ThemeValues;
  image?: string;
  fade: number;
  onColors: (p: BaseColors) => void;
  onEscape: () => void;
  onScope: (areas: string) => void;
}
export function ThemePreview({ preview, sheet, mode, values, image, fade, onColors, onEscape, onScope }: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  const [page] = useState(samplePage);
  // Events in the script-free frame do not bubble to the containing dialog.
  useEffect(() => {
    if (!doc) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      onEscape();
    };
    doc.addEventListener("keydown", escape);
    return () => doc.removeEventListener("keydown", escape);
  }, [doc, onEscape]);
  useEffect(() => {
    if (!doc) return;
    doc.documentElement.dataset.airTheme = preview.manifest.id;
    doc.getElementById("base")!.textContent = tokens + "\n" + sample;
    doc.getElementById("package")!.textContent = sheet;
    onColors({ light: readColors(doc, "light"), dark: readColors(doc, "dark") });
  }, [doc, preview, sheet, onColors]);
  useEffect(() => {
    if (!doc) return;
    const root = doc.documentElement;
    root.dataset.theme = mode;
    root.toggleAttribute("data-air-wallpaper", !!image);
    const style = root.style;
    style.cssText = "";
    const pal = values[mode] ?? {};
    for (const [k, v] of Object.entries(pal)) style.setProperty("--" + k, v);
    const alias = preview.aliases[mode === "dark" ? 1 : 0];
    if (!values.unlinkAccent && alias && pal.blue) style.setProperty(alias, pal.blue);
    radii[values.radius]?.forEach((n, i) => style.setProperty("--r-" + ["sm", "md", "lg"][i], n + "px"));
    if (fonts[values.font]) style.setProperty("--font-body", fonts[values.font]);
    if (values.font === "system") style.setProperty("--font-code", "ui-monospace,monospace");
    if (image) style.setProperty("--air-wallpaper-image", 'url("' + image + '")');
    if (preview.manifest.theme.wallpaper) style.setProperty("--air-wallpaper-transparency", fade + "%");
    // A wallpaper can activate regional overrides even when the root
    // and a linked icon have the requested accent. Read the actual cascade.
    const accent = (el: Element) => doc.defaultView!.getComputedStyle(el).getPropertyValue("--blue").trim();
    const primary = accent(root);
    const regions = [
      [".sidebar", tr("侧栏", "Sidebar")],
      [".chat-topbar", tr("顶栏", "Top bar")],
      [".nav-rail", tr("导航栏", "Navigation")],
    ];
    onScope(
      regions
        .filter(([selector]) => accent(doc.querySelector(selector)!) !== primary)
        .map(([, label]) => label)
        .join(tr("、", ", ")),
    );
    doc.querySelector("pre")!.textContent = "--blue: " + primary + ";";
  }, [doc, mode, values, preview, image, fade, onScope]);
  return (
    <iframe
      title={tr("工作区预览", "Workspace preview")}
      ref={ref}
      className="theme-stage"
      sandbox="allow-same-origin"
      srcDoc={page}
      onLoad={() => setDoc(ref.current?.contentDocument ?? null)}
    />
  );
}
