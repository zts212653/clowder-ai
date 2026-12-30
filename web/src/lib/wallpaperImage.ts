// Keep the picture in the browser. No path, agent, upload endpoint or plugin
// directory is involved. A new image must decode before replacing the old one.
const maxBytes = 20 * 1024 * 1024;
export type WallpaperError = "type" | "size" | "invalid" | "storage" | "read";
export const wallpaperTypes = "image/jpeg,image/png,image/webp";

export async function checkWallpaper(file: Blob): Promise<WallpaperError | undefined> {
  if (!file.size) return "invalid";
  if (file.size > maxBytes) return "size";
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const starts = (...signature: number[]) => signature.every((n, i) => bytes[i] === n);
  const mime = starts(255, 216, 255) ? "image/jpeg"
    : starts(137, 80, 78, 71, 13, 10, 26, 10) ? "image/png"
    : starts(82, 73, 70, 70) && String.fromCharCode(...bytes.slice(8)) === "WEBP" ? "image/webp"
    : "";
  if (!mime || mime !== file.type) return "type";
}

export async function decodeWallpaper(blob: Blob): Promise<string> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("Empty image");
    return url;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

// Store one blob per theme. Resolving on transaction completion keeps the
// previous wallpaper intact if the browser refuses a write (e.g. quota).
export function wallpaperImage(id: string, value?: Blob | null): Promise<Blob | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("clowder-wallpapers", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("pictures");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("pictures", value === undefined ? "readonly" : "readwrite");
        const store = tx.objectStore("pictures");
        const read = value === undefined ? store.get(id) : undefined;
        if (value === null) store.delete(id);
        else if (value !== undefined) store.put(value, id);
        tx.oncomplete = () => resolve(read?.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}
