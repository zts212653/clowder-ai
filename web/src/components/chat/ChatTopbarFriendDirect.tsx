import {
  friendDirectTargetToAgent,
  type FriendDirectTarget,
} from "../../lib/friendDirect";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import "./ChatTopbarFriendDirect.css";

export function TopbarFriendDirectGroup({
  friendTargets,
  activeDirectTarget,
  onToggleFriendTarget,
  L,
}: {
  friendTargets: readonly FriendDirectTarget[];
  activeDirectTarget?: FriendDirectTarget | null;
  onToggleFriendTarget?: (target: FriendDirectTarget) => void;
  L: (zh: string, en: string) => string;
}) {
  if (friendTargets.length === 0 || !onToggleFriendTarget) return null;
  const status = friendTargets[0].status;
  const latencyMs = friendTargets[0].latencyMs;
  const statusTitle =
    status === "lan"
      ? latencyMs
        ? L(`内网直连 · ${latencyMs}ms`, `LAN direct · ${latencyMs}ms`)
        : L("内网直连", "LAN direct")
      : status === "relay"
        ? latencyMs
          ? L(`中继在线 · ${latencyMs}ms`, `Relay online · ${latencyMs}ms`)
          : L("中继在线", "Relay online")
        : L("当前离线", "Currently offline");

  return (
    <div
      className={`topbar-friend-cats is-${status}`}
      title={L(
        `点选对方猫即可本条直传（${statusTitle}）`,
        `Click a friend's cat to direct-send this message (${statusTitle})`,
      )}
    >
      <span className="topbar-friend-cats-label">
        <span className={`topbar-friend-dot is-${status}`} aria-hidden="true" />
        <span>{L("直传", "Direct")}</span>
      </span>
      {friendTargets.slice(0, 3).map((ft) => {
        const picked =
          activeDirectTarget?.id === ft.id && activeDirectTarget.handle === ft.handle;
        const label = ft.catName || ft.friendName;
        return (
          <button
            key={`${ft.friendDeviceId}:${ft.id}`}
            type="button"
            className={`topbar-friend-cat-chip${picked ? " is-picked" : ""}`}
            aria-pressed={picked}
            title={
              picked
                ? L(`取消直传给 ${ft.displayLabel}`, `Cancel direct-send to ${ft.displayLabel}`)
                : L(
                    `插入 @${ft.handle} 本条直传给 ${ft.displayLabel}（${statusTitle}）`,
                    `Insert @${ft.handle} to direct-send to ${ft.displayLabel} (${statusTitle})`,
                  )
            }
            onClick={() => onToggleFriendTarget(ft)}
          >
            <AgentAvatar agent={friendDirectTargetToAgent(ft)} size={AVATAR_SIZE.inline} />
            <span className="topbar-friend-cat-name">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
