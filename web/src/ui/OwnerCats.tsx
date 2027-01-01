import { ChevronDown, ChevronUp } from "lucide-react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { groupCatToAgent, type CatGroupCat } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { HumanAvatar } from "./HumanAvatar";
import { WorkingIndicator } from "./WorkingIndicator";
import { captureCatFold, playCatFold, type CatFoldSnapshot } from "./ownerCatsMotion";
import "./OwnerCats.css";

/** 一行最多四个位置：四只以内全露，再多就露三只加 +N。 */
const MAX_SLOTS = 4;

function CatHead({ cat }: { cat: CatGroupCat }) {
  return (
    <span className="oc-face" data-cat-head="">
      <AgentAvatar agent={groupCatToAgent(cat)} size={AVATAR_SIZE.control} shape="circle" showHarnessCorner={false} />
    </span>
  );
}

export function OnlineDot() {
  const { L } = useI18n();
  return <span className="oc-dot" role="img" aria-label={L("在线", "Online")} />;
}

export function OwnerFace({
  name,
  avatar,
  online,
  size = AVATAR_SIZE.control,
}: {
  name: string;
  avatar?: string;
  online?: boolean;
  size?: number;
}) {
  return (
    <HumanAvatar name={name} avatar={avatar} size={size} badge={online ? <OnlineDot /> : undefined} />
  );
}

/** 一家的猫，两列，头像加名字。不给 onMention 就只展示。 */
export function CatGrid({
  owner,
  cats,
  isWorking,
  onMention,
}: {
  owner?: string;
  cats: readonly CatGroupCat[];
  isWorking?: (cat: CatGroupCat) => boolean;
  onMention?: (text: string) => void;
}) {
  return (
    <div className={`oc-grid${cats.length === 1 ? " is-single" : ""}`}>
      {cats.map((cat) => {
        const key = cat.id || cat.name;
        const body = (
          <>
            <CatHead cat={cat} />
            <span className="oc-cell-name">{cat.name}</span>
            {isWorking?.(cat) && <WorkingIndicator size={11} />}
          </>
        );
        return onMention ? (
          <button key={key} type="button" className="oc-cell" onClick={() => onMention(`@${owner}/${cat.name} `)}>
            {body}
          </button>
        ) : (
          <span key={key} className="oc-cell is-static">
            {body}
          </span>
        );
      })}
    </div>
  );
}

/** 叠着的一串猫头。指到哪只，左侧就写哪只的名字。不给 onMention 就只能看。 */
function CatStack({
  owner,
  cats,
  onMention,
}: {
  owner?: string;
  cats: readonly CatGroupCat[];
  onMention?: (text: string) => void;
}) {
  const [active, setActive] = useState(-1);
  return (
    <>
      <span className="oc-names" aria-hidden="true">
        {cats.map((cat, i) => (
          <span key={cat.id || cat.name} className={i === active ? "is-on" : i < active ? "is-before" : undefined}>
            {cat.name}
          </span>
        ))}
      </span>
      <span className={`oc-heads${active >= 0 ? " is-live" : ""}`} onPointerLeave={() => setActive(-1)}>
        {cats.map((cat, i) => {
          const place = {
            className: `oc-head${i === active ? " is-on" : i < active ? " is-before" : ""}`,
            style: { "--i": i } as CSSProperties,
            onPointerEnter: (e: PointerEvent) => {
              if (e.pointerType !== "touch") setActive(i);
            },
          };
          return onMention ? (
            <button
              key={cat.id || cat.name}
              type="button"
              {...place}
              aria-label={`@${owner}/${cat.name}`}
              onFocus={() => setActive(i)}
              onBlur={(e) => {
                // 点完 @ 焦点会去输入框，指针还停在猫上时名字留着。
                if (!e.currentTarget.matches(":hover")) setActive(-1);
              }}
              onClick={() => onMention(`@${owner}/${cat.name} `)}
            >
              <CatHead cat={cat} />
            </button>
          ) : (
            <span key={cat.id || cat.name} role="img" aria-label={cat.name} {...place}>
              <CatHead cat={cat} />
            </span>
          );
        })}
      </span>
    </>
  );
}

const foldCats = (cats: readonly CatGroupCat[]) => (cats.length > MAX_SLOTS ? cats.slice(0, MAX_SLOTS - 1) : cats);

/** 只看不点的一串，用在整行可点的行里。 */
export function CatPeek({ cats }: { cats: readonly CatGroupCat[] }) {
  const shown = foldCats(cats);
  const rest = cats.slice(shown.length);
  if (cats.length === 0) return null;
  return (
    <span className="oc-tail">
      <CatStack cats={shown} />
      {rest.length > 0 && (
        <span className="oc-rest" title={rest.map((c) => c.name).join(" · ")}>
          +{rest.length}
        </span>
      )}
    </span>
  );
}

/** 展开 / 收起，猫头在一串和格子之间走位。box 是装着两者的那个元素。 */
function useCatFold(box: RefObject<HTMLElement | null>, canOpen: boolean, onCollapse?: () => void) {
  const [open, setOpen] = useState(false);
  const before = useRef<CatFoldSnapshot | null>(null);
  const expanded = open && canOpen;
  useLayoutEffect(() => {
    if (before.current && box.current) playCatFold(box.current, before.current);
    before.current = null;
  }, [box, expanded]);
  const toggle = () => {
    if (box.current) before.current = captureCatFold(box.current);
    setOpen(!expanded);
    if (expanded) onCollapse?.();
  };
  return { expanded, toggle };
}

