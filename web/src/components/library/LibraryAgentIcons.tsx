import { librarySelection } from "../../lib/librarySelection";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { createContext, useContext, type CSSProperties } from "react";
import antigravityIcon from "../../assets/agent-icons/antigravity-color.svg";
import claudeIcon from "../../assets/agent-icons/claudecode-color.svg";
import codebuddyIcon from "../../assets/agent-icons/codebuddy-color.svg";
import codexIcon from "../../assets/agent-icons/codex-color.svg";
import cursorIcon from "../../assets/agent-icons/cursor.svg";
import deepseekIcon from "../../assets/agent-icons/deepseek-color.svg";
import devinIcon from "../../assets/agent-icons/devin.svg";
import geminiIcon from "../../assets/agent-icons/geminicli-color.svg";
import grokIcon from "../../assets/agent-icons/grok.svg";
import piIcon from "../../assets/agent-icons/pi.svg";
import workbuddyIcon from "../../assets/agent-icons/workbuddy-color.svg";
import zcodeIcon from "../../assets/agent-icons/zcode.png";
import type { LibraryTargetInfo } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { HarnessGlyph, getHarnessInfo } from "../../ui/AgentAvatar";
import { RelayAssetImg } from "../../ui/RelayImage";
import "./LibraryAgentIcons.css";

interface BrandSpec {
  src: string;
  mono?: boolean;
}

const AGENT_BRAND_ICONS: Record<string, BrandSpec> = {
  claude: { src: claudeIcon },
  codex: { src: codexIcon },
  agy: { src: antigravityIcon },
  antigravity: { src: antigravityIcon },
  gemini: { src: geminiIcon },
  devin: { src: devinIcon, mono: true },
  dsh: { src: deepseekIcon },
  deepseek: { src: deepseekIcon },
  pi: { src: piIcon, mono: true },
  grok: { src: grokIcon, mono: true },
  zcode: { src: zcodeIcon },
  codebuddy: { src: codebuddyIcon },
  workbuddy: { src: workbuddyIcon },
  cursor: { src: cursorIcon, mono: true },
};

/** Collapse agent IDs sharing a brand icon or twin mapping so shared rows never paint duplicates. */
export function dedupeBrandIconIds(
  ids: string[],
  targetById: Map<string, LibraryTargetInfo>,
): string[] {
  const seen = new Set<string>();
  return ids.filter((id) => {
    const target = targetById.get(id);
    const src = AGENT_BRAND_ICONS[id]?.src ?? target?.iconUrl ?? getHarnessInfo(id).iconUrl;
    const key = src ? `src:${src}` : `id:${id}`;
    if (seen.has(`agent:${id}`) || seen.has(key)) return false;
    seen.add(`agent:${id}`);
    seen.add(key);
    for (const twin of target?.sameAs ?? []) seen.add(`agent:${twin}`);
    return true;
  });
}

