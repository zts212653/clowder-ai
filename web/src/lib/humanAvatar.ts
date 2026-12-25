import { tr } from "./i18n.ts";

/**
 * Human avatar parsing and lightweight client-side image compression.
 * Mirrors backend `store.SanitizeUserAvatar` formats:
 *   - "" (default theme-tinted initial)
 *   - "data:image/(webp|jpeg|png);base64,..." (<= 24 KiB target, <= 32 KiB server cap)
 *   - Legacy / remote-peer compat: "mono:<tone>" and "emoji:<emoji>"
 */

export const HUMAN_AVATAR_TONES = [
  "blue",
  "sage",
  "amber",
  "rose",
  "violet",
  "teal",
  "terracotta",
  "slate",
] as const;

export type HumanAvatarTone = (typeof HUMAN_AVATAR_TONES)[number];

const TONE_SET = new Set<string>(HUMAN_AVATAR_TONES);

/** Extracts a crisp single-grapheme initial from a display name. */
export function extractHumanInitial(name?: string, fallback?: string): string {
  const fb = fallback ?? tr("我", "M");
  const clean = (name ?? "").trim();
  if (!clean) return fb;
  const first = Array.from(clean)[0] ?? fb;
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}

export type ParsedHumanAvatar =
  | { kind: "image"; src: string }
  | { kind: "emoji"; emoji: string }
  | { kind: "mono"; initial: string; tone: HumanAvatarTone | "theme" };

/** Returns true when raw is an allowed raster image data URL (WebP, JPEG, or PNG). */
export function isRasterAvatarDataURL(raw?: string): boolean {
  const s = (raw ?? "").trim();
  return (
    s.startsWith("data:image/webp;base64,") ||
    s.startsWith("data:image/jpeg;base64,") ||
    s.startsWith("data:image/png;base64,")
  );
}

export function parseHumanAvatar(
  avatar?: string,
  name?: string,
  fallbackInitial?: string,
): ParsedHumanAvatar {
  const raw = (avatar ?? "").trim();
  if (isRasterAvatarDataURL(raw)) {
    return { kind: "image", src: raw };
  }
  if (raw.startsWith("emoji:")) {
    const emoji = raw.slice(6).trim();
    if (emoji) return { kind: "emoji", emoji };
  }
  const initial = extractHumanInitial(name, fallbackInitial);
  if (raw.startsWith("mono:")) {
    const tone = raw.slice(5).trim().toLowerCase();
    if (TONE_SET.has(tone)) {
      return { kind: "mono", initial, tone: tone as HumanAvatarTone };
    }
  }
  return {
    kind: "mono",
    initial,
    tone: "theme",
  };
}

export const AVATAR_UPLOAD_TARGET_BYTES = 24 * 1024;
export const AVATAR_UPLOAD_MAX_BYTES = 31 * 1024;

/**
 * Center-crops and compresses an uploaded image file to a crisp 128×128 square data URL
 * (WebP preferred, JPEG fallback) within the shared backend/cross-machine avatar budget.
 */
export async function resizeImageToAvatarDataURL(file: File): Promise<string> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
    throw new Error(tr("请选择 PNG、JPG 或 WebP 格式的图片", "Please choose a PNG, JPG, or WebP image"));
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const el = new Image();
    el.onload = () => {
      URL.revokeObjectURL(url);
      resolve(el);
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(tr("图片读取失败，请更换图片重试", "Failed to read image, please try another")));
    };
    el.src = url;
  });

  const srcSize = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
  const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - srcSize) / 2));
  const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - srcSize) / 2));

  const tryEncode = (dim: number, mime: string, quality: number): string => {
    const canvas = document.createElement("canvas");
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(tr("浏览器不支持图片裁剪", "Browser canvas is unavailable"));
    if (mime === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, dim, dim);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, dim, dim);
    return canvas.toDataURL(mime, quality);
  };

  for (const dim of [128, 96]) {
    for (const mime of ["image/webp", "image/jpeg"]) {
      for (const q of [0.84, 0.72, 0.58]) {
        try {
          const out = tryEncode(dim, mime, q);
          if (out.startsWith(`data:${mime};base64,`) && out.length <= AVATAR_UPLOAD_TARGET_BYTES) {
            return out;
          }
          if (out.startsWith(`data:${mime};base64,`) && dim === 96 && q === 0.58 && out.length <= AVATAR_UPLOAD_MAX_BYTES) {
            return out;
          }
        } catch {
          // try next format/quality
        }
      }
    }
  }
  throw new Error(tr("图片压缩后仍超出大小限制，请换一张更简单的图片", "Image is still too large after compression, please try a simpler one"));
}

export const resizeImageToHumanAvatarDataURL = resizeImageToAvatarDataURL;
