import { Infinity as InfinityIcon, Pin, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { isFriendTopic, isGroupTopic, type Agent, type Topic } from "../../lib/api";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { splitPinnedTopics } from "../../lib/sidebarView";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { SearchField } from "../../ui/SearchField";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import {
  topicStatusClass,
  type MultiHostInboxEntry,
  type TopicQuickFilter,
} from "./mobileTypes";

export interface MobileTopicsSheetProps {
  open: boolean;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  topics: Topic[];
  agentById: Map<string, Agent>;
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSelectTopic: (tid: string) => void;
  onOpenFriends: () => void;
  onOpenNewTopic: () => void;
  onOpenDevices: () => void;
}

function filterMobileTopics(
  topics: Topic[],
  searchQuery: string,
  topicFilter: TopicQuickFilter,
): Topic[] {
  const q = searchQuery.trim().toLowerCase();
  let list = topics.filter((t) => !t.archived);
  if (topicFilter === "active") {
    list = list.filter((t) => t.status === "working");
  } else if (topicFilter === "unread") {
    list = list.filter((t) => t.unreadCount > 0);
  } else if (topicFilter === "needs_reply") {
    list = list.filter((t) => t.status === "needs_reply" || t.status === "error");
  } else if (topicFilter === "pinned") {
    list = list.filter((t) => t.pinned);
  }
  if (!q) return list;
  return list.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      (t.statusNote ?? "").toLowerCase().includes(q) ||
      (t.needsReplyNote ?? "").toLowerCase().includes(q) ||
      t.projects.some((p) => p.name.toLowerCase().includes(q)),
  );
}