export function AgentBrandIcon({
  id,
  name,
  iconUrl,
  size = 16,
  className = "",
}: {
  id: string;
  name?: string;
  iconUrl?: string;
  size?: number;
  className?: string;
}) {
  if (id === "kimi" || id === "opencode" || id === "copilot" || id === "qwen" || id === "trae") {
    return (
      <span
        className={`lib-ic ${className}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <HarnessGlyph adapter={id} size={size} />
      </span>
    );
  }
  const spec = AGENT_BRAND_ICONS[id];
  const dynamicSrc = iconUrl || getHarnessInfo(id).iconUrl;
  if (!spec && dynamicSrc) {
    return (
      <span
        className={`lib-ic ${className}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <RelayAssetImg src={dynamicSrc} alt="" width={size} height={size} draggable={false} />
      </span>
    );
  }
  if (!spec) {
    const label = (name || id).slice(0, 1).toUpperCase();
    return (
      <span
        className={`lib-ic lib-ic-fallback ${className}`}
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.6)) }}
        aria-hidden="true"
      >
        {label}
      </span>
    );
  }
  if (spec.mono) {
    return (
      <span
        className={`lib-ic is-mono ${className}`}
        style={
          {
            width: size,
            height: size,
            "--lib-mask": `url("${spec.src}")`,
          } as CSSProperties
        }
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className={`lib-ic ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <img src={spec.src} alt="" width={size} height={size} draggable={false} />
    </span>
  );
}

/**
 * Group targets that share the same underlying file (via `sameAs`) into a single
 * visual entry (e.g., Antigravity + Antigravity CLI -> one chip / row), matching Magpie.
 */
export interface TargetGroup {
  key: string;
  primary: LibraryTargetInfo;
  ids: string[];
  label: string;
  overrideExists: boolean;
  overridePath?: string;
  ownInstrLines: number;
}

export function groupTwinTargets(targets: LibraryTargetInfo[]): TargetGroup[] {
  const safe = targets ?? [];
  const byId = new Map(safe.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const groups: TargetGroup[] = [];

  for (const t of safe) {
    if (seen.has(t.id)) continue;
    const members: LibraryTargetInfo[] = [t];
    seen.add(t.id);
    for (const twinId of t.sameAs ?? []) {
      const twin = byId.get(twinId);
      if (twin && !seen.has(twin.id)) {
        members.push(twin);
        seen.add(twin.id);
      }
    }
    // Prefer the shorter canonical display name (e.g., "Antigravity" over "Antigravity CLI")
    const primary = [...members].sort((a, b) => a.name.length - b.name.length)[0] ?? t;
    const label =
      members.length > 1
        ? members.map((m) => m.name).join(" / ")
        : primary.name;
    const overrideTarget = members.find((m) => m.overrideExists);
    const ownInstrLines = members.reduce((max, m) => Math.max(max, m.ownInstrLines ?? 0), 0);
    groups.push({
      key: members.map((m) => m.id).join("+"),
      primary,
      ids: members.map((m) => m.id),
      label,
      overrideExists: Boolean(overrideTarget),
      overridePath: overrideTarget?.overridePath,
      ownInstrLines,
    });
  }
  return groups;
}

export const LibrarySyncTarget = createContext("");

export function SyncFeedback() {
  const { L } = useI18n();
  return <span role="status" className="lib-sync-feedback"><RefreshSpinner active size={13} />{L("同步中…", "Syncing…")}</span>;
}

export function AgentHandChips({
  targets,
  selected,
  onChange,
  disabled = false,
  variant = "hand",
  showAll = true,
  allAgents,
  instructions = false,
  syncTarget,
  failedAgents,
}: {
  targets: LibraryTargetInfo[];
  selected?: string[] | null;
  onChange: (next: string[], allSelected?: boolean) => void;
  disabled?: boolean;
  variant?: "hand" | "bar";
  showAll?: boolean;
  allAgents?: boolean;
  instructions?: boolean;
  syncTarget?: string;
  failedAgents?: Set<string>;
}) {
  const { L } = useI18n();
  const syncing = useContext(LibrarySyncTarget) === syncTarget;
  const safeTargets = targets ?? [];
  const safeSelected = selected ?? [];
  const groups = groupTwinTargets(safeTargets);
  const scope = librarySelection(groups, safeSelected, allAgents);
  const dynamic = allAgents !== undefined;
  const tip = scope.all
    ? dynamic && !instructions
      ? L("包含以后新增的 CLI，再点清空选择并停止跟随", "Includes future CLIs. Click to clear and stop following.")
      : L("取消全部选择", "Clear selection")
    : instructions
      ? L("跟随全局指令接收范围", "Follow global instruction recipients")
      : dynamic
        ? L("选中全部，包含以后新增的 CLI", "Include all current and future CLIs")
        : L("仅选中当前项目可用的 CLI", "Select currently available CLIs for this project");
  const change = (next: { agents: string[]; allAgents: boolean }) => onChange(next.agents, next.allAgents);

  return (
    <div
      className={`lib-agents ${variant === "hand" ? "is-hand" : "is-bar"}`}
      onClick={(e) => e.stopPropagation()}
    >
      {showAll && scope.showAll && (
        <button
          type="button"
          disabled={disabled}
          data-all="1"
          className={`lib-ag is-all${scope.all ? " is-on" : ""}`}
          aria-pressed={scope.all}
          title={tip}
          onClick={() => change(scope.toggleAll())}
        >
          {scope.all && "✓ "}{dynamic ? L("全部", "All") : L("全选当前", "Select current")}
        </button>
      )}
      {dynamic && !scope.all && scope.showAll && (
        <span className="lib-scope">
          {scope.count ? L(`固定 ${scope.count}/${groups.length}`, `Fixed ${scope.count}/${groups.length}`) : L("未选择", "None")}
        </span>
      )}
      {groups.map((g) => {
        const on = scope.active(g);
        const isErr = g.ids.some((id) => failedAgents?.has(id));
        const tip = isErr
          ? L(`${g.label} · 写回失败`, `${g.label} · Write-back failed`)
          : g.overrideExists
            ? L(
                `${g.label} · 检测到覆盖文件 ${g.overridePath ?? ""}`,
                `${g.label} · Override file detected ${g.overridePath ?? ""}`,
              )
            : on
              ? L(`${g.label}（已启用 · 点击取消）`, `${g.label} (Enabled · Click to disable)`)
              : L(`${g.label}（点击启用）`, `${g.label} (Click to enable)`);
        return (
          <button
            key={g.key}
            type="button"
            disabled={disabled}
            aria-pressed={on}
            aria-label={g.label}
            title={tip}
            data-agent={g.primary.id}
            className={`lib-ag${on ? " is-on" : ""}${isErr ? " is-err" : g.overrideExists ? " is-warn" : ""}`}
            onClick={() => change(scope.toggleGroup(g))}
          >
            <AgentBrandIcon
              id={g.primary.id}
              name={g.primary.name}
              iconUrl={g.primary.iconUrl}
              size={variant === "hand" ? 14 : 15}
            />
            {variant === "bar" && <span className="lib-ag-name">{g.primary.name}</span>}
          </button>
        );
      })}
      {syncing && <SyncFeedback />}
    </div>
  );
}
