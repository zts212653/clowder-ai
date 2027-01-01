import { ChevronUp } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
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
    <HumanAvatar name={name} avatar={avatar} size={size} badge={online ? <span className="oc-dot" /> : undefined} />
  );
}

/** 一家的猫，两列，头像加名字。 */
export function CatGrid({
  owner,
  cats,
  isWorking,
  onMention,
}: {
  owner: string;
  cats: readonly CatGroupCat[];
  isWorking?: (cat: CatGroupCat) => boolean;
  onMention: (text: string) => void;
}) {
  return (
    <div className={`oc-grid${cats.length === 1 ? " is-single" : ""}`}>
      {cats.map((cat) => (
        <button key={cat.id || cat.name} type="button" className="oc-cell" onClick={() => onMention(`@${owner}/${cat.name} `)}>
          <CatHead cat={cat} />
          <span className="oc-cell-name">{cat.name}</span>
          {isWorking?.(cat) && <WorkingIndicator size={11} />}
        </button>
      ))}
    </div>
  );
}

/** 叠着的一串猫头。指到哪只，左侧就写哪只的名字。 */
function CatStack({
  owner,
  cats,
  onMention,
}: {
  owner: string;
  cats: readonly CatGroupCat[];
  onMention: (text: string) => void;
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
        {cats.map((cat, i) => (
          <button
            key={cat.id || cat.name}
            type="button"
            className={`oc-head${i === active ? " is-on" : i < active ? " is-before" : ""}`}
            style={{ "--i": i } as CSSProperties}
            aria-label={`@${owner}/${cat.name}`}
            onPointerEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={(e) => {
              // 点完 @ 焦点会去输入框，指针还停在猫上时名字留着。
              if (!e.currentTarget.matches(":hover")) setActive(-1);
            }}
            onClick={() => onMention(`@${owner}/${cat.name} `)}
          >
            <CatHead cat={cat} />
          </button>
        ))}
      </span>
    </>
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
  /** 对人的操作，悬停时出现在名字后面。 */
  actions?: ReactNode;
  cats: readonly CatGroupCat[];
  onMention: (text: string) => void;
}

/** 人在左，他的猫在右。离线时一家一起变淡。 */
export function OwnerCatsRow({ owner, avatar, online, isMe, handle, tag, actions, cats, onMention }: OwnerCatsRowProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const before = useRef<CatFoldSnapshot | null>(null);
  const folds = cats.length > MAX_SLOTS;
  const expanded = open && folds;
  const shown = folds ? cats.slice(0, MAX_SLOTS - 1) : cats;

  useLayoutEffect(() => {
    if (before.current && rowRef.current) playCatFold(rowRef.current, before.current);
    before.current = null;
  }, [expanded]);

  const toggle = () => {
    if (rowRef.current) before.current = captureCatFold(rowRef.current);
    setOpen(!expanded);
  };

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
        {handle ? (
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
        {actions && <span className="oc-actions">{actions}</span>}
        {cats.length > 0 && (
          <span className="oc-tail">
            {!expanded && <CatStack owner={owner} cats={shown} onMention={onMention} />}
            {folds && (
              <button
                type="button"
                className="oc-more"
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? L("收起", "Collapse")
                    : L(`展开 ${owner} 的全部 ${cats.length} 只猫`, `Show all ${cats.length} cats of ${owner}`)
                }
                onClick={toggle}
              >
                {expanded ? <ChevronUp size={12} strokeWidth={1.75} /> : `+${cats.length - shown.length}`}
              </button>
            )}
          </span>
        )}
      </div>
      {expanded && <CatGrid owner={owner} cats={cats} onMention={onMention} />}
    </div>
  );
}
