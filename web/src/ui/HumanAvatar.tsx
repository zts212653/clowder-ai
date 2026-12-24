import type { ReactNode } from "react";
import { parseHumanAvatar } from "../lib/humanAvatar";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE } from "./AgentAvatar";
import "./HumanAvatar.css";

export interface HumanAvatarProps {
  name?: string;
  avatar?: string;
  size?: number;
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
  fallbackInitial,
  className = "",
  title,
  badge,
}: HumanAvatarProps) {
  const { L } = useI18n();
  const resolvedFallback = fallbackInitial ?? L("我", "M");
  const parsed = parseHumanAvatar(avatar, name, resolvedFallback);
  const radius = Math.max(6, Math.round(size * 0.27));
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
          borderRadius: radius,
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
