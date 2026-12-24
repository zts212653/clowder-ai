import "./WorkSharePopover.css";
import { Check, Send, Users } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { worksApi } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { toast } from "../../lib/toast";
import {
  buildWorkShareTargets,
  filterWorkShareTargets,
  type WorkShareContextProps,
  type WorkShareTarget,
} from "../../lib/workShare";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { WorkingIndicator } from "../../ui/WorkingIndicator";

export type { WorkShareContextProps };

interface WorkSharePopoverProps extends WorkShareContextProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  workId: string;
  workTitle: string;
  version: number;
  onClose: () => void;
}

function formatTargetSubLabel(target: WorkShareTarget, L: (zh: string, en: string) => string): string {
  if (target.kind === "group") {
    return L(`${target.subtitle} 人`, `${target.subtitle} members`);
  }
  switch (target.subtitle) {
    case "lan":
      return L("内网直连", "LAN");
    case "relay":
      return L("在线", "Online");
    case "offline_queued":
      return L("离线可收", "Offline ok");
    default:
      return L("离线", "Offline");
  }
}

function WorkShareTargetRow({
  target,
  selected,
  disabled,
  onSelect,
}: {
  target: WorkShareTarget;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const { L } = useI18n();
  const sub = formatTargetSubLabel(target, L);
  return (
    <button
      type="button"
      className={`work-share-pop-row${selected ? " is-selected" : ""}`}
      disabled={disabled}
      onClick={onSelect}
    >
      {target.kind === "friend" ? (
        <HumanAvatar name={target.name} avatar={target.avatar} seed={target.seed} size={22} />
      ) : (
        <span className="work-share-pop-group-ico" aria-hidden="true">
          <Users size={12.5} />
        </span>
      )}
      <span className="work-share-pop-name">{target.name}</span>
      <span className="work-share-pop-sub">
        <span className={`work-share-pop-dot${target.online ? " is-online" : ""}`} />
        <span>{sub}</span>
        {selected && <Check size={12.5} style={{ color: "var(--blue)" }} />}
      </span>
    </button>
  );
}

function WorkShareTargetList({
  totalCount,
  filteredFriends,
  filteredGroups,
  selectedKey,
  onSelect,
}: {
  totalCount: number;
  filteredFriends: WorkShareTarget[];
  filteredGroups: WorkShareTarget[];
  selectedKey: string | null;
  onSelect: (t: WorkShareTarget) => void;
}) {
  const { L } = useI18n();
  if (totalCount === 0) {
    return (
      <div className="work-share-pop-empty">
        {L(
          "还没有猫咖好友或群聊，请先在左侧「好友」页添加好友。",
          "No friends or cat groups yet. Add a friend from the Friends view first.",
        )}
      </div>
    );
  }
  if (filteredFriends.length === 0 && filteredGroups.length === 0) {
    return (
      <div className="work-share-pop-empty">
        {L("没有匹配的好友或群聊", "No matching friends or groups")}
      </div>
    );
  }
  return (
    <div className="work-share-pop-list">
      {filteredFriends.length > 0 && (
        <>
          <div className="work-share-pop-sec">{L("好友", "Friends")}</div>
          {filteredFriends.map((t) => (
            <WorkShareTargetRow
              key={t.key}
              target={t}
              selected={selectedKey === t.key}
              disabled={!t.online && !t.offlineTolerant}
              onSelect={() => onSelect(t)}
            />
          ))}
        </>
      )}
      {filteredGroups.length > 0 && (
        <>
          <div className="work-share-pop-sec">{L("猫猫群", "Cat groups")}</div>
          {filteredGroups.map((t) => (
            <WorkShareTargetRow
              key={t.key}
              target={t}
              selected={selectedKey === t.key}
              disabled={false}
              onSelect={() => onSelect(t)}
            />
          ))}
        </>
      )}
    </div>
  );
}

function WorkShareNoteFooter({
  targetName,
  note,
  sending,
  error,
  inputRef,
  onNoteChange,
  onSend,
}: {
  targetName: string;
  note: string;
  sending: boolean;
  error: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onNoteChange: (next: string) => void;
  onSend: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="work-share-pop-foot">
      <div className="work-share-pop-note-row">
        <input
          ref={inputRef}
          type="text"
          className="work-share-pop-input"
          value={note}
          disabled={sending}
          placeholder={L(`发给 ${targetName}，可选加一句附言…`, `Optional note to ${targetName}…`)}
          aria-label={L("附言（可选）", "Optional note")}
          onChange={(e) => onNoteChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onSend();
            }
          }}
        />
        <button
          type="button"
          className="work-share-pop-send"
          disabled={sending}
          onClick={onSend}
        >
          {sending ? <WorkingIndicator tone="inherit" size={12} /> : <Send size={12.5} />}
          <span>{sending ? L("发送中", "Sending") : L("发送", "Send")}</span>
        </button>
      </div>
      {error && (
        <div className="work-share-pop-err" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function useSharePopoverShell(
  open: boolean,
  anchorEl: HTMLElement | null,
  popRef: RefObject<HTMLDivElement | null>,
  repositionKey: string,
  onClose: () => void,
) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorEl) {
      setPos(null);
      return;
    }
    const update = () => {
      const rect = anchorEl.getBoundingClientRect();
      const popW = 304;
      const popH = popRef.current?.offsetHeight || 280;
      const left = Math.max(8, Math.min(window.innerWidth - popW - 8, rect.right - popW));
      const spaceBelow = window.innerHeight - rect.bottom - 10;
      const top =
        spaceBelow >= Math.min(popH, 220)
          ? Math.min(window.innerHeight - Math.min(popH, 260) - 8, rect.bottom + 6)
          : Math.max(8, rect.top - popH - 6);
      setPos({ top, left });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, anchorEl, popRef, repositionKey]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (anchorEl?.contains(target) || popRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, anchorEl, popRef, onClose]);

  return pos;
}

