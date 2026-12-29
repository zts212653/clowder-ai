import { useId, useImperativeHandle, useState } from "react";
import { Cat, CheckCheck, ChevronRight, CircleCheck, CircleHelp, RefreshCw } from "lucide-react";
import type { StorageScanScope, StorageSnapshot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { storageSize as size, type StorageCategoryKey } from "../lib/storage";
import { WorkingIndicator } from "../ui/WorkingIndicator";

export type BilingualFn = (zh: string, en: string) => string;

export interface StorageGroupInfo {
  value: StorageCategoryKey;
  label: string;
  color: string;
  bytes: number;
  count: number;
  display: string;
}

export function formatRelativeTime(timestampMs: number | undefined, L: BilingualFn): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (sec < 60) return L("刚刚", "just now");
  const min = Math.floor(sec / 60);
  if (min < 60) return L(`${min} 分钟前`, `${min}m ago`);
  const hr = Math.floor(min / 60);
  if (hr < 24) return L(`${hr} 小时前`, `${hr}h ago`);
  const day = Math.floor(hr / 24);
  return L(`${day} 天前`, `${day}d ago`);
}

export function formatScannedAgo(scannedAt: string | undefined, L: BilingualFn): string {
  if (!scannedAt) return "";
  const ms = Date.parse(scannedAt);
  return Number.isFinite(ms) ? formatRelativeTime(ms, L) : "";
}

export function scanScopeLabel(
  scope: StorageScanScope | undefined,
  current: string | undefined,
  full: boolean | undefined,
  L: BilingualFn,
): string {
  const target = scope || current || "";
  if (target === "build") return L("扫描构建缓存", "Scanning build caches");
  if (target === "all") return L("完整扫描全部", "Full scan");
  if (target === "worktrees") return full ? L("完整扫描工位", "Full worktree scan") : L("扫描项目工位", "Scanning worktrees");
  if (target === "untracked") return L("扫描未登记目录", "Scanning unregistered");
  if (target === "clowder") return L("扫描猫咖数据", "Scanning Clowder data");
  if (target === "cli") return L("扫描 CLI 目录", "Scanning CLI folders");
  return L("正在扫描", "Scanning");
}

export function ScanProgress({
  snapshot,
  update,
}: {
  snapshot: StorageSnapshot;
  update: React.Ref<(next: StorageSnapshot) => void>;
}) {
  const { L } = useI18n();
  const [progress, setProgress] = useState(snapshot);
  useImperativeHandle(update, () => setProgress, []);
  const files = progress.scan ? progress.scan.files : progress.files;
  const bytes = progress.scan ? progress.scan.bytes : progress.bytes;
  return (
    <span className="storage-scan-numbers">
      {files.toLocaleString()} {L("个文件", "files")} · {size(bytes)}
    </span>
  );
}

export function StorageDriveIcon({ className }: { className?: string }) {
  const uid = useId();
  const sideId = `${uid}-side`;
  const topId = `${uid}-top`;
  const blurId = `${uid}-blur`;
  return (
    <svg
      viewBox="0 0 86 72"
      width="60"
      height="50"
      aria-hidden="true"
      className={className ? `storage-drive ${className}` : "storage-drive"}
    >
      <defs>
        <linearGradient id={sideId}>
          <stop stopColor="#a1a19f" />
          <stop offset=".07" stopColor="#e7e7e6" />
          <stop offset=".17" stopColor="#b9bab9" />
          <stop offset=".65" stopColor="#a0a09f" />
          <stop offset=".92" stopColor="#b9baba" />
          <stop offset="1" stopColor="#818380" />
        </linearGradient>
        <linearGradient id={topId} x1=".1" x2=".85" y1="0" y2="1">
          <stop stopColor="#f7f7f6" />
          <stop offset=".39" stopColor="#e6e6e6" />
          <stop offset=".83" stopColor="#cececc" />
          <stop offset="1" stopColor="#e2e2e2" />
        </linearGradient>
        <filter id={blurId} x="-30%" width="160%" y="-90%" height="300%">
          <feGaussianBlur stdDeviation="2.1" />
        </filter>
      </defs>
      <rect x="8" y="52" width="70" height="11" rx="5" fill="#34240e" opacity=".2" filter={`url(#${blurId})`} />
      <rect x="12" y="54" width="62" height="7" rx="3.5" fill="#494746" />
      <path d="M6 46H80V53Q80 60 72 60H14Q6 60 6 53Z" fill={`url(#${sideId})`} stroke="#858683" strokeWidth=".7" />
      <path d="M16 13Q17 9 23 9H63Q69 9 70 13L80 45Q82 52 73 52H13Q4 52 6 45Z" fill={`url(#${topId})`} stroke="#9b9d9a" />
      <path d="M17 14Q18 10 23 10H63Q68 10 69 14L79 45Q81 51 73 51H13Q5 51 7 45Z" fill="none" stroke="#ffffff" strokeOpacity=".82" strokeWidth="1.2" />
      <path d="M12 54H74" stroke="#757775" opacity=".6" strokeWidth="1.1" strokeLinecap="round" />
      <g transform="translate(43 30) scale(.93 .78)" fill="#969693">
        <ellipse cx="-8" cy="-3" rx="2.35" ry="3.25" transform="rotate(-20 -8 -3)" />
        <ellipse cx="-3" cy="-7" rx="2.6" ry="3.6" />
        <ellipse cx="3" cy="-7" rx="2.6" ry="3.6" />
        <ellipse cx="8" cy="-3" rx="2.35" ry="3.25" transform="rotate(20 8 -3)" />
        <path d="M0 -2C-3 -2 -8 4 -7 7C-6 11 -2 8 0 8C2 8 6 11 7 7C8 4 3 -2 0 -2" />
      </g>
      <rect x="61" y="55" width="8" height="3.6" rx="1.8" fill="#5b6661" />
      <rect x="62" y="55.7" width="6" height="2" rx="1" fill="#75ffab" />
    </svg>
  );
}

