export interface DataNavStatus {
  dataCount?: number;
  dataLivePulse?: boolean;
}

export function buildDataNavTitle(
  status: DataNavStatus,
  isEn: boolean,
): string {
  const count = Math.max(0, status.dataCount ?? 0);
  const pulse = Boolean(status.dataLivePulse);
  const state = isEn
    ? [
        ...(count > 0 ? [`${count} ${count === 1 ? "table" : "tables"}`] : []),
        ...(pulse ? ["updated"] : []),
      ].join(" · ")
    : [
        ...(count > 0 ? [`${count} 张表`] : []),
        ...(pulse ? ["刚有写入"] : []),
      ].join(" · ");

  return isEn
    ? state
      ? `Data & Memory · ${state} (Shared DB · Long-tail memory · Dream log)`
      : "Data & Memory (Shared DB · Long-tail memory · Dream log)"
    : state
      ? `数据与记忆 · ${state}（共享库 · 长尾记忆 · 做梦日志）`
      : "数据与记忆（共享库 · 长尾记忆 · 做梦日志）";
}

export interface FriendsNavStatus {
  friendsCount?: number;
  friendsOnlineCount?: number;
  friendsPendingCount?: number;
  friendsUnreadCount?: number;
  friendsHasAttention?: boolean;
}

/**
 * Actionable numeric badge count for the standalone Friends & Groups hub:
 * unread social chat messages + pending incoming friend/knock requests.
 */
export function getFriendsNavBadgeCount(
  status: Pick<FriendsNavStatus, "friendsPendingCount" | "friendsUnreadCount">,
): number {
  return Math.max(0, status.friendsUnreadCount ?? 0) + Math.max(0, status.friendsPendingCount ?? 0);
}

/**
 * Determines whether the Friends & Groups NavRail icon should show a fallback dot
 * when numeric badge count is zero (e.g. a group error/needs-reply with 0 unread).
 */
export function shouldShowFriendsNavDot(
  status: Pick<FriendsNavStatus, "friendsPendingCount" | "friendsUnreadCount" | "friendsHasAttention" | "friendsOnlineCount">,
): boolean {
  if (getFriendsNavBadgeCount(status) > 0) return true;
  return Boolean(status.friendsHasAttention);
}

export function buildWorkspaceNavTitle(
  inboxPendingCount: number,
  isEn: boolean,
): string {
  return isEn
    ? inboxPendingCount > 0
      ? `Workspace · ${inboxPendingCount} pending`
      : "Workspace · Topics & Projects"
    : inboxPendingCount > 0
      ? `工作台 · ${inboxPendingCount} 项待处理`
      : "工作台 · 话题与项目";
}

export function buildFriendsNavTitle(
  status: FriendsNavStatus,
  isEn: boolean,
): string {
  const friendsCount = status.friendsCount ?? 0;
  const friendsOnlineCount = status.friendsOnlineCount ?? 0;
  const friendsPendingCount = status.friendsPendingCount ?? 0;
  const friendsUnreadCount = status.friendsUnreadCount ?? 0;

  const parts: string[] = [];
  if (friendsUnreadCount > 0) {
    parts.push(isEn ? `${friendsUnreadCount} unread` : `${friendsUnreadCount} 条未读`);
  }
  if (friendsPendingCount > 0) {
    parts.push(
      isEn
        ? `${friendsPendingCount} pending request${friendsPendingCount > 1 ? "s" : ""}`
        : `${friendsPendingCount} 条待同意申请`,
    );
  }
  if (parts.length > 0) {
    return `${isEn ? "Friends & Groups" : "好友与群聊"} · ${parts.join(" · ")}`;
  }

  return isEn
    ? friendsOnlineCount > 0
      ? `Friends & Groups · ${friendsOnlineCount}/${friendsCount} online`
      : friendsCount > 0
        ? `Friends & Groups · ${friendsCount}`
        : "Friends & Groups · Social Plaza"
    : friendsOnlineCount > 0
      ? `好友与群聊 · ${friendsOnlineCount}/${friendsCount} 在线`
      : friendsCount > 0
        ? `好友与群聊 · ${friendsCount}`
        : "好友与群聊 · 社交广场";
}

export interface SchedulesNavStatus {
  schedulesCount?: number;
  schedulesRunning?: boolean;
  schedulesErrorCount?: number;
}

export function shouldShowSchedulesErrorDot(
  status: Pick<SchedulesNavStatus, "schedulesRunning" | "schedulesErrorCount">,
): boolean {
  return !status.schedulesRunning && (status.schedulesErrorCount ?? 0) > 0;
}

export function buildSchedulesNavTitle(
  status: SchedulesNavStatus,
  isEn: boolean,
): string {
  const count = status.schedulesCount ?? 0;
  const running = Boolean(status.schedulesRunning);
  const errorCount = status.schedulesErrorCount ?? 0;

  return isEn
    ? running
      ? errorCount > 0
        ? `Schedules · ${count || 1} running · ${errorCount} error${errorCount > 1 ? "s" : ""}`
        : `Schedules · ${count || 1} running`
      : errorCount > 0
        ? `Schedules · ${errorCount} error${errorCount > 1 ? "s" : ""}`
        : count > 0
          ? `Schedules · ${count}`
          : "Schedules"
    : running
      ? errorCount > 0
        ? `定时任务 · ${count || 1} 运行中 · ${errorCount} 项异常`
        : `定时任务 · ${count || 1} 运行中`
      : errorCount > 0
        ? `定时任务 · ${errorCount} 项异常`
        : count > 0
          ? `定时任务 · ${count}`
          : "定时任务（自动唤醒话题与执行记录）";
}