export function WorkSharePopover({
  open,
  anchorEl,
  workId,
  workTitle,
  version,
  friends = [],
  catGroups = [],
  myDeviceId = "",
  catGroupsHubAvailable = true,
  onJumpToTopic,
  onClose,
}: WorkSharePopoverProps) {
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<WorkShareTarget | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const grouped = useMemo(
    () => buildWorkShareTargets(friends, catGroups, myDeviceId, catGroupsHubAvailable),
    [friends, catGroups, myDeviceId, catGroupsHubAvailable],
  );
  const totalCount = grouped.friends.length + grouped.groups.length;
  const filteredFriends = useMemo(() => filterWorkShareTargets(grouped.friends, query), [grouped.friends, query]);
  const filteredGroups = useMemo(() => filterWorkShareTargets(grouped.groups, query), [grouped.groups, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(null);
    setNote("");
    setError("");
    setSending(false);
  }, [open, workId, version]);

  useEffect(() => {
    if (selected) window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [selected]);

  const pos = useSharePopoverShell(open, anchorEl, popRef, `${selected?.key ?? ""}:${query}`, onClose);

  const handleSend = async () => {
    if (!selected || sending) return;
    setSending(true);
    setError("");
    try {
      const res = await worksApi.shareWork(workId, {
        targetKind: selected.kind,
        targetId: selected.id,
        version,
        text: note.trim() || undefined,
        directHuman: true,
      });
      if (res.offline) {
        setError(res.error || L("对方当前离线，未送达", "Friend is offline"));
        setSending(false);
        return;
      }
      onClose();
      const targetTopicId = res.topicId;
      toast.success(
        L(
          `已将「${workTitle}」发给 ${res.targetName || selected.name}`,
          `Shared “${workTitle}” to ${res.targetName || selected.name}`,
        ),
        {
          durationMs: 4500,
          action:
            targetTopicId && onJumpToTopic
              ? { label: L("查看", "View"), onClick: () => onJumpToTopic(targetTopicId) }
              : undefined,
        },
      );
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : L("发送失败，请稍后重试", "Failed to share work"),
      );
      setSending(false);
    }
  };

  if (!open || !pos || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popRef}
      className="work-share-pop"
      role="dialog"
      aria-label={L(`分享作品「${workTitle}」`, `Share “${workTitle}”`)}
      style={{ top: pos.top, left: pos.left }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="work-share-pop-head">
        <span className="work-share-pop-title" title={workTitle}>
          {L("发给好友或群", "Share to friend or group")}
        </span>
        <span className="work-share-pop-ver">v{version}</span>
      </div>
      {totalCount > 5 && (
        <div className="work-share-pop-search">
          <SearchField
            variant="subtle"
            size="sm"
            value={query}
            onChange={setQuery}
            placeholder={L("搜索好友或群聊…", "Search friends or groups…")}
            ariaLabel={L("搜索好友或群聊", "Search friends or groups")}
          />
        </div>
      )}
      <WorkShareTargetList
        totalCount={totalCount}
        filteredFriends={filteredFriends}
        filteredGroups={filteredGroups}
        selectedKey={selected?.key ?? null}
        onSelect={(t) => {
          setSelected(t);
          setError("");
        }}
      />
      {selected && (
        <WorkShareNoteFooter
          targetName={selected.name}
          note={note}
          sending={sending}
          error={error}
          inputRef={inputRef}
          onNoteChange={setNote}
          onSend={() => void handleSend()}
        />
      )}
    </div>,
    document.body,
  );
}