export function StorageHeaderScanStatus({
  snapshot,
  hasSummary,
  scanning,
  busy,
  showRescan,
  progress,
  L,
  onScan,
  onCancelScan,
}: {
  snapshot: StorageSnapshot | undefined;
  hasSummary: boolean;
  scanning: boolean;
  busy: boolean;
  showRescan: boolean;
  progress: React.RefObject<((next: StorageSnapshot) => void) | null>;
  L: BilingualFn;
  onScan: () => void;
  onCancelScan: () => void;
}) {
  if (!snapshot) return null;
  if (scanning) {
    return (
      <div className="storage-head-scan" role="status">
        <WorkingIndicator size={14} />
        <span className="storage-head-scan-label">
          {scanScopeLabel(snapshot.scan?.scope, snapshot.scan?.current, snapshot.scan?.full, L)}
        </span>
        <span className="storage-head-scan-progress">
          · <ScanProgress snapshot={snapshot} update={progress} />
        </span>
        <button type="button" className="storage-head-cancel" disabled={busy} onClick={onCancelScan}>
          {L("取消", "Cancel")}
        </button>
      </div>
    );
  }
  if (!hasSummary) return null;
  const ago = formatScannedAgo(snapshot.scannedAt, L);
  const label = ago === L("刚刚", "just now")
    ? L("刚刚扫描", "Scanned just now")
    : ago
      ? L(`${ago}扫描`, `Scanned ${ago}`)
      : L("已扫描", "Scanned");
  return (
    <div className="storage-head-scan">
      <span>{label}</span>
      {showRescan && (
        <button
          type="button"
          className="icon-btn"
          disabled={busy}
          aria-label={L("重新扫描", "Rescan")}
          title={L("重新扫描", "Rescan")}
          onClick={onScan}
        >
          <RefreshCw size={15} />
        </button>
      )}
    </div>
  );
}

function formatDiskVolumes(volumes: StorageSnapshot["volumes"], L: BilingualFn) {
  if (!volumes?.length) return null;
  const singleRoot = volumes.length === 1 && volumes[0].name === "/";
  return (
    <span className="storage-disk" title={L("磁盘可用 / 总容量", "Disk free / total")}>
      {L("磁盘可用 ", "Free ")}
      {volumes.map((v, i) => (
        <span key={v.name} className="storage-disk-vol">
          {i > 0 && " · "}
          {!singleRoot && <span className="storage-disk-name">{v.name} </span>}
          <b>{size(v.free)}</b> / {size(v.total)}
        </span>
      ))}
    </span>
  );
}

