import { Check, Sparkles, X } from "lucide-react";
import type { FriendsSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";

export interface SocialKnocksPaneProps {
  snapshot: FriendsSnapshot | null;
  busyRequestId: string | null;
  onAcceptRequest: (deviceId: string) => void;
  onRejectRequest: (deviceId: string) => void;
  onCancelRequest: (deviceId: string) => void;
}

export function SocialKnocksPane({
  snapshot,
  busyRequestId,
  onAcceptRequest,
  onRejectRequest,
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
            <h2 className="social-page-title">{L("新的敲门", "New Knocks")}</h2>
            {incoming.length > 0 && (
              <span className="social-page-meta">
                {L(`${incoming.length} 条待处理`, `${incoming.length} pending`)}
              </span>
            )}
          </div>
          <p className="social-page-desc">
            {L(
              "来自广场敲门或猫咖号的好友请求，同意后自动建立 E2EE 2 人猫群。",
              "Requests from plaza knocks or Friend IDs. Accepting starts an E2EE 2-person cat group.",
            )}
          </p>
        </div>
      </div>

      {incoming.length === 0 && outgoing.length === 0 ? (
        <div className="social-empty-card">
          {L("暂无新的敲门或好友申请", "No pending knocks or friend requests")}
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
                    <span>{L("敲门申请", "Knock")}</span>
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
                      <span>{L("同意并建 2 人猫群", "Accept & Open Chat")}</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}

          {outgoing.length > 0 && (
            <>
              <div className="friends-sec-label">
                <span>{L("我发出的敲门", "Sent Knocks")}</span>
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
                      <button
                        type="button"
                        className="btn ghost btn-sm"
                        disabled={busy}
                        onClick={() => onCancelRequest(req.deviceId)}
                      >
                        {L("撤回", "Cancel")}
                      </button>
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
