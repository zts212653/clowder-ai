import { ArrowUp, Cat, Delete, Heart, Plus, Smile, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  getCachedStickers,
  hasLoadedStickers,
  stickersApi,
  subscribeStickers,
  type LocalSticker,
} from "../lib/api";
import {
  CAT_EMOTE_BY_CODE,
  ICED_COFFEE_EMOTE_ID,
  SYSTEM_EMOJIS,
  getVisibleCatEmotes,
  loadRecentEmotes,
  recordRecentEmote,
} from "../lib/catEmotes";
import {
  isIcedAmericanoUnlocked,
  subscribeIcedAmericanoUnlocked,
} from "../lib/icedAmericanoEasterEgg";
import { useI18n } from "../lib/i18n";
import { toast } from "../lib/toast";
import { RelayImage } from "./RelayImage";
import "./EmojiStickerPicker.css";

export type EmojiPickerTab = "cat" | "emoji" | "sticker";

export interface EmojiStickerPickerProps {
  variant: "desktop" | "mobile";
  open: boolean;
  disableStickers?: boolean;
  anchorRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onInsertToken: (token: string) => void;
  onBackspace?: () => void;
  onSendSticker: (sticker: LocalSticker) => Promise<void>;
}

export function useLocalStickers(enabled = true) {
  const [stickers, setStickers] = useState<LocalSticker[]>(() => getCachedStickers());
  const [loading, setLoading] = useState(() => enabled && !hasLoadedStickers());

  useEffect(() => {
    const unsub = subscribeStickers(setStickers);
    if (enabled) {
      if (!hasLoadedStickers()) setLoading(true);
      void stickersApi
        .listStickers()
        .then((next) => setStickers(next))
        .catch(() => {
          // keep cached list on transient failure
        })
        .finally(() => setLoading(false));
    }
    return unsub;
  }, [enabled]);

  return { stickers, loading };
}

