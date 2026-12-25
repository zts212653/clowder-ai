import { Compass, Plus, QrCode, Sparkles } from "lucide-react";
import type { CommunityCircle, FriendsSnapshot, SocialStateView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  filterCirclesByQuery,
  filterFriendsByQuery,
  type SocialSelection,
} from "../../lib/socialPlaza";
import { useUserProfile } from "../../lib/uiStyle";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { formatFriendStatusLabel } from "./friendsUtils";

export interface SocialRailPaneProps {
  snapshot: FriendsSnapshot | null;
  socialState: SocialStateView | null;
  plazaAvailable: boolean;
  loading?: boolean;
  mobile?: boolean;
  circles: CommunityCircle[];
  selection: SocialSelection;
  query: string;
  loadingCard: boolean;
  onQueryChange: (next: string) => void;
  onSelect: (next: SocialSelection) => void;
  onOpenCard: () => void;
  onOpenAdd: () => void;
}

function SocialPlazaCirclesSection({
  circles,
  selection,
  onSelect,
}: {
  circles: CommunityCircle[];
  selection: SocialSelection;
  onSelect: (next: SocialSelection) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="social-rail-sec">
        <span>{L("广场与圈子", "Plaza & Circles")}</span>
      </div>

      <button
        type="button"
        className={`social-rail-row${selection.kind === "all" ? " is-selected" : ""}`}
        onClick={() => onSelect({ kind: "all" })}
      >
        <span className="social-rail-ico">
          <Compass size={14} strokeWidth={1.85} />
        </span>
        <span className="social-rail-label">{L("全部动态", "All Posts")}</span>
      </button>

      {circles.map((circle) => {
        const active = selection.kind === "circle" && selection.circleId === circle.id;
        return (
          <button
            key={circle.id}
            type="button"
            className={`social-rail-row${active ? " is-selected" : ""}`}
            onClick={() => onSelect({ kind: "circle", circleId: circle.id })}
          >
            <span
              className="social-circle-dot"
              style={{ backgroundColor: circle.color || "var(--blue)" }}
            />
            <span className="social-rail-label">{circle.name}</span>
            {circle.active7d > 0 && <span className="social-rail-num">{circle.active7d}</span>}
          </button>
        );
      })}
    </>
  );
}

