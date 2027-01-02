import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { CatGroupCat } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE } from "../../ui/AgentAvatar";
import { CatGrid, OwnerFace } from "../../ui/OwnerCats";

/** 最多八个位置：超过就露七个人，末尾放唯一一个 +N。 */
const MAX_SLOTS = 8;
const OPEN_MS = 120;
const SWITCH_MS = 30;
const CLOSE_MS = 180;

export interface TopbarPerson {
  deviceId: string;
  name: string;
  avatar?: string;
  /** 可 @ 的人才有；自己和 1 对 1 对话里的人没有。 */
  handle?: string;
  isMe: boolean;
  isOwner: boolean;
  online: boolean;
  cats: readonly CatGroupCat[];
}

/** 群聊顶栏的一排人。指到谁，下面浮出他和他的猫。 */
export function GroupTopbarPeople({
  people,
  isCatWorking,
  onMention,
  onOpenMembers,
}: {
  people: readonly TopbarPerson[];
  isCatWorking: (deviceId: string, cat: CatGroupCat) => boolean;
  onMention: (text: string) => void;
  onOpenMembers: () => void;
}) {
  const { L } = useI18n();
  const [cardId, setCardId] = useState("");
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const lastPointer = useRef("");
  const lastPoint = useRef({ x: 0, y: 0 });

  const shown = people.length > MAX_SLOTS ? people.slice(0, MAX_SLOTS - 1) : people;
  const cardIndex = shown.findIndex((p) => p.deviceId === cardId);
  const person = shown[cardIndex];

  const later = (run: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(run, ms);
  };
  const show = (id: string) => {
    window.clearTimeout(timer.current);
    setCardId(id);
    setOpen(true);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setOpen(false);
  };
  const mention = (text: string) => {
    hide();
    onMention(text);
  };

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.stopPropagation();
      const root = rootRef.current;
      if (root?.contains(document.activeElement)) root.querySelector<HTMLElement>(".grp-topbar-person.is-on")?.focus();
      hide();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    if (cardIndex < 0) {
      hide();
      return;
    }
    const root = rootRef.current;
    const card = cardRef.current;
    const anchor = root?.querySelector<HTMLElement>(".grp-topbar-person.is-on");
    if (!root || !card || !anchor) return;
    const bar = (root.closest(".chat-topbar") ?? root).getBoundingClientRect();
    // 按钮只有露出来的那一截，头像是靠右放的。
    const center = anchor.getBoundingClientRect().right - AVATAR_SIZE.control / 2;
    const left = Math.min(center - card.offsetWidth / 2, bar.right - 8 - card.offsetWidth);
    card.style.left = `${Math.max(left, bar.left + 8) - root.getBoundingClientRect().x}px`;
  }, [open, cardId, cardIndex, shown.length]);

  const ownerLine = person && (
    <>
      <OwnerFace name={person.name} avatar={person.avatar} online={person.online} />
      <span className="oc-owner-name">
        {person.name}
        {person.isMe ? L("（我）", " (You)") : ""}
      </span>
      {person.isOwner && <span className="oc-tag">{L("群主", "Owner")}</span>}
    </>
  );

  return (
    <div
      ref={rootRef}
      className="grp-topbar-stack"
      onPointerEnter={() => window.clearTimeout(timer.current)}
      onPointerLeave={(e) => e.pointerType !== "touch" && later(hide, CLOSE_MS)}
      onPointerMove={(e) => {
        lastPoint.current = { x: e.clientX, y: e.clientY };
      }}
      onBlur={(e) => {
        // WebKit 点按钮不给焦点，relatedTarget 是空的；点到外面由 pointerdown 收。
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) hide();
      }}
    >
      <span className="oc-heads">
        {shown.map((p, i) => {
          const working = p.cats.some((c) => isCatWorking(p.deviceId, c));
          const status = working ? L("猫在干活", "cat working") : p.online ? L("在线", "online") : L("离线", "offline");
          const isOn = open && p.deviceId === cardId;
          return (
            <button
              key={p.deviceId}
              type="button"
              className={`oc-head grp-topbar-person${isOn ? " is-on" : ""}${p.online ? "" : " is-offline"}${working ? " is-working" : ""}`}
              style={{ "--i": i } as CSSProperties}
              aria-haspopup="dialog"
              aria-expanded={isOn}
              aria-label={L(`${p.name}，${p.cats.length} 只猫，${status}`, `${p.name}, ${p.cats.length} cats, ${status}`)}
              onPointerDown={(e) => {
                lastPointer.current = e.pointerType;
              }}
              onPointerEnter={(e) => {
                if (e.pointerType !== "touch") later(() => show(p.deviceId), open ? SWITCH_MS : OPEN_MS);
              }}
              onPointerMove={(e) => {
                // 正往下走向卡片时，路过旁边的头像不换人；停下来才换。
                const dx = Math.abs(e.clientX - lastPoint.current.x);
                const dy = e.clientY - lastPoint.current.y;
                if (open && !isOn && e.pointerType !== "touch" && dy * 4 > dx) later(() => show(p.deviceId), OPEN_MS);
              }}
              onClick={(e) => {
                // 鼠标点头像直接 @ 这个人；触屏和键盘先打开卡片，再从里面选。
                const byKeyboard = e.detail === 0;
                if (!byKeyboard && lastPointer.current === "mouse" && p.handle) {
                  mention(`@${p.handle} `);
                  return;
                }
                show(p.deviceId);
                if (byKeyboard) requestAnimationFrame(() => cardRef.current?.querySelector("button")?.focus());
              }}
            >
              <span className="oc-face">
                <OwnerFace name={p.name} avatar={p.avatar} />
              </span>
            </button>
          );
        })}
      </span>
      {people.length > shown.length && (
        <button
          type="button"
          className="oc-more"
          onPointerEnter={() => later(hide, CLOSE_MS)}
          aria-label={L(`查看全部 ${people.length} 位群成员`, `View all ${people.length} members`)}
          onClick={onOpenMembers}
        >
          +{people.length - shown.length}
        </button>
      )}
      {person && (
        <div
          ref={cardRef}
          role="dialog"
          aria-label={L(`${person.name} 和他的猫`, `${person.name} and cats`)}
          className={`custom-pop grp-topbar-card${open ? " is-open" : ""}${person.online ? "" : " is-offline"}`}
          onPointerEnter={() => window.clearTimeout(timer.current)}
        >
          {person.handle ? (
            <button type="button" className="oc-cell oc-owner" onClick={() => mention(`@${person.handle} `)}>
              {ownerLine}
            </button>
          ) : (
            <span className="oc-cell oc-owner is-static">{ownerLine}</span>
          )}
          {person.cats.length > 0 && (
            <CatGrid
              owner={person.name}
              cats={person.cats}
              isWorking={(c) => isCatWorking(person.deviceId, c)}
              onMention={mention}
            />
          )}
        </div>
      )}
    </div>
  );
}
