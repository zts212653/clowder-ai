import { Ban, Check, Sparkles, X } from "lucide-react";
import type { FriendsSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";

export interface SocialKnocksPaneProps {
  plazaAvailable?: boolean;
  remoteMode?: boolean;
  snapshot: FriendsSnapshot | null;
  busyRequestId: string | null;
  onAcceptRequest: (deviceId: string) => void;
  onRejectRequest: (deviceId: string) => void;
  onBlockRequest?: (deviceId: string) => void;
  onCancelRequest?: (deviceId: string) => void;
}

export function SocialKnocksPane({
  plazaAvailable = true,
  remoteMode = false,
  snapshot,
  busyRequestId,
  onAcceptRequest,
  onRejectRequest,
  onBlockRequest,
  onCancelRequest,
}: SocialKnocksPaneProps) {
  const { L, resolvedLocale } = useI18n();
  const incoming = snapshot?.incomingRequests ?? [];
  const outgoing = snapshot?.outgoingRequests ?? [];

  return (
    <div className="social-col">
      <div className="social-page-head">
        <div>
          <div className="social-page-title-row">
            <h2 className="social-page-title">
              {plazaAvailable ? L("新的敲门", "New Knocks") : L("新的好友", "Friend Requests")}
            </h2>
            {incoming.length > 0 && (
              <span className="social-page-meta">
                {L(`${incoming.length} 条待处理`, `${incoming.length} pending`)}
              </span>
            )}
          </div>
          <p className="social-page-desc">
            {plazaAvailable
              ? L(
                  "来自广场敲门或猫咖号的好友申请，同意后即可建立端到端加密好友连接并开启 1 对 1 对话。",
                  "Requests from plaza knocks or Friend IDs. Accepting connects you for 1-on-1 E2EE chat.",
                )
              : L(
                  "来自猫咖号或局域网名片的好友请求，同意后即可建立端到端加密连接。",
                  "Requests from Friend IDs or LAN cards. Accepting establishes an E2EE link.",
                )}
          </p>
        </div>
      </div>

      {incoming.length === 0 && outgoing.length === 0 ? (
        <div className="social-empty-card">
          {plazaAvailable
            ? L("暂无新的敲门或好友申请", "No pending knocks or friend requests")
            : L("暂无待处理的好友申请", "No pending friend requests")}
        </div>
      ) : (
        <>
          {incoming.map((req) => {
            const busy = busyRequestId === req.deviceId;
            return (
              <article key={req.deviceId} className="social-card">
                <div className="social-card-head">
                  <div className="social-author-static">
                    <HumanAvatar name={req.name} avatar={req.avatar} size={30} fallbackInitial="?" />
                    <div className="social-author-meta">
                      <div className="social-author-name">{req.name}</div>
                      <div className="social-author-time">
                        {req.friendId || req.fingerprint}
                        {req.requestedAt ? ` · ${formatRelativeWorkTime(req.requestedAt, resolvedLocale)}` : ""}
                      </div>
                    </div>
                  </div>
                  <span className="social-tag is-blue">
                    <Sparkles size={11} strokeWidth={2} />
                    <span>
                      {req.source === "plaza"
                        ? req.sourceLabel && req.sourceLabel !== req.name
                          ? L(`来自广场 · ${req.sourceLabel}`, `Plaza · ${req.sourceLabel}`)
                          : L("来自广场", "From Plaza")
                        : plazaAvailable
                          ? L("敲门申请", "Knock")
                          : L("好友申请", "Request")}
                    </span>
                  </span>
                </div>

                {req.note ? (
                  <p className="social-knock-note">“{req.note}”</p>
                ) : (
                  <p className="social-card-muted">
                    {L("对方未附带敲门说明，申请与你互加好友。", "No intro message attached.")}
                  </p>
                )}

                <div className="social-card-foot">
                  <span className="social-author-time">
                    {req.cats.length > 0
                      ? L(`开放 ${req.cats.length} 只猫`, `${req.cats.length} exposed cats`)
                      : ""}
                  </span>
                  <div className="social-inline-acts">
                    {!remoteMode && onBlockRequest && (
                      <button
                        type="button"
                        className="btn ghost btn-sm"
                        disabled={busy}
                        title={L("拉黑该设备，后续不再收到对方敲门", "Block this device from knocking again")}
                        onClick={() => onBlockRequest(req.deviceId)}
                      >
                        <Ban size={12.5} strokeWidth={2} />
                        <span>{L("拉黑", "Block")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn ghost btn-sm"
                      disabled={busy}
                      onClick={() => onRejectRequest(req.deviceId)}
                    >
                      <X size={13} strokeWidth={2} />
                      <span>{L("暂不", "Decline")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn primary btn-sm"
                      disabled={busy}
                      onClick={() => onAcceptRequest(req.deviceId)}
                    >
                      <Check size={13} strokeWidth={2.2} />
                      <span>{L("同意", "Accept")}</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}

          {outgoing.length > 0 && (
            <>
              <div className="friends-sec-label">
                <span>{plazaAvailable ? L("我发出的敲门", "Sent Knocks") : L("我发出的申请", "Sent Requests")}</span>
                <span>{outgoing.length}</span>
              </div>
              {outgoing.map((req) => {
                const busy = busyRequestId === req.deviceId;
                const statusText =
                  req.delivery === "mailbox"
                    ? L("对方离线 · 上线后自动投递", "Offline · queued for delivery")
                    : req.delivery === "local"
                      ? L("等待对方上线后发送", "Queued locally")
                      : L("等待对方同意", "Waiting for approval");
                return (
                  <article key={req.deviceId} className="social-card">
                    <div className="social-card-head">
                      <div className="social-author-static">
                        <HumanAvatar
                          name={req.alias || req.name}
                          avatar={req.avatar}
                          size={28}
                          fallbackInitial="?"
                        />
                        <div className="social-author-meta">
                          <div className="social-author-name">{req.alias || req.name}</div>
                          <div className="social-author-time">{statusText}</div>
                        </div>
                      </div>
                      {remoteMode || !onCancelRequest ? (
                        <span className="friends-tag">{L("需本机撤回", "Cancel on desktop")}</span>
                      ) : (
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          disabled={busy}
                          onClick={() => onCancelRequest(req.deviceId)}
                        >
                          {L("撤回", "Cancel")}
                        </button>
                      )}
                    </div>
                    {req.note && <p className="social-card-body">“{req.note}”</p>}
                  </article>
                );
              })}
            </>
          )}
        </>
      )}
    </div>
  );
}