function MobileTopicRow({
  topic: t,
  index,
  isSelected,
  agentById,
  L,
  onSelectTopic,
}: {
  topic: Topic;
  index: number;
  isSelected: boolean;
  agentById: Map<string, Agent>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  const topicLead = t.leadAgentId ? agentById.get(t.leadAgentId) : undefined;
  const primaryProj = t.projects[0];
  return (
    <div>
      {index > 0 && <div className="m-bs-div" />}
      <button
        type="button"
        className={`m-bs-row${isSelected ? " is-selected" : ""}${t.unreadCount > 0 ? " is-unread" : ""}`}
        onClick={() => onSelectTopic(t.id)}
      >
        {topicLead ? (
          <AgentAvatar agent={topicLead} size={AVATAR_SIZE.compact} />
        ) : (
          <span className="m-bs-row-dotwrap">
            {t.status === "working" ? (
              <WorkingIndicator size={12} />
            ) : (
              <span className={`m-dot ${topicStatusClass(t.status)}`} />
            )}
          </span>
        )}
        <span className="m-bs-row-main">
          <span className="m-bs-row-title-line">
            {t.pinned && <Pin size={11} className="m-topic-pin-ico" />}
            <span className="m-bs-row-title">{getTopicDisplayTitle(t.title, L)}</span>
            {t.endlessMode && <InfinityIcon size={12} className="m-topic-endless-ico" />}
          </span>
          <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>
            {primaryProj
              ? `${primaryProj.name}${t.needsReplyNote || t.statusNote ? ` · ${t.needsReplyNote || t.statusNote}` : ""}`
              : t.needsReplyNote || t.statusNote || (isGroupTopic(t) || isFriendTopic(t) ? L("好友与群聊", "Friends & Groups") : L("纯讨论", "General"))}
          </span>
        </span>
        {t.unreadCount > 0 ? (
          <span className="m-topic-unread">{t.unreadCount}</span>
        ) : t.status === "working" ? (
          <WorkingIndicator size={12} />
        ) : (
          <span className={`m-dot ${topicStatusClass(t.status)}`} />
        )}
      </button>
    </div>
  );
}

function MobileTopicSection({
  title,
  topics,
  activeTopicId,
  agentById,
  L,
  onSelectTopic,
}: {
  title?: string;
  topics: Topic[];
  activeTopicId: string | undefined;
  agentById: Map<string, Agent>;
  L: (zh: string, en: string) => string;
  onSelectTopic: (tid: string) => void;
}) {
  if (topics.length === 0) return null;
  return (
    <>
      {title && (
        <div className="m-bs-sec">
          <span>{title}</span>
          <span>{topics.length}</span>
        </div>
      )}
      <div className="m-bs-group">
        {topics.map((t, idx) => (
          <MobileTopicRow
            key={t.id}
            topic={t}
            index={idx}
            isSelected={t.id === activeTopicId}
            agentById={agentById}
            L={L}
            onSelectTopic={onSelectTopic}
          />
        ))}
      </div>
    </>
  );
}

function MobileTopicsHostBar({
  hosts,
  activeHost,
  pendingByHost,
  L,
  onOpenDevices,
}: {
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
}) {
  return (
    <div className="m-dev-pills no-scrollbar">
      {hosts.map((h) => {
        const cnt = pendingByHost[h.deviceId]?.length ?? 0;
        return (
          <button
            key={h.deviceId}
            type="button"
            className={`m-dev-pill${h.deviceId === activeHost?.deviceId ? " is-active" : ""}`}
            onClick={() => relayClient.setActiveHost(h.deviceId)}
          >
            <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
            <span>{h.deviceName}</span>
            {cnt > 0 && <span className="m-dev-pill-cnt">{cnt}</span>}
          </button>
        );
      })}
      <button type="button" className="m-dev-pill" onClick={onOpenDevices}>
        <Plus size={13} />
        <span>{L("配对", "Pair")}</span>
      </button>
    </div>
  );
}

function MobileTopicsFilterPills({
  topicFilter,
  L,
  onChange,
}: {
  topicFilter: TopicQuickFilter;
  L: (zh: string, en: string) => string;
  onChange: (next: TopicQuickFilter) => void;
}) {
  const filters: { id: TopicQuickFilter; label: string }[] = [
    { id: "all", label: L("全部", "All") },
    { id: "active", label: L("干活中", "Working") },
    { id: "unread", label: L("未读", "Unread") },
    { id: "needs_reply", label: L("待处理", "Needs attention") },
    { id: "pinned", label: L("置顶", "Pinned") },
  ];
  return (
    <div className="m-filter-pills no-scrollbar">
      {filters.map((f) => (
        <button
          key={f.id}
          type="button"
          className={`m-filter-pill${topicFilter === f.id ? " is-active" : ""}`}
          onClick={() => onChange(f.id)}
        >
          {f.label}
        </button>
      ))}
    </div>
  );
}

export function MobileTopicsSheet({
  open,
  hosts,
  activeHost,
  activeTopic,
  topics,
  agentById,
  pendingByHost,
  L,
  onClose,
  onSelectTopic,
  onOpenFriends,
  onOpenNewTopic,
  onOpenDevices,
}: MobileTopicsSheetProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [topicFilter, setTopicFilter] = useState<TopicQuickFilter>("all");

  const filteredTopics = useMemo(
    () => filterMobileTopics(topics, searchQuery, topicFilter),
    [topics, searchQuery, topicFilter],
  );
  const { pinnedItems: pinnedTopics, regularItems: regularTopics } = useMemo(
    () => splitPinnedTopics(filteredTopics, "activity"),
    [filteredTopics],
  );
  const friendAndGroupTopics = useMemo(
    () => regularTopics.filter((t) => isGroupTopic(t) || isFriendTopic(t)),
    [regularTopics],
  );
  const regularWorkspaceTopics = useMemo(
    () => regularTopics.filter((t) => !isGroupTopic(t) && !isFriendTopic(t)),
    [regularTopics],
  );
  const activeAttentionTopics = useMemo(
    () => regularWorkspaceTopics.filter((t) => t.status !== "idle"),
    [regularWorkspaceTopics],
  );
  const recentIdleTopics = useMemo(
    () => regularWorkspaceTopics.filter((t) => t.status === "idle"),
    [regularWorkspaceTopics],
  );

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("话题与设备", "Topics & Devices")}
      header={
        <>
          <h3>{L("话题与设备", "Topics & Devices")}</h3>
          <div className="m-bs-head-right">
            <button type="button" className="btn subtle btn-sm" disabled={!activeHost?.online} onClick={onOpenFriends}>
              {L("好友", "Friends")}
            </button>
            <button
              type="button"
              className="btn subtle btn-sm"
              disabled={!activeHost?.online}
              onClick={onOpenNewTopic}
            >
              <Plus size={13} />
              <span>{L("新话题", "New Topic")}</span>
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </div>
        </>
      }
    >
      <MobileTopicsHostBar
        hosts={hosts}
        activeHost={activeHost}
        pendingByHost={pendingByHost}
        L={L}
        onOpenDevices={onOpenDevices}
      />

      <SearchField
        variant="card"
        size="lg"
        fullWidth
        enterKeyHint="search"
        placeholder={L("搜索话题或项目…", "Search topics or projects…")}
        value={searchQuery}
        onChange={setSearchQuery}
      />

      <MobileTopicsFilterPills topicFilter={topicFilter} L={L} onChange={setTopicFilter} />

      {topicFilter === "pinned" ? (
        <MobileTopicSection
          topics={pinnedTopics}
          activeTopicId={activeTopic?.id}
          agentById={agentById}
          L={L}
          onSelectTopic={onSelectTopic}
        />
      ) : (
        <>
          <MobileTopicSection
            title={L("置顶", "Pinned")}
            topics={pinnedTopics}
            activeTopicId={activeTopic?.id}
            agentById={agentById}
            L={L}
            onSelectTopic={onSelectTopic}
          />
          <MobileTopicSection
            title={L("好友与群聊", "Friends & Groups")}
            topics={friendAndGroupTopics}
            activeTopicId={activeTopic?.id}
            agentById={agentById}
            L={L}
            onSelectTopic={onSelectTopic}
          />
          <MobileTopicSection
            title={L("进行中与待处理", "Active & Needs Attention")}
            topics={activeAttentionTopics}
            activeTopicId={activeTopic?.id}
            agentById={agentById}
            L={L}
            onSelectTopic={onSelectTopic}
          />
          <MobileTopicSection
            title={L("最近话题", "Recent Topics")}
            topics={recentIdleTopics}
            activeTopicId={activeTopic?.id}
            agentById={agentById}
            L={L}
            onSelectTopic={onSelectTopic}
          />
        </>
      )}

      {filteredTopics.length === 0 && (
        <div className="m-bs-empty">{L("没有匹配的话题", "No matching topics")}</div>
      )}
    </MobileBottomSheet>
  );
}
