import { Check, Copy, PawPrint, Share2, X } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { FriendCard } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getBrandIconSrc, getThemeDarkSnapshot, subscribeThemeDark } from "../../lib/notifications";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { friendCatToAgent } from "./friendsUtils";

export interface FriendCardModalProps {
  card: FriendCard;
  onCopyText: (text: string, okText: string) => void;
  onClose: () => void;
}

interface CardDisplay {
  showingID: boolean;
  code: string;
  qrDataUrl: string;
  showCenterBadge: boolean;
  hasOfflineAlternative: boolean;
}

function FriendPassTicket({
  card,
  display,
  copied,
  brandIconSrc,
  onCopyCode,
}: {
  card: FriendCard;
  display: CardDisplay;
  copied: boolean;
  brandIconSrc: string;
  onCopyCode: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-pass-ticket">
      <div className="friends-pass-main">
        <span className="friends-pass-watermark" aria-hidden="true">
          <PawPrint size={38} strokeWidth={1.5} />
        </span>
        <div className="friends-pass-top">
          <span className="friends-pass-brand">
            <PawPrint size={12.5} strokeWidth={2.1} />
            <span>CLOWDER ID</span>
          </span>
          <span className={`friends-link-pill ${display.showingID ? "is-lan" : "is-offline"}`}>
            <span className="friends-link-pill-dot" />
            <span>
              {display.showingID
                ? card.lanAddrs.length > 0
                  ? L("内网 + 中继", "LAN + Relay")
                  : L("官方中继", "Blind Relay")
                : L("离线名片", "Offline Card")}
            </span>
          </span>
        </div>

        <button
          type="button"
          className="friends-pass-code-btn"
          title={L("点击复制猫咖号", "Click to copy Friend ID")}
          onClick={onCopyCode}
        >
          <div className={`friends-pass-code-text${display.showingID ? " is-friend-id" : " is-offline"}`}>
            {display.code}
          </div>
          <div className={`friends-pass-code-hint${copied ? " is-copied" : ""}`}>
            {copied ? (
              <>
                <Check size={12} strokeWidth={2.3} />
                <span>{L("已复制到剪贴板", "Copied to clipboard")}</span>
              </>
            ) : (
              <>
                <Copy size={12} strokeWidth={1.9} />
                <span>
                  {card.acceptRequests
                    ? L("永久有效 · 加好友需你同意", "Permanent · Approval required")
                    : L("永久有效 · 当前已暂停接收申请", "Permanent · Requests paused")}
                </span>
              </>
            )}
          </div>
        </button>

        <div className="friends-pass-bottom">
          <span className="friends-pass-host">
            <HumanAvatar
              name={card.displayName}
              avatar={card.avatar}
              size={22}
            />
            <span className="friends-pass-host-name">
              {card.displayName}
              {card.exposedCats.length > 0
                ? L(` · ${card.exposedCats.length} 只猫`, ` · ${card.exposedCats.length} cats`)
                : ""}
            </span>
            <span className="friends-cat-stack">
              {card.exposedCats.slice(0, 4).map((c) => (
                <span key={c.id || c.name} title={c.name}>
                  <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.compact} />
                </span>
              ))}
            </span>
          </span>
          <span className="friends-pass-e2ee">E2EE</span>
        </div>
      </div>

      {display.qrDataUrl && (
        <div className="friends-pass-stub">
          <div className="friends-pass-qr-box">
            <img
              src={display.qrDataUrl}
              alt={L("我的猫咖名片二维码", "My Clowder Friend ID QR code")}
              className="friends-pass-qr-img"
            />
            {display.showCenterBadge && (
              <span className="friends-pass-qr-center" aria-hidden="true">
                <img src={brandIconSrc} alt="" />
              </span>
            )}
          </div>
          <span className="friends-pass-qr-cap">{L("扫码加好友", "Scan to add")}</span>
        </div>
      )}
    </div>
  );
}

export function FriendCardModal({ card, onCopyText, onClose }: FriendCardModalProps) {
  const { L } = useI18n();
  const isDark = useSyncExternalStore(subscribeThemeDark, getThemeDarkSnapshot, () => false);
  const brandIconSrc = getBrandIconSrc("icon192", isDark);
  const [viewMode, setViewMode] = useState<"id" | "card">(card.mode === "id" ? "id" : "card");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const display = useMemo<CardDisplay>(() => {
    const canShowID = card.mode === "id" && Boolean(card.friendId);
    const showingID = canShowID && viewMode === "id";
    const code = showingID ? card.friendId : card.cardCode;
    const rawSvg = showingID ? card.qrSvg || "" : card.cardQrSvg || card.qrSvg || "";
    return {
      showingID,
      code,
      qrDataUrl: rawSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}` : "",
      showCenterBadge: showingID && Boolean(card.qrHasCenter),
      hasOfflineAlternative: canShowID && Boolean(card.cardCode),
    };
  }, [card, viewMode]);

  const handleCopyCode = () => {
    setCopied(true);
    onCopyText(
      display.code,
      display.showingID
        ? L("猫咖号已复制，发给朋友即可申请加你", "Friend ID copied")
        : L("永久离线名片码已复制", "Offline card code copied"),
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="friends-modal friends-modal-pass" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head friends-modal-head">
          <div className="friends-modal-title-wrap">
            <span className="friends-brand-emblem" aria-hidden="true">
              <img src={brandIconSrc} alt="" />
            </span>
            <h3 className="modal-title">{L("我的猫咖名片", "My Clowder Card")}</h3>
          </div>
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
          <FriendPassTicket
            card={card}
            display={display}
            copied={copied}
            brandIconSrc={brandIconSrc}
            onCopyCode={handleCopyCode}
          />
          <div className="friends-modal-foot friends-pass-foot">
            <div className="friends-pass-foot-left">
              {display.hasOfflineAlternative && (
                <button
                  type="button"
                  className="friends-pass-mode-link"
                  onClick={() => {
                    setCopied(false);
                    setViewMode((m) => (m === "id" ? "card" : "id"));
                  }}
                >
                  {display.showingID ? L("切离线名片码", "Offline card") : L("切猫咖号", "Friend ID")}
                </button>
              )}
            </div>
            <div className="friends-pass-foot-right">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const msg = display.showingID
                    ? L(
                        `来我的猫咖串门，在「好友 → 添加」输入我的猫咖号：${display.code}`,
                        `Add me on Clowder! Enter my Friend ID in Friends → Add: ${display.code}`,
                      )
                    : L(
                        `来我的猫咖串门，在「好友 → 添加」粘贴我的离线名片码：${display.code}`,
                        `Add me on Clowder! Paste my offline card in Friends → Add: ${display.code}`,
                      );
                  setCopied(true);
                  onCopyText(msg, L("已复制带招呼语的名片，直接发微信/飞书即可", "Greeting & ID copied"));
                }}
              >
                <Share2 size={12.5} strokeWidth={1.9} />
                <span>{L("带招呼语", "With Note")}</span>
              </button>
              <button type="button" className="btn primary btn-sm" onClick={handleCopyCode}>
                {copied ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.85} />}
                <span>
                  {copied
                    ? L("已复制", "Copied")
                    : display.showingID
                      ? L("复制猫咖号", "Copy ID")
                      : L("复制名片码", "Copy Card")}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