export function SocialRailPane({
  snapshot,
  socialState,
  plazaAvailable,
  loading = false,
  mobile = false,
  circles,
  selection,
  query,
  loadingCard,
  onQueryChange,
  onSelect,
  onOpenCard,
  onOpenAdd,
}: SocialRailPaneProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();

  const myName =
    (plazaAvailable ? socialState?.config.draft.displayName.trim() : "") ||
    userProfile.name.trim() ||
    snapshot?.profile.displayName ||
    L("我的名片", "My Card");
  const myAvatar = userProfile.avatar || snapshot?.profile.avatar || "";
  const published = Boolean(socialState?.config.published);
  const localStatusClass = snapshot?.lanListening
    ? "is-lan"
    : snapshot?.relayConnected
      ? "is-relay"
      : "is-offline";

  const visibleCircles = plazaAvailable ? filterCirclesByQuery(circles, query) : [];
  const friends = snapshot?.friends ?? [];
  const visibleFriends = filterFriendsByQuery(friends, query);
  const incomingCount = snapshot?.incomingRequests.length ?? 0;
  const outgoingCount = snapshot?.outgoingRequests.length ?? 0;
  const hasKnocks = incomingCount > 0 || outgoingCount > 0;

  return (
    <aside className="social-rail">
      {!mobile && (
        <div className="social-rail-head">
          <h2 className="social-rail-title">
            {plazaAvailable ? L("猫猫社交", "Cat Social") : L("猫猫好友", "Cat Friends")}
          </h2>
          <div className="friends-head-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenCard}
              disabled={loadingCard}
              title={L("查看我的猫咖名片", "Show my Clowder Card")}
              aria-label={L("查看我的猫咖名片", "Show my Clowder Card")}
            >
              <QrCode size={15} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenAdd}
              title={L("用猫咖号加熟人", "Add friend by Friend ID")}
              aria-label={L("用猫咖号加熟人", "Add friend by Friend ID")}
            >
              <Plus size={15} strokeWidth={2} />
            </button>
          </div>
        </div>
      )}

      <div className="social-rail-search">
        <SearchField
          variant="subtle"
          size="sm"
          fullWidth
          value={query}
          onChange={onQueryChange}
          placeholder={
            plazaAvailable
              ? L("筛圈子或好友…", "Filter circles or friends…")
              : L("筛好友…", "Filter friends…")
          }
          ariaLabel={
            plazaAvailable
              ? L("仅在本机筛选圈子与好友", "Filter circles and friends locally")
              : L("仅在本机筛选好友", "Filter friends locally")
          }
        />
      </div>

      <button
        type="button"
        className={`social-me-row${selection.kind === "me" ? " is-selected" : ""}`}
        onClick={() => onSelect({ kind: "me" })}
      >
        <HumanAvatar
          name={myName}
          avatar={myAvatar}
          size={22}
          badge={
            !plazaAvailable ? <span className={`friends-status-dot ${localStatusClass}`} /> : undefined
          }
        />
        <span className="social-rail-label social-me-label">{L("我的名片", "My Card")}</span>
        {plazaAvailable && (
          <span
            className={`social-pub-dot ${published ? "is-published" : "is-draft"}`}
            title={
              published ? L("广场已公开", "Published to plaza") : L("未公开或待确认草稿", "Not published yet")
            }
          />
        )}
      </button>

      <div className="social-rail-scroll thin-scroll">
        {plazaAvailable && (
          <SocialPlazaCirclesSection
            circles={visibleCircles}
            selection={selection}
            onSelect={onSelect}
          />
        )}

        <div className="social-rail-sec">
          <span>{L("好友", "Friends")}</span>
          <span>{friends.length}</span>
        </div>

        {hasKnocks && (
          <button
            type="button"
            className={`social-rail-row${selection.kind === "knocks" ? " is-selected" : ""}`}
            onClick={() => onSelect({ kind: "knocks" })}
          >
            <span className="social-rail-ico is-accent">
              <Sparkles size={14} strokeWidth={1.85} />
            </span>
            <span className="social-rail-label">
              {plazaAvailable ? L("新的敲门", "New Knocks") : L("新的好友", "Friend Requests")}
            </span>
            {incomingCount > 0 && <span className="friends-req-count">{incomingCount}</span>}
          </button>
        )}

        {loading && friends.length === 0 ? (
          <div className="social-rail-empty">{L("加载中…", "Loading…")}</div>
        ) : visibleFriends.length === 0 ? (
          <div className="social-rail-empty">
            {query.trim()
              ? L("没有匹配的好友", "No matching friends")
              : plazaAvailable
                ? L("还没有好友，可从广场敲门或点 + 添加", "No friends yet")
                : mobile
                  ? L("还没有好友", "No friends yet")
                  : L("还没有好友，点右上角二维码或 + 添加", "No friends yet. Share your Friend ID or click + to add.")}
          </div>
        ) : (
          visibleFriends.map((friend) => {
            const active = selection.kind === "friend" && selection.deviceId === friend.deviceId;
            const statusLabel = formatFriendStatusLabel(friend.status, friend.latencyMs, L);
            return (
              <button
                key={friend.deviceId}
                type="button"
                className={`social-rail-row${active ? " is-selected" : ""}`}
                title={`${friend.name} · ${statusLabel}`}
                onClick={() => onSelect({ kind: "friend", deviceId: friend.deviceId })}
              >
                <HumanAvatar
                  name={friend.name}
                  avatar={friend.avatar}
                  size={20}
                  fallbackInitial="?"
                  badge={<span className={`friends-status-dot is-${friend.status}`} />}
                />
                <span className="social-rail-label">{friend.name}</span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
