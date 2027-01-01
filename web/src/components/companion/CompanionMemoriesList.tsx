import { Lock, Pin, Terminal } from "lucide-react";
import type { Agent, CompanionMemory } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { resolveVisibleIds } from "./companionUtils";

interface CompanionMemoriesListProps {
  agents: Agent[];
  agentById: Map<string, Agent>;
  totalCount: number;
  memories: CompanionMemory[];
  recentSet: Set<string>;
  catFilter: string;
  onCatFilterChange: (next: string) => void;
  onSelectMemory: (id: string) => void;
  onToggleVisPopover: (id: string) => void;
}

function CompanionMemoryRow({
  mem,
  agents,
  agentById,
  isFresh,
  onSelectMemory,
  onToggleVisPopover,
}: {
  mem: CompanionMemory;
  agents: Agent[];
  agentById: Map<string, Agent>;
  isFresh: boolean;
  onSelectMemory: (id: string) => void;
  onToggleVisPopover: (id: string) => void;
}) {
  const { L } = useI18n();
  const visIds = resolveVisibleIds(mem, agents);
  const shown = visIds.slice(0, 4);
  const rest = visIds.length - shown.length;
  const len = Array.from(mem.content.trim()).length;
  const isOver = len > mem.maxChars;

  return (
    <div
      className="comp-mem-row"
      role="button"
      tabIndex={0}
      onClick={() => onSelectMemory(mem.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelectMemory(mem.id);
        }
      }}
    >
      <div className="comp-mem-top">
        <div className="comp-mem-left">
          <span className={`comp-mem-title${len === 0 ? " is-empty" : ""}`}>{mem.title}</span>
          {isFresh && <span className="comp-fresh-pill">{L("刚更新", "Updated")}</span>}
          {mem.syncCli && (
            <span className="comp-meta-ico" title={L("已同步到外部 CLI", "Synced to external CLIs")}>
              <Terminal size={11} />
            </span>
          )}
          {mem.pinned && (
            <span className="comp-meta-ico" title={L("已固定（后台不压缩不删改）", "Pinned (protected from auto-trim)")}>
              <Pin size={11} />
            </span>
          )}
          {!mem.autoUpdate && (
            <span className="comp-meta-ico" title={L("已锁定（主猫只读不改）", "Locked (read-only for Main Cat)")}>
              <Lock size={11} />
            </span>
          )}
        </div>
        <div className="comp-mem-right" onClick={(e) => e.stopPropagation()}>
          <span className={`comp-char-stat${isOver ? " is-over" : ""}`}>
            {len}/{mem.maxChars}
          </span>
          <button
            type="button"
            className={`comp-ava-stack${visIds.length === agents.length ? " is-everyone" : ""}`}
            title={L("点击调整可见成员", "Click to adjust visible members")}
            onClick={() => onToggleVisPopover(mem.id)}
          >
            {shown.map((id) => {
              const ag = agentById.get(id);
              if (!ag) return null;
              return (
                <span key={id} className="comp-ava-slot">
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                </span>
              );
            })}
            {rest > 0 && <span className="comp-ava-more">+{rest}</span>}
            {visIds.length === 0 && <span className="comp-ava-more">{L("未开放", "Private")}</span>}
          </button>
        </div>
      </div>
      {len > 0 && <div className="comp-mem-preview">{mem.content}</div>}
    </div>
  );
}

export function CompanionMemoriesList({
  agents,
  agentById,
  totalCount,
  memories,
  recentSet,
  catFilter,
  onCatFilterChange,
  onSelectMemory,
  onToggleVisPopover,
}: CompanionMemoriesListProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="comp-catbar">
        <div className="comp-catbar-avas">
          <button
            type="button"
            className={`comp-all-pill${catFilter === "all" ? " is-active" : ""}`}
            onClick={() => onCatFilterChange("all")}
          >
            {L("全部", "All")}
          </button>
          {agents.map((ag) => (
            <button
              key={ag.id}
              type="button"
              className={`comp-cat-filter${catFilter === ag.id ? " is-active" : ""}`}
              title={L(`查看 ${ag.displayName} 可见的记忆`, `Show memories visible to ${ag.displayName}`)}
              aria-label={L(`查看 ${ag.displayName} 可见的记忆`, `Show memories visible to ${ag.displayName}`)}
              onClick={() => onCatFilterChange(catFilter === ag.id ? "all" : ag.id)}
            >
              <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
            </button>
          ))}
          {catFilter !== "all" && (
            <span className="comp-catbar-count">{L(`可见 ${memories.length} / ${totalCount}`, `${memories.length} / ${totalCount} visible`)}</span>
          )}
        </div>
      </div>

      <div className="comp-body">
        {memories.map((mem) => (
          <CompanionMemoryRow
            key={mem.id}
            mem={mem}
            agents={agents}
            agentById={agentById}
            isFresh={recentSet.has(mem.id)}
            onSelectMemory={onSelectMemory}
            onToggleVisPopover={onToggleVisPopover}
          />
        ))}
      </div>
    </>
  );
}
