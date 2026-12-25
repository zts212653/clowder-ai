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
  mainAgentUnavailable?: boolean;
  onCatFilterChange: (next: string) => void;
  onSelectMemory: (id: string) => void;
  onToggleVisPopover: (id: string) => void;
}

function CompanionMemoryRow({
  mem,
  agents,
  agentById,
  isFresh,
  mainAgentUnavailable,
  onSelectMemory,
  onToggleVisPopover,
}: {
  mem: CompanionMemory;
  agents: Agent[];
  agentById: Map<string, Agent>;
  isFresh: boolean;
  mainAgentUnavailable?: boolean;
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
          <span className="comp-mem-title">{mem.title}</span>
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
            className="comp-ava-stack"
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
      <div className={`comp-mem-preview${len === 0 ? " is-empty" : ""}`}>
        {len === 0
          ? mainAgentUnavailable
            ? L("主猫未就绪，自动整理已暂停", "Main Cat isn't ready — auto-organize paused")
            : L("暂无记录，等聊天中自然浮现", "No notes yet — will fill in naturally as you chat")
          : mem.content}
      </div>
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
  mainAgentUnavailable,
  onCatFilterChange,
  onSelectMemory,
  onToggleVisPopover,
}: CompanionMemoriesListProps) {
  const { L } = useI18n();
  const filterStatusLabel =
    catFilter === "all"
      ? L(`全部 · ${totalCount}`, `All · ${totalCount}`)
      : L(
          `${agentById.get(catFilter)?.displayName ?? catFilter}可见 ${memories.length} / ${totalCount}`,
          `Visible to ${agentById.get(catFilter)?.displayName ?? catFilter}: ${memories.length} / ${totalCount}`,
        );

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
        </div>
        <div className="comp-catbar-status">
          <span>{filterStatusLabel}</span>
          {catFilter !== "all" && (
            <button type="button" className="comp-tiny-btn" onClick={() => onCatFilterChange("all")}>
              {L("重置", "Reset")}
            </button>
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
            mainAgentUnavailable={mainAgentUnavailable}
            onSelectMemory={onSelectMemory}
            onToggleVisPopover={onToggleVisPopover}
          />
        ))}
      </div>
    </>
  );
}
