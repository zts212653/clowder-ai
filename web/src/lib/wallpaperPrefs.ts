import { checkWallpaper, decodeWallpaper, wallpaperImage, type WallpaperError } from "./wallpaperImage";

const listeners = new Set<() => void>();
type State = { hasImage: boolean; transparency: number; busy: boolean; error?: WallpaperError };
const defaults: State = { hasImage: false, transparency: 0, busy: false };
let state = defaults;
let theme: string | undefined;
let url: string | undefined;
let revision = 0;
const fadeKey = (id: string) => "clowder-wallpaper-transparency:" + id;
const imageKey = (id: string) => "clowder-wallpaper-revision:" + id;

export function subscribeWallpaper(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export const getWallpaper = () => state;

function update(next: State) {
  state = next;
  const root = document.documentElement;
  root.toggleAttribute("data-air-wallpaper", !!url);
  if (url) root.style.setProperty("--air-wallpaper-image", 'url("' + url + '")');
  else root.style.removeProperty("--air-wallpaper-image");
  if (theme) root.style.setProperty("--air-wallpaper-transparency", next.transparency + "%");
  else root.style.removeProperty("--air-wallpaper-transparency");
  for (const cb of listeners) cb();
}

function transparency(id: string) {
  try {
    const raw = localStorage.getItem(fadeKey(id));
    if (raw !== null && /^\d{1,3}$/.test(raw)) return Math.min(100, Number(raw));
  } catch { /* fall back to this picture's default */ }
  return url ? 40 : 0;
}

export function setTransparency(value: number) {
  if (!theme || !Number.isFinite(value)) return;
  const next = Math.max(0, Math.min(100, Math.round(value)));
  try {
    localStorage.setItem(fadeKey(theme), String(next));
    update({ ...state, transparency: next, error: state.error === "storage" ? undefined : state.error });
  } catch {
    update({ ...state, transparency: next, error: "storage" });
  }
}

function replaceURL(next?: string) {
  const old = url;
  url = next;
  if (old) URL.revokeObjectURL(old);
}

// A late result must not put a previous theme's picture back on screen.
// Undefined reads the saved image, null resets both settings.
export async function changeWallpaper(file?: File | null) {
  const id = theme;
  if (!id) return;
  const current = ++revision;
  update({ ...state, busy: true, error: undefined });
  let nextURL: string | undefined;
  let error: WallpaperError | undefined;
  try {
    const blob = file === undefined ? await wallpaperImage(id) : file?.slice(0, file.size, file.type);
    if (current !== revision) return;
    if (blob) {
      error = await checkWallpaper(blob);
      if (error) return;
      error = "invalid";
      nextURL = await decodeWallpaper(blob);
      error = undefined;
    }
    if (current !== revision) return;
    if (file !== undefined) {
      await wallpaperImage(id, blob ?? null);
      // The picture has been committed even if browser preference storage
      // is blocked. Reflect the committed image and warn about the preference.
      try {
        if (file === null) localStorage.removeItem(fadeKey(id));
        localStorage.setItem(imageKey(id), String(Date.now()));
      } catch {
        error = "storage";
      }
    }
    if (current !== revision) return;
    replaceURL(nextURL);
    nextURL = undefined;
    update({ busy: false, hasImage: !!url, transparency: file === null ? 0 : transparency(id), error });
  } catch {
    error = error ?? (file === undefined ? "read" : "storage");
  } finally {
    if (nextURL) URL.revokeObjectURL(nextURL);
    if (current === revision && error && state.busy) update({ ...state, busy: false, error });
  }
}

function sync(event: StorageEvent) {
  if (!theme) return;
  if (event.key === imageKey(theme) || event.key === null) void changeWallpaper();
  else if (event.key === fadeKey(theme)) update({ ...state, transparency: transparency(theme) });
}

export function setWallpaperTheme(id?: string) {
  if (theme === id) return;
  ++revision;
  theme = id;
  window.removeEventListener("storage", sync);
  replaceURL();
  update(defaults);
  if (id) {
    window.addEventListener("storage", sync);
    void changeWallpaper();
  }
}

// A draft is keyed by the saved package, even if another window changed
// the active theme during the save request.
export async function saveDraftWallpaper(id: string, file: Blob | null | undefined, fade: number) {
  if (file !== undefined) await wallpaperImage(id, file);
  localStorage.setItem(fadeKey(id), String(fade));
  localStorage.setItem(imageKey(id), String(Date.now()));
  if (theme === id) await changeWallpaper();
}
export async function draftWallpaper(id: string) {
  const file = await wallpaperImage(id);
  const raw = localStorage.getItem(fadeKey(id));
  return { file, fade: raw === null ? (file ? 40 : 0) : Math.max(0, Math.min(100, Number(raw) || 0)) };
}