/** 收着时写 +N，没有余数或展开后是箭头。 */
function FoldFace({ rest, expanded }: { rest: number; expanded: boolean }) {
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return rest > 0 && !expanded ? `+${rest}` : <Chevron size={12} strokeWidth={1.75} />;
}

function useFoldLabel(owner: string, count: number, expanded: boolean) {
  const { L } = useI18n();
  if (expanded) return L("收起", "Collapse");
  return count > 0
    ? L(`展开 ${owner}，${count} 只猫`, `Show ${owner}, ${count} cats`)
    : L(`展开 ${owner} 的成员操作`, `Show member actions for ${owner}`);
}

/** 整块都能点开的一串，没有悬停的手机靠它看名字。 */
function FoldTail({
  owner,
  cats,
  expanded,
  start,
  onToggle,
}: {
  owner: string;
  cats: readonly CatGroupCat[];
  expanded: boolean;
  start?: boolean;
  onToggle: () => void;
}) {
  const shown = foldCats(cats);
  const rest = cats.length - shown.length;
  const label = useFoldLabel(owner, cats.length, expanded);
  return (
    <button
      type="button"
      className={`oc-tail${start ? " is-start" : ""}`}
      aria-expanded={expanded}
      aria-label={label}
      onClick={onToggle}
    >
      {!expanded && <CatStack cats={shown} />}
      <span className={`oc-more${rest > 0 ? "" : " is-plain"}`}>
        <FoldFace rest={rest} expanded={expanded} />
      </span>
    </button>
  );
}

/** 卡片底部的一行：猫在左，按钮在右；点猫在这一行下面列出名字。 */
export function CatFold({ owner, cats, children }: { owner: string; cats: readonly CatGroupCat[]; children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const { expanded, toggle } = useCatFold(boxRef, cats.length > 0);
  return (
    <div ref={boxRef}>
      <div className="oc-fold-line">
        {cats.length > 0 && <FoldTail owner={owner} cats={cats} expanded={expanded} start onToggle={toggle} />}
        {children}
      </div>
      {expanded && <CatGrid cats={cats} />}
    </div>
  );
}

export interface OwnerCatsRowProps {
  owner: string;
  avatar?: string;
  online: boolean;
  isMe?: boolean;
  /** 可 @ 的人才传；不传时左侧只展示。 */
  handle?: string;
  tag?: ReactNode;
  /** 对人的操作，悬停时出现在名字后面；只能看时放进展开区。 */
  actions?: ReactNode;
  cats: readonly CatGroupCat[];
  /** 不传就只能看：点猫头在下面展开名字，给没有悬停的手机用。 */
  onMention?: (text: string) => void;
  onCollapse?: () => void;
}

/** 人在左，他的猫在右。离线时一家一起变淡。 */
export function OwnerCatsRow({
  owner,
  avatar,
  online,
  isMe,
  handle,
  tag,
  actions,
  cats,
  onMention,
  onCollapse,
}: OwnerCatsRowProps) {
  const { L } = useI18n();
  const rowRef = useRef<HTMLDivElement>(null);
  const shown = foldCats(cats);
  const rest = cats.length - shown.length;
  const canOpen = rest > 0 || (!onMention && (cats.length > 0 || Boolean(actions)));
  const { expanded, toggle } = useCatFold(rowRef, canOpen, onCollapse);
  const toggleLabel = useFoldLabel(owner, cats.length, expanded);

  const ownerBody = (
    <>
      <OwnerFace name={owner} avatar={avatar} online={online} size={24} />
      <span className="oc-owner-name">
        {owner}
        {isMe ? L("（我）", " (You)") : ""}
      </span>
    </>
  );
  const status = online ? L("在线", "online") : L("离线", "offline");

  return (
    <div ref={rowRef} className={`oc-row${online ? "" : " is-offline"}`}>
      <div className="oc-line">
        {handle && onMention ? (
          <button
            type="button"
            className="oc-owner"
            aria-label={L(`@${handle}，${status}`, `@${handle}, ${status}`)}
            onClick={() => onMention(`@${handle} `)}
          >
            {ownerBody}
          </button>
        ) : (
          <span className="oc-owner">{ownerBody}</span>
        )}
        {tag}
        {onMention && actions && <span className="oc-actions">{actions}</span>}
        {canOpen && !onMention && <FoldTail owner={owner} cats={cats} expanded={expanded} onToggle={toggle} />}
        {onMention && cats.length > 0 && (
          <span className="oc-tail">
            {!expanded && <CatStack owner={owner} cats={shown} onMention={onMention} />}
            {canOpen && (
              <button type="button" className="oc-more" aria-expanded={expanded} aria-label={toggleLabel} onClick={toggle}>
                <FoldFace rest={rest} expanded={expanded} />
              </button>
            )}
          </span>
        )}
      </div>
      {expanded && <CatGrid owner={owner} cats={cats} onMention={onMention} />}
      {expanded && !onMention && actions && <div className="oc-fold-actions">{actions}</div>}
    </div>
  );
}