export function StorageSummaryCard({
  snapshot,
  groups,
  group,
  only,
  scanning,
  busy,
  recommendedCount,
  recommendedBytes,
  shellCounts,
  reviewCount,
  reviewBytes,
  hasReadyAgent,
  canAnalyze,
  L,
  onSelectGroup,
  onToggleFilter,
  onSelectRecommended,
  onAnalyze,
  onMembers,
}: {
  snapshot: StorageSnapshot;
  groups: StorageGroupInfo[];
  group: string;
  only: boolean | "review";
  scanning: boolean;
  busy: boolean;
  recommendedCount: number;
  recommendedBytes: number;
  shellCounts: { removable: number; cached: number };
  reviewCount: number;
  reviewBytes: number;
  hasReadyAgent: boolean;
  canAnalyze: boolean;
  L: BilingualFn;
  onSelectGroup: (next: string) => void;
  onToggleFilter: (target: true | "review") => void;
  onSelectRecommended: () => void;
  onAnalyze: () => void;
  onMembers: () => void;
}) {
  const orderedGroups = [...groups].sort((a, b) => b.bytes - a.bytes);
  const [totalNum, totalUnit] = size(snapshot.bytes).split(" ");
  const recMeta = recommendedCount > 0
    ? L(`${recommendedCount} 项 · ${size(recommendedBytes)}`, `${recommendedCount} · ${size(recommendedBytes)}`)
    : shellCounts.cached > 0
      ? L(`${shellCounts.cached} 个空壳待核验`, `${shellCounts.cached} shell(s) to verify`)
      : L("0 项", "0 items");
  const reviewMeta = reviewCount > 0
    ? L(`${reviewCount} 项 · ${size(reviewBytes)}`, `${reviewCount} · ${size(reviewBytes)}`)
    : L("0 项", "0 items");

  return (
    <section className="storage-card storage-summary">
      {scanning && (
        <div className="storage-card-progress" aria-hidden="true">
          <div className="storage-card-progress-fill" />
        </div>
      )}
      <div className="storage-meter-wrap">
        <div className="storage-capacity">
          <StorageDriveIcon />
          <span className="storage-digits">
            <strong>{totalNum}</strong> {totalUnit}
          </span>
          <span
            className="storage-digits-caption"
            title={L("按文件大小统计，实际占用以磁盘为准", "Measured by file sizes; actual disk usage may differ")}
          >
            {L("已统计", "Measured")}
          </span>
          {formatDiskVolumes(snapshot.volumes, L)}
        </div>

        <div className="storage-bar" aria-label={L("已统计文件大小分布", "Storage size breakdown")}>
          {orderedGroups.map(g => g.bytes > 0 && (
            <button
              key={g.value}
              type="button"
              title={`${g.label} · ${g.display}`}
              aria-label={L(`筛选 ${g.label}`, `Filter ${g.label}`)}
              aria-pressed={group === g.value}
              onClick={() => onSelectGroup(group === g.value ? "" : g.value)}
              style={{
                background: g.color,
                flex: g.bytes,
                opacity: group && group !== g.value ? 0.35 : 1,
              }}
            />
          ))}
        </div>

        <nav className="storage-legend" aria-label={L("按分类筛选", "Filter by category")}>
          {orderedGroups.map(g => (
            <button
              key={g.value}
              type="button"
              className="storage-legend-item"
              aria-pressed={group === g.value}
              onClick={() => onSelectGroup(group === g.value ? "" : g.value)}
            >
              <i style={{ background: g.color }} />
              <span>{g.label}</span>
              <b>{g.display}</b>
            </button>
          ))}
        </nav>
      </div>

      <div className="storage-summary-actions">
        <div className="storage-summary-action is-rec">
          <button
            type="button"
            className="storage-meter-btn"
            aria-pressed={only === true}
            onClick={() => onToggleFilter(true)}
          >
            <CircleCheck size={17} />
            <strong>{L("推荐清理", "Recommended")}</strong>
            <span>{recMeta}</span>
            <ChevronRight size={14} />
          </button>
          <button
            type="button"
            className="btn btn-sm storage-rec-btn"
            disabled={!recommendedCount || busy || scanning}
            onClick={onSelectRecommended}
          >
            <CheckCheck size={15} />
            {L("勾选推荐", "Select")}
          </button>
        </div>

        <div className="storage-summary-action is-review">
          <button
            type="button"
            className="storage-meter-btn"
            aria-pressed={only === "review"}
            onClick={() => onToggleFilter("review")}
          >
            <CircleHelp size={17} />
            <strong>{L("需确认", "Needs review")}</strong>
            <span>{reviewMeta}</span>
            <ChevronRight size={14} />
          </button>
          {hasReadyAgent ? (
            <button
              type="button"
              className="btn btn-sm soft"
              disabled={!canAnalyze || busy}
              onClick={onAnalyze}
            >
              <Cat size={15} />
              {L("猫猫研判", "AI Review")}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm ghost"
              disabled={!reviewCount}
              onClick={onMembers}
            >
              {L("配置成员", "Set up agent")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
