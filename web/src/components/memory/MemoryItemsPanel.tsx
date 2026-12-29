import { useState } from "react";
import { Brain, Folder, Pencil, Trash2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import type { Agent, MemoryCreateRequest, MemoryItem, MemoryScope, MemoryStatus, Project } from "../../lib/api";
import {
  agentName,
  errorText,
  formatMemoryDateTime,
  memoryKindLabel,
  memoryScopeLabel,
  memorySummary,
  withEditingMemoryItem,
} from "../../lib/memoryViewUtils";
import { MemoryItemForm, MemoryStateBox } from "./MemoryItemForm";

export interface MemoryItemsPanelProps {
  items: MemoryItem[];
  itemsLoading: boolean;
  itemsErr: string | null;
  status: MemoryStatus | null;
  statusErr: string | null;
  summary: ReturnType<typeof memorySummary>;
  readyAgents: Agent[];
  agents: Agent[];
  projects: Project[];
  agentMap: Map<string, Agent>;
  projectMap: Map<string, Project>;
  debouncedQuery: string;
  scopeFilter: MemoryScope | "";
  creating: boolean;
  onSetCreating: (next: boolean) => void;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onClearFilters: () => void;
  onCreate: (body: MemoryCreateRequest) => Promise<void>;
  onUpdate: (item: MemoryItem, body: MemoryCreateRequest) => Promise<void>;
  onDelete: (item: MemoryItem) => Promise<void>;
  onNotice: (notice: { kind: "ok" | "err"; text: string }) => void;
}

function MemoryItemCard({
  item, project, agent, isEditing, isConfirmingDelete, busy, agents, projects,
  onStartEdit, onCancelEdit, onSaveEdit, onStartDelete, onCancelDelete, onConfirmDelete,
}: {
  item: MemoryItem;
  project?: Project;
  agent?: Agent;
  isEditing: boolean;
  isConfirmingDelete: boolean;
  busy: boolean;
  agents: Agent[];
  projects: Project[];
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (body: MemoryCreateRequest) => Promise<void>;
  onStartDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const { L } = useI18n();
  return (
    <article className="mem-item">
      <div className="mem-item-head">
        <div className="mem-tags">
          <span className={`mem-tag is-${item.scope}`}>{memoryScopeLabel(item.scope)}</span>
          <span className="mem-tag">{memoryKindLabel(item.kind)}</span>
          {project && <span className="mem-owner"><Folder size={11} /><span>{project.name}</span></span>}
          {agent && <span className="mem-owner"><AgentAvatar agent={agent} size={AVATAR_SIZE.chip} /><span>{agentName(agent)}</span></span>}
        </div>
        <time className="mem-time" dateTime={item.updatedAt} title={item.updatedAt}>{formatMemoryDateTime(item.updatedAt)}</time>
      </div>
      {isEditing ? (
        <MemoryItemForm item={item} agents={agents} projects={projects} onSubmit={onSaveEdit} onCancel={onCancelEdit} />
      ) : isConfirmingDelete ? (
        <div className="mem-confirm" role="alert">
          <span>{L("遗忘后不可恢复，确认删除这条记忆？", "Forget this memory permanently?")}</span>
          <div className="mem-form-actions">
            <button type="button" className="btn btn-sm" autoFocus disabled={busy} onClick={onCancelDelete}>{L("取消", "Cancel")}</button>
            <button type="button" className="btn btn-sm danger" disabled={busy} onClick={onConfirmDelete}>{busy ? L("遗忘中…", "Forgetting…") : L("确认遗忘", "Confirm")}</button>
          </div>
        </div>
      ) : (
        <>
          <p className="mem-item-text">{item.text}</p>
          <div className="mem-item-actions">
            <button type="button" className="btn btn-sm ghost" onClick={onStartEdit}><Pencil size={12} /><span>{L("编辑", "Edit")}</span></button>
            <button type="button" className="btn btn-sm ghost danger-ghost" onClick={onStartDelete}><Trash2 size={12} /><span>{L("遗忘", "Forget")}</span></button>
          </div>
        </>
      )}
    </article>
  );
}

export function MemoryItemsPanel({
  items, itemsLoading, itemsErr, status, statusErr, summary, readyAgents, agents, projects,
  agentMap, projectMap, debouncedQuery, scopeFilter, creating, onSetCreating,
  onOpenSettings, onOpenMemberSettings, onClearFilters, onCreate, onUpdate, onDelete, onNotice,
}: MemoryItemsPanelProps) {
  const { L } = useI18n();
  const [editingItem, setEditingItem] = useState<MemoryItem | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState("");
  const visibleItems = withEditingMemoryItem(items, editingItem);

  const handleUpdate = async (item: MemoryItem, body: MemoryCreateRequest) => {
    await onUpdate(item, body);
    setEditingItem(null);
    onNotice({ kind: "ok", text: L("已保存记忆修改", "Memory updated") });
  };

  const handleDelete = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      await onDelete(item);
      setConfirmDeleteId(null);
      onNotice({ kind: "ok", text: L("已遗忘该条记忆", "Memory forgotten") });
    } catch (e) {
      onNotice({ kind: "err", text: L("遗忘失败：", "Could not forget memory: ") + errorText(e) });
    } finally {
      setBusyId("");
    }
  };

  return (
    <div id="data-panel-memory" role="tabpanel" aria-labelledby="data-tab-memory" className="mem-panel">
      {creating && (
        <MemoryItemForm onOpenMemberSettings={onOpenMemberSettings} agents={agents} projects={projects} onSubmit={onCreate} onCancel={() => onSetCreating(false)} />
      )}
      {itemsLoading && visibleItems.length === 0 ? (
        <MemoryStateBox><WorkingIndicator tone="inherit" size={17} /><span>{L("正在读取长尾记忆…", "Loading memories…")}</span></MemoryStateBox>
      ) : visibleItems.length === 0 && (itemsErr || statusErr) ? null : visibleItems.length === 0 && !status ? (
        <MemoryStateBox>{summary.label}</MemoryStateBox>
      ) : visibleItems.length === 0 ? (
        creating ? null : (
          <MemoryStateBox>
            <Brain size={20} />
            <strong>{debouncedQuery || scopeFilter ? L("没有匹配的记忆", "No matching memories") : L("还没有长尾记忆", "No long-tail memories yet")}</strong>
            {debouncedQuery || scopeFilter ? (
              <span>{L("换个关键词或范围试试。", "Try a different keyword or scope.")}</span>
            ) : (
              <>
                {summary.agent ? (
                  <span className="mem-inline">
                    <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />
                    {L(`${agentName(summary.agent)} 会从后续符合条件的对话中提炼记忆。`, `${agentName(summary.agent)} will summarize eligible future conversations.`)}
                  </span>
                ) : summary.state !== "unavailable" && (
                  <span>
                    {readyAgents.length
                      ? L("自动摘要尚未开启。你可以手动新建记忆，也可以让猫猫从后续对话中提炼。", "Auto summary is off. Add memories manually or summarize future conversations.")
                      : L("添加可用成员后，才能自动提炼对话。", "Add an available member to summarize conversations.")}
                  </span>
                )}
                <div className="mem-inline">
                  {summary.state === "off" && (
                    <button className="btn btn-sm primary" onClick={readyAgents.length ? onOpenSettings : onOpenMemberSettings}>
                      {readyAgents.length ? L("设置自动摘要", "Set up auto summary") : L("添加成员", "Add member")}
                    </button>
                  )}
                  <button className="btn btn-sm" onClick={() => onSetCreating(true)}>{L("新建记忆", "New memory")}</button>
                </div>
              </>
            )}
            {(debouncedQuery || scopeFilter) && <button type="button" className="btn btn-sm" onClick={onClearFilters}>{L("清空筛选", "Clear filters")}</button>}
          </MemoryStateBox>
        )
      ) : (
        <div className="mem-list">
          {visibleItems.map((item) => (
            <MemoryItemCard
              key={item.id} item={item}
              project={item.projectId ? projectMap.get(item.projectId) : undefined}
              agent={item.agentId ? agentMap.get(item.agentId) : undefined}
              isEditing={editingItem?.id === item.id} isConfirmingDelete={confirmDeleteId === item.id}
              busy={busyId === item.id} agents={agents} projects={projects}
              onStartEdit={() => { setEditingItem(item); setConfirmDeleteId(null); }}
              onCancelEdit={() => setEditingItem(null)} onSaveEdit={(body) => handleUpdate(item, body)}
              onStartDelete={() => { setConfirmDeleteId(item.id); setEditingItem(null); }}
              onCancelDelete={() => setConfirmDeleteId(null)} onConfirmDelete={() => void handleDelete(item)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