function EmoteRecentSection({
  recent,
  onInsert,
  onHover,
}: {
  recent: readonly string[];
  onInsert: (token: string) => void;
  onHover: (label: string) => void;
}) {
  const { L, isEn } = useI18n();
  return (
    <div className="ep-section">
      <div className="ep-sec-head">
        <span>{L("最近使用", "Recently used")}</span>
      </div>
      <div className="ep-recent-row">
        {recent.map((tok) => {
          const cat = CAT_EMOTE_BY_CODE.get(tok);
          if (cat) {
            const label = isEn ? cat.nameEn : cat.name;
            return (
              <button
                key={tok}
                type="button"
                className="ep-recent-btn"
                title={cat.code}
                aria-label={label}
                onMouseEnter={() => onHover(`${cat.code} · ${label}`)}
                onMouseLeave={() => onHover("")}
                onClick={() => onInsert(cat.code)}
              >
                <img src={cat.url} alt={cat.code} decoding="async" />
              </button>
            );
          }
          return (
            <button
              key={tok}
              type="button"
              className="ep-recent-btn is-emoji"
              aria-label={tok}
              onClick={() => onInsert(tok)}
            >
              {tok}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function StickerFavoritesTab({
  stickers,
  loading,
  manageMode,
  sendingId,
  uploading,
  onToggleManage,
  onPickUpload,
  onHover,
  onSend,
  onPin,
  onDelete,
}: {
  stickers: readonly LocalSticker[];
  loading: boolean;
  manageMode: boolean;
  sendingId: string | null;
  uploading: boolean;
  onToggleManage: () => void;
  onPickUpload: () => void;
  onHover: (label: string) => void;
  onSend: (st: LocalSticker) => void;
  onPin: (e: React.MouseEvent, st: LocalSticker) => void;
  onDelete: (e: React.MouseEvent, st: LocalSticker) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ep-section ep-sticker-section">
      <div className="ep-sec-head">
        <span>{L(`本机收藏（${stickers.length}）`, `Saved Stickers (${stickers.length})`)}</span>
        {stickers.length > 0 && (
          <button type="button" className="ep-manage-btn" onClick={onToggleManage}>
            {manageMode ? L("完成", "Done") : L("整理", "Manage")}
          </button>
        )}
      </div>

      {loading && stickers.length === 0 ? (
        <div className="ep-empty">{L("加载中…", "Loading…")}</div>
      ) : stickers.length === 0 ? (
        <div className="ep-empty">
          <div className="ep-empty-title">{L("还没有收藏的表情包", "No favorite stickers yet")}</div>
          <div className="ep-empty-desc">
            {L(
              "导入本地图片或动图，或在聊天里直接收藏别人的表情",
              "Import local images/GIFs or save stickers straight from chat",
            )}
          </div>
          <button type="button" className="ep-empty-cta" disabled={uploading} onClick={onPickUpload}>
            <Plus size={14} />
            <span>{uploading ? L("添加中…", "Adding…") : L("添加本地表情", "Add sticker")}</span>
          </button>
        </div>
      ) : (
        <div className={`ep-sticker-grid${manageMode ? " is-managing" : ""}`}>
          <button
            type="button"
            className="ep-sticker-add"
            disabled={uploading}
            title={L("导入本地 PNG / JPG / GIF / WebP（≤5 MB）", "Import PNG / JPG / GIF / WebP (≤5 MB)")}
            onClick={onPickUpload}
          >
            <Plus size={18} />
            <span>{uploading ? L("添加中", "Adding") : L("添加", "Add")}</span>
          </button>
          {stickers.map((st, idx) => (
            <div
              key={st.id}
              className={`ep-sticker-tile${sendingId === st.id ? " is-sending" : ""}`}
              role="button"
              tabIndex={0}
              title={L(`点击发送「${st.name}」`, `Send “${st.name}”`)}
              aria-label={L(`发送表情 ${st.name}`, `Send sticker ${st.name}`)}
              onMouseEnter={() => onHover(st.name)}
              onMouseLeave={() => onHover("")}
              onClick={() => {
                if (!manageMode) onSend(st);
              }}
              onKeyDown={(e) => {
                if (!manageMode && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  onSend(st);
                }
              }}
            >
              <RelayImage src={st.url} alt={st.name} className="ep-sticker-img" loading="lazy" />
              <div className="ep-sticker-acts">
                {idx > 0 && (
                  <button
                    type="button"
                    className="ep-st-act"
                    title={L("移到最前", "Pin to front")}
                    aria-label={L("移到最前", "Pin to front")}
                    onClick={(e) => onPin(e, st)}
                  >
                    <ArrowUp size={11} />
                  </button>
                )}
                <button
                  type="button"
                  className="ep-st-act is-del"
                  title={L("移出收藏", "Remove")}
                  aria-label={L("移出收藏", "Remove")}
                  onClick={(e) => onDelete(e, st)}
                >
                  <X size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmojiPickerFooter({
  variant,
  tab,
  disableStickers,
  hoverLabel,
  onChangeTab,
  onBackspace,
}: {
  variant: "desktop" | "mobile";
  tab: EmojiPickerTab;
  disableStickers: boolean;
  hoverLabel: string;
  onChangeTab: (next: EmojiPickerTab) => void;
  onBackspace?: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ep-foot">
      <div className="ep-tabs" role="tablist" aria-label={L("表情分类", "Emote categories")}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "cat"}
          className={`ep-tab${tab === "cat" ? " is-active" : ""}`}
          onClick={() => onChangeTab("cat")}
        >
          <Cat size={14} />
          <span>{L("小猫", "Cats")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "emoji"}
          className={`ep-tab${tab === "emoji" ? " is-active" : ""}`}
          onClick={() => onChangeTab("emoji")}
        >
          <Smile size={14} />
          <span>Emoji</span>
        </button>
        {!disableStickers && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sticker"}
            className={`ep-tab${tab === "sticker" ? " is-active" : ""}`}
            onClick={() => onChangeTab("sticker")}
          >
            <Heart
              size={13.5}
              className={tab === "sticker" ? "ep-heart-active" : undefined}
              fill={tab === "sticker" ? "currentColor" : "none"}
            />
            <span>{L("收藏", "Saved")}</span>
          </button>
        )}
      </div>
      {variant === "desktop" ? (
        hoverLabel ? <span className="ep-hover-label">{hoverLabel}</span> : null
      ) : onBackspace ? (
        <button
          type="button"
          className="ep-backspace-btn"
          title={L("删除", "Backspace")}
          aria-label={L("删除", "Backspace")}
          onClick={onBackspace}
        >
          <Delete size={16} />
        </button>
      ) : null}
    </div>
  );
}

const UNLOCKED_ICED_COFFEE_SET: ReadonlySet<string> = new Set([ICED_COFFEE_EMOTE_ID]);

function EmotesGridTab({
  kind,
  recent,
  onInsert,
  onHover,
}: {
  kind: "cat" | "emoji";
  recent: readonly string[];
  onInsert: (token: string) => void;
  onHover: (label: string) => void;
}) {
  const { L, isEn } = useI18n();
  const icedUnlocked = useSyncExternalStore(
    subscribeIcedAmericanoUnlocked,
    isIcedAmericanoUnlocked,
    () => false,
  );
  const visibleCatEmotes = useMemo(
    () => getVisibleCatEmotes(icedUnlocked ? UNLOCKED_ICED_COFFEE_SET : undefined),
    [icedUnlocked],
  );
  return (
    <>
      <EmoteRecentSection recent={recent} onInsert={onInsert} onHover={onHover} />
      {kind === "cat" ? (
        <div className="ep-section">
          <div className="ep-sec-head">
            <span>{L("猫咖小猫", "Clowder Cats")}</span>
            <span>{visibleCatEmotes.length}</span>
          </div>
          <div className="ep-cat-grid">
            {visibleCatEmotes.map((em) => {
              const label = isEn ? em.nameEn : em.name;
              return (
                <button
                  key={em.id}
                  type="button"
                  className="ep-cat-cell"
                  title={em.code}
                  aria-label={label}
                  onMouseEnter={() => onHover(`${em.code} · ${label}`)}
                  onMouseLeave={() => onHover("")}
                  onClick={() => onInsert(em.code)}
                >
                  <img src={em.url} alt={em.code} decoding="async" />
                  <span className="ep-cat-name">{label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="ep-section">
          <div className="ep-sec-head">
            <span>{L("系统 Emoji", "System Emoji")}</span>
          </div>
          <div className="ep-emoji-grid">
            {SYSTEM_EMOJIS.map((e) => (
              <button key={e} type="button" className="ep-emoji-btn" aria-label={e} onClick={() => onInsert(e)}>
                {e}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function EmojiStickerPicker({
  variant,
  open,
  disableStickers = false,
  anchorRef,
  onClose,
  onInsertToken,
  onBackspace,
  onSendSticker,
}: EmojiStickerPickerProps) {
  const { L } = useI18n();
  const [tab, setTab] = useState<EmojiPickerTab>("cat");
  const [recent, setRecent] = useState<string[]>(() => loadRecentEmotes());
  const [manageMode, setManageMode] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [hoverLabel, setHoverLabel] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const effectiveTab: EmojiPickerTab = disableStickers && tab === "sticker" ? "cat" : tab;
  const { stickers, loading: stickersLoading } = useLocalStickers(open && effectiveTab === "sticker");

  useEffect(() => {
    if (!open) {
      setManageMode(false);
      setHoverLabel("");
    }
  }, [open]);

  useEffect(() => {
    if (!open || variant !== "desktop") return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, variant, anchorRef, onClose]);

  const handleInsert = useCallback(
    (token: string) => {
      setRecent(recordRecentEmote(token));
      onInsertToken(token);
    },
    [onInsertToken],
  );

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length === 0 || uploading) return;
    setUploading(true);
    let added = 0;
    let dup = 0;
    try {
      for (const file of files) {
        try {
          const res = await stickersApi.uploadSticker(file);
          if (res.duplicate) dup += 1;
          else added += 1;
        } catch (err) {
          toast.error(err instanceof Error ? err.message : L("添加表情失败", "Failed to add sticker"));
        }
      }
      if (added > 0) {
        toast.success(
          added === 1
            ? L("已添加到收藏表情", "Added to favorite stickers")
            : L(`已添加 ${added} 个收藏表情`, `Added ${added} favorite stickers`),
        );
      } else if (dup > 0) {
        toast.info(L("该表情已经在收藏里了", "Already in your favorites"));
      }
    } finally {
      setUploading(false);
    }
  };

  const handleClickSticker = async (st: LocalSticker) => {
    if (sendingId) return;
    setSendingId(st.id);
    try {
      await onSendSticker(st);
      if (variant === "desktop") onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : L("发送表情失败", "Failed to send sticker"));
    } finally {
      setSendingId(null);
    }
  };

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      className={variant === "desktop" ? "ep-popover" : "ep-mobile-tray"}
      role="dialog"
      aria-label={L("表情与收藏", "Emotes & Stickers")}
    >
      <div className="ep-body">
        {effectiveTab === "sticker" ? (
          <StickerFavoritesTab
            stickers={stickers}
            loading={stickersLoading}
            manageMode={manageMode}
            sendingId={sendingId}
            uploading={uploading}
            onToggleManage={() => setManageMode((v) => !v)}
            onPickUpload={() => fileInputRef.current?.click()}
            onHover={setHoverLabel}
            onSend={(st) => void handleClickSticker(st)}
            onPin={(e, st) => {
              e.stopPropagation();
              void stickersApi.pinSticker(st.id).catch((err) =>
                toast.error(err instanceof Error ? err.message : L("置顶失败", "Failed to pin")),
              );
            }}
            onDelete={(e, st) => {
              e.stopPropagation();
              void stickersApi
                .deleteSticker(st.id)
                .then(() => toast.info(L("已移出收藏", "Removed from favorites")))
                .catch((err) =>
                  toast.error(err instanceof Error ? err.message : L("删除失败", "Failed to delete")),
                );
            }}
          />
        ) : (
          <EmotesGridTab kind={effectiveTab} recent={recent} onInsert={handleInsert} onHover={setHoverLabel} />
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => void handleUploadChange(e)}
      />

      <EmojiPickerFooter
        variant={variant}
        tab={effectiveTab}
        disableStickers={disableStickers}
        hoverLabel={hoverLabel}
        onChangeTab={setTab}
        onBackspace={onBackspace}
      />
    </div>
  );
}
