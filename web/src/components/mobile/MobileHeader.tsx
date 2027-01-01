import {
  ArrowUpRight,
  BellOff,
  ChevronDown,
  ChevronLeft,
  Compass,
  Infinity as InfinityIcon,
  Lock,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FriendThreadPeer } from "../../lib/friendPrivacy";
import { useMobileDismiss } from "../../lib/mobileBack";
import {
  api,
  type Agent,
  type Locale,
  type Topic,
  type MessageSearchHit,
} from "../../lib/api";
import type { RelayHostState } from "../../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { topicStatusClass, topicStatusLabel } from "./mobileTypes";

export interface MobileHeaderProps {
  backToParent: boolean;
  childCount: number;
  hasParent: boolean;
  activeHost: RelayHostState | undefined;
  hostCount?: number;
  activeTopic: Topic | undefined;
  topicTitleOverride?: string;
  leadAgent: Agent | undefined;
  agentById: Map<string, Agent>;
  hostLoadError: string;
  hostConnecting: boolean;
  hostConfirmedOffline: boolean;
  hasLoadedContent: boolean;
  statusDismissible: boolean;
  headerDotClass: string;
  resolvedLocale: Locale;
  L: (zh: string, en: string) => string;
  onBack: () => void;
  onOpenTopicSettings: () => void;
  onRetryConnection: () => void;
  onDismissStatus: () => void;
  onJumpAttention?: () => void;
  onSelectSearchMessage: (messageId: string, targetSeq?: number) => void;
  friendPeer?: FriendThreadPeer;
  openingFriend?: boolean;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
}

