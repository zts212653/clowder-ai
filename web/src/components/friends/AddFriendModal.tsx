import { Check, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api, type FriendsSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { detectFriendInput } from "./friendsUtils";

export interface AddFriendModalProps {
  publicRelayDisabled?: boolean;
  onClose: () => void;
  onCompleted: (deviceId: string | null, snapshot: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function InputDetectHint({ detected }: { detected: ReturnType<typeof detectFriendInput> }) {
  const { L } = useI18n();
  const isRecognized = detected.kind === "id" || detected.kind === "card";
  return (
    <div className={`friends-add-detect${isRecognized ? " is-ok" : ""}`}>
      {detected.kind === "id" && (
        <>
          <Check size={12} strokeWidth={2.2} />
          <span>
            {L(
              `已识别猫咖号：${detected.normalized}`,
              `Detected Friend ID: ${detected.normalized}`,
            )}
          </span>
        </>
      )}
      {detected.kind === "card" && (
        <>
          <Check size={12} strokeWidth={2.2} />
          <span>{L("已识别永久离线名片码", "Detected permanent offline card")}</span>
        </>
      )}
      {!isRecognized && (
        <span>
          {L(
            "支持永久猫咖号（XXXX-XXXX-XXXX-XXXX）、离线名片码及整段聊天消息自动提取",
            "Supports permanent Friend IDs (XXXX-XXXX-XXXX-XXXX), offline cards, or pasted messages",
          )}
        </span>
      )}
    </div>
  );
}

export function AddFriendModal({
  publicRelayDisabled,
  onClose,
  onCompleted,
  onFlashNotice,
}: AddFriendModalProps) {
  const { L } = useI18n();
  const [addCode, setAddCode] = useState("");
  const [addNote, setAddNote] = useState("");
  const [addAlias, setAddAlias] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const detectedInput = useMemo(() => detectFriendInput(addCode), [addCode]);

  const handleConfirmAdd = useCallback(async () => {
    const code = addCode.trim();
    if (!code) {
      onFlashNotice(L("请先输入好友猫咖号或名片码", "Enter a Friend ID or card first"), true);
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.addFriend(code, addAlias.trim(), addNote.trim());
      const viaLabel = res.via === "lan" ? L("内网直连", "LAN direct") : L("腾讯云中继", "Blind relay");
      if (res.status === "accepted" && res.friend) {
        onFlashNotice(
          L(
            `已添加好友「${res.friend.name}」（${viaLabel}）`,
            `Added ${res.friend.name} via ${viaLabel}`,
          ),
        );
        onCompleted(res.friend.deviceId, res.snapshot);
      } else if (res.status === "queued") {
        const queuedText =
          res.request?.delivery === "mailbox"
            ? L(
                "对方当前离线，已加密放入推送队列，上线后自动送达",
                "Peer is offline — encrypted request queued on relay and will be delivered when online",
              )
            : L(
                "对方当前离线，已放入本机队列，上线后自动发送",
                "Peer is offline — queued locally and will be sent automatically when online",
              );
        onFlashNotice(queuedText);
        onCompleted(null, res.snapshot);
      } else {
        const peerName = res.request?.name || L("对方", "peer");
        onFlashNotice(
          L(
            `已向「${peerName}」发送好友申请，等待对方同意`,
            `Friend request sent to ${peerName} — waiting for approval`,
          ),
        );
        onCompleted(null, res.snapshot);
      }
    } catch (err) {
      onFlashNotice(
        err instanceof Error ? err.message : L("发送好友申请失败", "Failed to send friend request"),
        true,
      );
    } finally {
      setSubmitting(false);
    }
  }, [addCode, addAlias, addNote, onCompleted, onFlashNotice, L]);

  return (
    <div className="friends-modal-scrim" onClick={onClose}>
      <div className="friends-modal" onClick={(e) => e.stopPropagation()}>
        <div className="friends-modal-head">
          <h3 className="friends-modal-title">{L("添加猫猫好友", "Add Cat Friend")}</h3>
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={onClose}
            aria-label={L("关闭", "Close")}
          >
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div className="friends-modal-body">
          <p className="friends-modal-desc">
            {publicRelayDisabled
              ? L(
                  "当前环境仅启用内网直连，请粘贴朋友的离线名片码（clowder-card://…）发送局域网好友申请。",
                  "LAN-only mode is active. Paste your friend's offline card (clowder-card://…) to send a LAN friend request.",
                )
              : L(
                  "输入对方的永久猫咖号，或粘贴整段名片消息发送好友申请，对方同意后即可互加成功。",
                  "Enter a permanent Friend ID or paste a card message to send an E2EE friend request.",
                )}
          </p>
          <div className="friends-add-code-card">
            <textarea
              className={`friends-add-input${detectedInput.kind === "id" ? " is-short" : ""}`}
              rows={detectedInput.kind === "card" ? 3 : 2}
              value={addCode}
              onChange={(e) => setAddCode(e.target.value)}
              placeholder={L(
                "8F3A-C91D-2B04-7E11，或粘贴整段名片消息",
                "8F3A-C91D-2B04-7E11 or paste card message",
              )}
              spellCheck={false}
            />
            <InputDetectHint detected={detectedInput} />
          </div>
          <input
            className="friends-alias-input"
            value={addNote}
            onChange={(e) => setAddNote(e.target.value)}
            placeholder={L("验证备注（选填，例如：我是小明）", "Verification note (optional)")}
          />
          <input
            className="friends-alias-input"
            value={addAlias}
            onChange={(e) => setAddAlias(e.target.value)}
            placeholder={L("好友备注名（选填，同意后生效）", "Optional alias")}
          />
          <div className="friends-modal-foot">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={submitting || !addCode.trim()}
              onClick={() => void handleConfirmAdd()}
            >
              <span>{submitting ? L("发送中…", "Sending…") : L("发送好友申请", "Send Request")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
