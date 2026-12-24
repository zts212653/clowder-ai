import type { Locale, UpdateProgress, UpdateStatus } from "./api.ts";
import { tr } from "./i18n.ts";

export type UpdateTone = "info" | "warn" | "ready" | "error";

export function isUpdateBusyState(state: UpdateStatus["state"]): boolean {
  return state === "downloading" || state === "installing" || state === "restarting";
}

export function formatUpdateBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  const mb = 1024 * 1024;
  const kb = 1024;
  if (safe >= mb) return `${(safe / mb).toFixed(1)} MB`;
  if (safe >= kb) return `${Math.round(safe / kb)} KB`;
  return `${Math.round(safe)} B`;
}

export function formatUpdateSpeed(bps: number): string {
  const safe = Math.max(0, Number.isFinite(bps) ? bps : 0);
  if (safe <= 0) return "";
  return `${formatUpdateBytes(safe)}/s`;
}

export function formatUpdateElapsed(ms: number, locale?: Locale): string {
  const secs = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (secs < 60) {
    return tr(`已用 ${secs} 秒`, `${secs}s elapsed`, locale);
  }
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return tr(`已用 ${m}分${s}秒`, `${m}m ${s}s elapsed`, locale);
}

/** Returns integer percentage [0, 100] only when totalBytes is positively known. */
export function getUpdateProgressPercent(progress?: UpdateProgress | null): number | null {
  if (!progress || !progress.totalBytes || progress.totalBytes <= 0) return null;
  const raw = Math.floor((Math.max(0, progress.downloadedBytes) * 100) / progress.totalBytes);
  return Math.max(0, Math.min(100, raw));
}

export function getUpdateTargetLabel(
  target: UpdateProgress["target"],
  runtimeKind?: string,
  locale?: Locale,
): string {
  if (target === "desktop") {
    return tr("桌面端安装包", "Desktop package", locale);
  }
  return runtimeKind === "desktop"
    ? tr("更新包", "Update package", locale)
    : tr("CLI 更新包", "CLI package", locale);
}

export function getUpdateTargetShortLabel(target: UpdateProgress["target"], locale?: Locale): string {
  return target === "desktop" ? tr("桌面端", "Desktop", locale) : "CLI";
}

export interface UpdateProgressHeadline {
  title: string;
  pillLabel: string;
  pillShort: string;
  tone: UpdateTone;
  pct: number | null;
  stats: string;
  targetLabel: string;
  stalled: boolean;
}