function MobileHeaderTitle({
  childCount,
  hasParent,
  activeHost,
  hostCount = 1,
  activeTopic,
  topicTitleOverride,
  hostLoadError,
  headerDotClass,
  resolvedLocale,
  L,
  onOpenTopicSettings,
}: Pick<
  MobileHeaderProps,
  | "childCount"
  | "hasParent"
  | "activeHost"
  | "hostCount"
  | "activeTopic"
  | "topicTitleOverride"
  | "hostLoadError"
  | "headerDotClass"
  | "resolvedLocale"
  | "L"
  | "onOpenTopicSettings"
>) {
  if (!activeHost) {
    return (
      <div className="m-head-txt">
        <span className="m-head-title">{L("猫咖远程工作台", "Clowder Remote")}</span>
        <span className="m-head-sub">
          <Lock size={11} />
          <span className="m-head-status">{L("端到端加密", "End-to-end encrypted")}</span>
        </span>
      </div>
    );
  }
  const primaryProject = activeTopic?.projects[0];
  const showHostName = !primaryProject || hostCount > 1;
  const title = topicTitleOverride || activeTopic?.title ||
    (hostLoadError ? L("连接异常", "Connection error") : L("暂无话题", "No topics"));
  const related = childCount ? L(`子话题 ${childCount}`, `Subtopics ${childCount}`) : hasParent ? L("上级话题", "Parent topic") : "";
  return (
    <button
      type="button"
      className="m-head-txt"
      onClick={onOpenTopicSettings}
      aria-label={related
        ? L(`${title}，${related}，查看关联话题与设置`, `${title}, ${related}, related topics and settings`)
        : L(`${title}，查看或调整话题设置`, `${title}, open topic settings`)}
    >
      <span className="m-head-title-line">
        <span className="m-head-title">{title}</span>
        {activeTopic?.muted && <BellOff size={12} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
        {activeTopic?.endlessMode && <InfinityIcon size={13} className="m-head-endless-ico" />}
      </span>
      <span className="m-head-sub">
        {related && <span className="m-head-relations">{related}<ChevronDown size={12} /></span>}
        {headerDotClass === "is-working" ? (
          <WorkingIndicator size={11} />
        ) : (
          <span className={`m-dot ${headerDotClass}`} />
        )}
        <span className="m-head-status">
          {topicStatusLabel(
            activeTopic?.status,
            activeHost.online,
            activeHost.statusKnown,
            resolvedLocale,
          )}
        </span>
        {primaryProject && (
          <>
            <span className="m-head-sep" aria-hidden="true" />
            <span className="m-head-proj">{primaryProject.name}</span>
          </>
        )}
        {showHostName && (
          <>
            <span className="m-head-sep" aria-hidden="true" />
            <span className="m-head-host">{activeHost.deviceName}</span>
          </>
        )}
      </span>
    </button>
  );
}

function MobileInTopicSearchBar({
  topicId,
  agentById,
  L,
  onClose,
  onSelectMessage,
}: {
  topicId: string;
  agentById: Map<string, Agent>;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSelectMessage: (messageId: string, targetSeq?: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<MessageSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [topicId]);

  const trimmed = query.trim();
  useEffect(() => {
    const seq = ++seqRef.current;
    if (!trimmed) {
      setHits([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .search({ topicId, channel: "public", q: trimmed, limit: 30 })
        .then((res) => {
          if (seqRef.current === seq) setHits(res.messages ?? []);
        })
        .catch(() => {
          if (seqRef.current === seq) setHits([]);
        })
        .finally(() => {
          if (seqRef.current === seq) setLoading(false);
        });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [topicId, trimmed]);

  return (
    <div className="m-topic-search">
      <div className="m-topic-search-bar">
        <SearchField
          value={query}
          onChange={setQuery}
          variant="subtle"
          size="md"
          fullWidth
          inputRef={inputRef}
          placeholder={L("搜索本话题聊天记录…", "Search messages in this topic…")}
          ariaLabel={L("搜索本话题消息", "Search topic messages")}
        />
        <button type="button" className="m-topic-search-cancel" onClick={onClose}>
          {L("取消", "Cancel")}
        </button>
      </div>
      {trimmed && (
        <div className="m-topic-search-results">
          {loading ? (
            <div className="m-topic-search-empty">{L("搜索中…", "Searching…")}</div>
          ) : hits.length === 0 ? (
            <div className="m-topic-search-empty">
              {L("本话题下没有匹配的消息", "No matching messages in this topic")}
            </div>
          ) : (
            hits.map((hit) => {
              const ag = hit.agentId ? agentById.get(hit.agentId) : undefined;
              return (
                <button
                  key={hit.messageId}
                  type="button"
                  className="m-topic-search-hit"
                  onClick={() => {
                    onSelectMessage(hit.messageId, hit.seq);
                    onClose();
                  }}
                >
                  {ag ? (
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                  ) : (
                    <span className="m-topic-search-seq">#{hit.seq}</span>
                  )}
                  <span className="m-topic-search-snippet">{hit.snippet}</span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

function MobileHeaderBanners({
  activeHost,
  activeTopic,
  hostLoadError,
  hostConnecting,
  hostConfirmedOffline,
  hasLoadedContent,
  statusDismissible,
  L,
  onRetryConnection,
  onDismissStatus,
  onJumpAttention,
}: Pick<
  MobileHeaderProps,
  | "activeHost"
  | "activeTopic"
  | "hostLoadError"
  | "hostConnecting"
  | "hostConfirmedOffline"
  | "hasLoadedContent"
  | "statusDismissible"
  | "L"
  | "onRetryConnection"
  | "onDismissStatus"
  | "onJumpAttention"
>) {
  return (
    <>
      {activeHost && hasLoadedContent && (hostConnecting || hostConfirmedOffline || hostLoadError) && (
        <div className={`m-conn-bar${hostConfirmedOffline || hostLoadError ? " is-warn" : ""}`}>
          {hostConnecting ? (
            <WorkingIndicator size={11} />
          ) : (
            <span className="m-dot is-needs-reply" />
          )}
          <span className="m-conn-bar-txt">
            {hostConnecting
              ? L("正在重连，恢复后可发送", "Reconnecting. Send when connected.")
              : hostConfirmedOffline
                ? L(
                    `${activeHost.deviceName} 暂时离线，重连后自动同步`,
                    `${activeHost.deviceName} is offline — will sync when back online`,
                  )
                : hostLoadError}
          </span>
          <button type="button" className="m-conn-bar-btn" onClick={onRetryConnection}>
            {L("重试", "Retry")}
          </button>
        </div>
      )}

      {activeHost?.online && activeTopic && statusDismissible && (
        <div className={`m-status-bar${activeTopic.status === "error" ? " is-err" : ""}`}>
          {onJumpAttention ? (
            <button type="button" className="m-status-bar-jump" onClick={onJumpAttention}>
              <span className={`m-dot ${topicStatusClass(activeTopic.status)}`} />
              <span className="m-status-bar-txt">
                {activeTopic.needsReplyNote ||
                  activeTopic.statusNote ||
                  (activeTopic.status === "error"
                    ? L("本话题运行出错", "Error in this topic")
                    : L("等待你的回复", "Waiting for your reply"))}
              </span>
            </button>
          ) : (
            <>
              <span className={`m-dot ${topicStatusClass(activeTopic.status)}`} />
              <span className="m-status-bar-txt">
                {activeTopic.needsReplyNote ||
                  activeTopic.statusNote ||
                  (activeTopic.status === "error"
                    ? L("本话题运行出错", "Error in this topic")
                    : L("等待你的回复", "Waiting for your reply"))}
              </span>
            </>
          )}
          <button type="button" className="m-status-bar-btn" onClick={onDismissStatus}>
            {activeTopic.status === "error" ? L("忽略", "Dismiss") : L("已知晓", "Dismiss")}
          </button>
        </div>
      )}
    </>
  );
}

export function MobileHeader(props: MobileHeaderProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searching = Boolean(searchOpen && props.activeHost?.online && props.activeTopic);
  const closeSearch = () => setSearchOpen(false);
  useMobileDismiss(searching, closeSearch);

  useEffect(() => {
    setSearchOpen(false);
  }, [props.activeTopic?.id]);

  const friendPeer =
    props.activeHost?.online && props.activeTopic && props.friendPeer?.kind === "friend"
      ? props.friendPeer
      : null;

  return (
    <>
      <header className="m-header">
        <button
          type="button"
          className="m-hdr-icon-btn m-head-back-btn"
          onClick={searching ? closeSearch : props.onBack}
          aria-label={searching ? props.L("关闭搜索", "Close search") : props.backToParent ? props.L("返回上级话题", "Back to parent topic") : props.L("返回对话列表", "Back to chats")}
        >
          <ChevronLeft size={21} />
        </button>

        <MobileHeaderTitle
          childCount={props.childCount}
          hasParent={props.hasParent}
          activeHost={props.activeHost}
          hostCount={props.hostCount}
          activeTopic={props.activeTopic}
          topicTitleOverride={props.topicTitleOverride}
          hostLoadError={props.hostLoadError}
          headerDotClass={props.headerDotClass}
          resolvedLocale={props.resolvedLocale}
          L={props.L}
          onOpenTopicSettings={props.onOpenTopicSettings}
        />

        <div className="m-head-right">
          {friendPeer && props.onOpenFriendChat && (
            <button
              type="button"
              className={`m-hdr-friend-btn${props.openingFriend ? " is-opening" : ""}`}
              disabled={props.openingFriend}
              aria-busy={props.openingFriend || undefined}
              onClick={() => void props.onOpenFriendChat?.(friendPeer.deviceId, props.activeTopic?.id)}
              aria-label={props.L(
                `打开与 ${friendPeer.name} 的 1v1 对话`,
                `Open 1v1 chat with ${friendPeer.name}`,
              )}
              title={props.L(
                `打开与 ${friendPeer.name} 的 1v1 对话`,
                `Open 1v1 chat with ${friendPeer.name}`,
              )}
            >
              <HumanAvatar
                name={friendPeer.name}
                avatar={friendPeer.friend.avatar}
                size={18}
                shape="circle"
                fallbackInitial="?"
                badge={friendPeer.online ? <span className="m-hdr-friend-dot" aria-hidden="true" /> : undefined}
              />
              <span className="m-hdr-friend-name">{friendPeer.name}</span>
              <ArrowUpRight size={12} strokeWidth={2} className="m-hdr-friend-arrow" aria-hidden="true" />
            </button>
          )}
          {props.activeHost?.online && props.activeTopic && (
            <button
              type="button"
              className={`m-hdr-icon-btn${searchOpen ? " is-active" : ""}`}
              onClick={() => setSearchOpen((v) => !v)}
              aria-label={props.L("搜索本话题消息", "Search in topic")}
              title={props.L("搜索本话题消息", "Search in topic")}
            >
              <Search size={16} />
            </button>
          )}
          {props.activeHost && props.activeTopic && (
            <button
              type="button"
              className={`m-lead-btn${props.leadAgent ? " has-lead" : ""}`}
              onClick={props.onOpenTopicSettings}
              title={
                props.leadAgent
                  ? props.L(
                      `统筹：${props.leadAgent.displayName}（点击调整话题设置）`,
                      `Lead: ${props.leadAgent.displayName} (tap for topic settings)`,
                    )
                  : props.L("设置本话题统筹与选项", "Topic lead & settings")
              }
              aria-label={
                props.leadAgent
                  ? props.L(`统筹：${props.leadAgent.displayName}`, `Lead: ${props.leadAgent.displayName}`)
                  : props.L("话题设置", "Topic settings")
              }
            >
              {props.leadAgent ? (
                <>
                  <AgentAvatar agent={props.leadAgent} size={AVATAR_SIZE.control} />
                  <span className="m-lead-compass">
                    <Compass size={9} />
                  </span>
                </>
              ) : (
                <Compass size={15} />
              )}
            </button>
          )}
        </div>
      </header>

      {searching && props.activeTopic && (
        <MobileInTopicSearchBar
          topicId={props.activeTopic.id}
          agentById={props.agentById}
          L={props.L}
          onClose={closeSearch}
          onSelectMessage={props.onSelectSearchMessage}
        />
      )}

      <MobileHeaderBanners
        activeHost={props.activeHost}
        activeTopic={props.activeTopic}
        hostLoadError={props.hostLoadError}
        hostConnecting={props.hostConnecting}
        hostConfirmedOffline={props.hostConfirmedOffline}
        hasLoadedContent={props.hasLoadedContent}
        statusDismissible={props.statusDismissible}
        L={props.L}
        onRetryConnection={props.onRetryConnection}
        onDismissStatus={props.onDismissStatus}
        onJumpAttention={props.onJumpAttention}
      />
    </>
  );
}
