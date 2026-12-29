import type { ReactNode } from "react";
import type { FriendView, Topic } from "../lib/api";
import { extractFriendDeviceIdFromFriendThreadTopic } from "../lib/friendPrivacy";
import { parseHumanAvatar } from "../lib/humanAvatar";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE } from "./AgentAvatar";
import "./HumanAvatar.css";

export interface HumanAvatarProps {
  name?: string;
  avatar?: string;
  size?: number;
  shape?: "rounded" | "circle";
  fallbackInitial?: string;
  className?: string;
  title?: string;
  /** Optional status indicator rendered as a corner overlay (e.g. online dot). */
  badge?: ReactNode;
}

export function HumanAvatar({
  name,
  avatar,
  size = AVATAR_SIZE.message,
  shape = "rounded",
  fallbackInitial,
  className = "",
  title,
  badge,
}: HumanAvatarProps) {
  const { L } = useI18n();
  const resolvedFallback = fallbackInitial ?? L("我", "M");
  const parsed = parseHumanAvatar(avatar, name, resolvedFallback);
  const borderRadius = shape === "circle" ? "50%" : Math.max(6, Math.round(size * 0.27));
  const displayName = (name ?? "").trim() || resolvedFallback;

  return (
    <span
      className={`human-avatar-wrap${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      title={title}
    >
      <span
        className="human-avatar"
        data-tone={parsed.kind === "mono" ? parsed.tone : undefined}
        style={{
          width: size,
          height: size,
          borderRadius,
          fontSize:
            parsed.kind === "emoji"
              ? Math.round(size * 0.54)
              : Math.round(size * 0.44),
        }}
      >
        {parsed.kind === "image" ? (
          <img src={parsed.src} alt={displayName} />
        ) : parsed.kind === "emoji" ? (
          <span>{parsed.emoji}</span>
        ) : (
          <span>{parsed.initial}</span>
        )}
      </span>
      {badge}
    </span>
  );
}

export function FriendThreadAvatar({
  topic,
  friendsByDeviceId,
  size = 16,
  className = "topic-row-friend",
  statusColor,
  statusLabel,
}: {
  topic: Topic;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  size?: number;
  className?: string;
  statusColor?: string;
  statusLabel?: string;
}) {
  const { L } = useI18n();
  const deviceId = extractFriendDeviceIdFromFriendThreadTopic(topic);
  const friend = deviceId ? friendsByDeviceId?.get(deviceId) : undefined;
  const friendName = friend?.name?.trim() || "";
  const base = friendName
    ? L(`好友来信 · 来自 ${friendName}`, `Friend thread · from ${friendName}`)
    : L("好友来信", "Friend thread");
  return (
    <span className={className} title={statusLabel ? `${base} · ${statusLabel}` : base}>
      <HumanAvatar
        name={friendName || topic.title}
        avatar={friend?.avatar}
        size={size}
        shape="circle"
        fallbackInitial="?"
        badge={
          statusColor ? (
            <span className="topic-row-friend-dot" style={{ background: statusColor }} aria-label={statusLabel} />
          ) : undefined
        }
      />
    </span>
  );
}