export function formatUpdateProgressHeadline(
  status: UpdateStatus,
  locale?: Locale,
): UpdateProgressHeadline | null {
  const p = status.progress;
  if (!p) return null;
  const pct = getUpdateProgressPercent(p);
  const targetLabel = getUpdateTargetLabel(p.target, status.runtimeKind, locale);
  const targetShort = getUpdateTargetShortLabel(p.target, locale);
  const idleSecs = Math.max(1, Math.floor((p.idleMs || 0) / 1000));
  const elapsedText = p.elapsedMs > 0 ? formatUpdateElapsed(p.elapsedMs, locale) : "";
  const speedText = !p.stalled ? formatUpdateSpeed(p.bytesPerSecond) : "";

  const parts: string[] = [];
  if (p.phase === "downloading") {
    if (pct !== null && p.totalBytes) {
      parts.push(`${formatUpdateBytes(p.downloadedBytes)} / ${formatUpdateBytes(p.totalBytes)}`);
    } else if (p.downloadedBytes > 0) {
      parts.push(tr(`已下载 ${formatUpdateBytes(p.downloadedBytes)}`, `${formatUpdateBytes(p.downloadedBytes)} downloaded`, locale));
    }
    if (speedText) parts.push(speedText);
    if (elapsedText) parts.push(elapsedText);
  } else if (elapsedText) {
    parts.push(elapsedText);
  }

  if (p.stalled && (p.phase === "downloading" || p.phase === "connecting")) {
    const labelWithPct =
      pct !== null
        ? tr(`等待数据 · ${pct}%`, `Waiting · ${pct}%`, locale)
        : tr("等待数据…", "Waiting…", locale);
    const shortWithPct = pct !== null ? tr(`停滞 ${pct}%`, `Stalled ${pct}%`, locale) : tr("停滞", "Stalled", locale);
    return {
      title:
        p.phase === "connecting"
          ? tr(`等待响应中，已 ${idleSecs} 秒未收到数据`, `Waiting for response (${idleSecs}s with no data)`, locale)
          : tr(`已 ${idleSecs} 秒未收到数据，仍在等待`, `No data for ${idleSecs}s, still waiting`, locale),
      pillLabel: labelWithPct,
      pillShort: shortWithPct,
      tone: "warn",
      pct,
      stats: parts.join(" · "),
      targetLabel,
      stalled: true,
    };
  }

  switch (p.phase) {
    case "release":
      return {
        title: tr("正在获取发布信息…", "Fetching release info…", locale),
        pillLabel: tr("获取信息…", "Fetching…", locale),
        pillShort: tr("获取…", "Fetch…", locale),
        tone: "info",
        pct: null,
        stats: elapsedText,
        targetLabel,
        stalled: false,
      };
    case "checksum":
      return {
        title: tr("正在下载校验文件…", "Downloading checksum…", locale),
        pillLabel: tr("准备校验…", "Checksum…", locale),
        pillShort: tr("校验…", "Check…", locale),
        tone: "info",
        pct: null,
        stats: elapsedText,
        targetLabel,
        stalled: false,
      };
    case "connecting":
      return {
        title: tr(`正在连接 ${targetLabel}…`, `Connecting for ${targetLabel}…`, locale),
        pillLabel: tr("连接中…", "Connecting…", locale),
        pillShort: tr("连接…", "Conn…", locale),
        tone: "info",
        pct: null,
        stats: elapsedText,
        targetLabel,
        stalled: false,
      };
    case "downloading":
      if (pct !== null) {
        return {
          title: tr(`正在下载 ${targetLabel}`, `Downloading ${targetLabel}`, locale),
          pillLabel:
            status.runtimeKind === "server"
              ? tr(`${targetShort} ${pct}%`, `${targetShort} ${pct}%`, locale)
              : tr(`下载 ${pct}%`, `Downloading ${pct}%`, locale),
          pillShort: `${pct}%`,
          tone: "info",
          pct,
          stats: parts.join(" · "),
          targetLabel,
          stalled: false,
        };
      }
      return {
        title: tr(`正在下载 ${targetLabel}`, `Downloading ${targetLabel}`, locale),
        pillLabel:
          p.downloadedBytes > 0
            ? tr(`已下 ${formatUpdateBytes(p.downloadedBytes)}`, `${formatUpdateBytes(p.downloadedBytes)}`, locale)
            : tr("下载中…", "Downloading…", locale),
        pillShort: p.downloadedBytes > 0 ? formatUpdateBytes(p.downloadedBytes) : tr("下载…", "DL…", locale),
        tone: "info",
        pct: null,
        stats: parts.join(" · "),
        targetLabel,
        stalled: false,
      };
    case "verifying":
      return {
        title: tr(`正在校验 SHA-256（${targetLabel}）…`, `Verifying SHA-256 (${targetLabel})…`, locale),
        pillLabel: tr("校验中…", "Verifying…", locale),
        pillShort: tr("校验…", "Verify…", locale),
        tone: "info",
        pct: null,
        stats: elapsedText,
        targetLabel,
        stalled: false,
      };
    case "installing":
      return {
        title:
          p.target === "desktop"
            ? tr("正在解压并安装桌面端…", "Extracting and installing desktop app…", locale)
            : tr("正在安装 CLI…", "Installing CLI…", locale),
        pillLabel: tr("安装中…", "Installing…", locale),
        pillShort: tr("安装…", "Install…", locale),
        tone: "info",
        pct: null,
        stats: elapsedText,
        targetLabel,
        stalled: false,
      };
  }
}
