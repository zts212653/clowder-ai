import {
  ArrowUpRight,
  FileCode2,
  FileText,
  Film,
  Globe,
  Hash,
  Image as ImageIcon,
  Layers,
  Music,
} from "lucide-react";
import type { RefObject } from "react";
import type { CompletionKind } from "../../lib/composerCompletion";
import { friendDirectTargetToAgent } from "../../lib/friendDirect";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import type { HashCandidate, MentionCandidate } from "./useComposerCompletion";

interface ComposerCompletionPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>;
  showUnmatchedMentionHint: boolean;
  activeKind: CompletionKind | null;
  safeActiveIdx: number;
  mentionCandidates: MentionCandidate[];
  hashCandidates: HashCandidate[];
  onHoverIdx: (idx: number) => void;
  onSelectMention: (item: MentionCandidate) => void;
  onSelectHash: (cand: HashCandidate) => void;
}

function MentionCandidateRow({
  item,
  selected,
  onHover,
  onSelect,
}: {
  item: MentionCandidate;
  selected: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  const { L } = useI18n();
  if (item.friendTarget) {
    const ft = item.friendTarget;
    return (
      <button
        type="button"
        className={`mention-item is-member is-friend-target${selected ? " is-selected" : ""}`}
        title={item.sub || undefined}
        onMouseEnter={onHover}
        onMouseDown={(e) => {
          e.preventDefault();
          onSelect();
        }}
      >
        <span className="mention-member-left">
          <AgentAvatar agent={friendDirectTargetToAgent(ft)} size={AVATAR_SIZE.control} />
          <span className="mention-member-stack">
            <span className="mention-member-top">
              <strong className="mention-item-handle">@{item.handle}</strong>
              {ft.isDefault && (
                <span className="mention-friend-tag">{L("直传 · 默认", "Direct · Default")}</span>
              )}
              {!ft.isDefault && (
                <span className="mention-friend-tag">{L("直传", "Direct")}</span>
              )}
            </span>
            {item.subModel && <span className="mention-member-model">{item.subModel}</span>}
          </span>
        </span>
        <ArrowUpRight size={13} className="mention-friend-ico" />
      </button>
    );
  }
  const quotaHint = item.agent?.quotaExhausted
    ? item.agent.quotaExhaustedReason || L("额度已耗尽", "Quota exhausted")
    : "";
  const itemTitle = quotaHint
    ? [item.sub, quotaHint].filter(Boolean).join(" · ")
    : item.sub || undefined;
  return (
    <button
      type="button"
      className={`mention-item${item.agent ? " is-member" : ""}${selected ? " is-selected" : ""}${quotaHint ? " is-quota-exhausted" : ""}`}
      title={itemTitle}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onSelect();
      }}
    >
      {item.agent ? (
        <>
          <span className="mention-member-left">
            <AgentAvatar agent={item.agent} size={AVATAR_SIZE.control} showHarnessCorner />
            <span className="mention-member-stack">
              <span className="mention-member-top">
                <strong className="mention-item-handle">@{item.handle}</strong>
                {item.label !== item.handle && (
                  <span className="mention-item-label">{item.label}</span>
                )}
                {quotaHint && (
                  <span className="mention-quota-tag" title={quotaHint}>
                    {L("额度耗尽", "Quota out")}
                  </span>
                )}
              </span>
              {item.subModel && <span className="mention-member-model">{item.subModel}</span>}
            </span>
          </span>
          {item.subEffort && (
            <span
              className={`runtime-effort-kbd is-compact${item.subEffortOverridden ? " is-overridden" : ""}`}
              data-effort-tier={item.subEffortTier ?? undefined}
            >
              {item.subEffort}
            </span>
          )}
        </>
      ) : (
        <>
          <span className="mention-item-main">
            <span className="dot" style={{ background: "var(--blue)" }} />
            <strong className="mention-item-handle">@{item.handle}</strong>
            {item.label !== item.handle && <span className="mention-item-label">{item.label}</span>}
          </span>
          {item.sub && (
            <span className="mention-item-sub" title={item.sub}>
              <span className="mention-item-sub-model">{item.subModel}</span>
            </span>
          )}
        </>
      )}
    </button>
  );
}

function resolveWorkIcon(work: Extract<HashCandidate, { kind: "work" }>["work"]) {
  if (work.kind === "html") return Globe;
  if (work.kind === "image") return ImageIcon;
  if (work.kind === "doc") return FileText;
  if (work.kind === "media") return work.latest?.mimeType.startsWith("audio/") ? Music : Film;
  return Layers;
}

function HashCandidateRow({
  cand,
  selected,
  onHover,
  onSelect,
}: {
  cand: HashCandidate;
  selected: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  const { L } = useI18n();
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    onSelect();
  };

  if (cand.kind === "work") {
    const WorkIco = resolveWorkIcon(cand.work);
    return (
      <button
        type="button"
        className={`mention-item${selected ? " is-selected" : ""}`}
        onMouseEnter={onHover}
        onMouseDown={handleMouseDown}
      >
        <span className="hash-file-left">
          <WorkIco size={13} style={{ color: "var(--green)", flexShrink: 0 }} />
          <span className="hash-file-text">
            <span className="hash-file-name">{cand.work.title}</span>
            <span className="hash-file-dir">{cand.work.slug}</span>
          </span>
        </span>
        <span className="hash-work-badge">
          {L(`作品 · v${cand.work.latestVersion}`, `Work · v${cand.work.latestVersion}`)}
        </span>
      </button>
    );
  }

  if (cand.kind === "file") {
    const parts = cand.hit.relPath.split("/");
    const fileName = parts[parts.length - 1] ?? cand.hit.relPath;
    const dirPart = parts.length > 1 ? parts.slice(0, -1).join("/") : cand.hit.projectName;
    return (
      <button
        type="button"
        className={`mention-item${selected ? " is-selected" : ""}`}
        onMouseEnter={onHover}
        onMouseDown={handleMouseDown}
      >
        <span className="hash-file-left">
          <FileCode2 size={13} style={{ color: "var(--ink-3)", flexShrink: 0 }} />
          <span className="hash-file-text">
            <span className="hash-file-name">{fileName}</span>
            <span className="hash-file-dir">{dirPart}</span>
          </span>
        </span>
        <span className="hash-file-proj">{cand.hit.projectName}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`mention-item${selected ? " is-selected" : ""}`}
      onMouseEnter={onHover}
      onMouseDown={handleMouseDown}
    >
      <span className="mention-item-main">
        <Hash size={13} style={{ color: "var(--blue)", flexShrink: 0 }} />
        <strong className="mention-item-handle">#{cand.tag}</strong>
        <span className="mention-item-label">{cand.label}</span>
      </span>
      {cand.sub && (
        <span className="mention-item-sub is-hash" title={cand.sub}>
          {cand.sub}
        </span>
      )}
    </button>
  );
}

export function ComposerCompletionPopover({
  popoverRef,
  showUnmatchedMentionHint,
  activeKind,
  safeActiveIdx,
  mentionCandidates,
  hashCandidates,
  onHoverIdx,
  onSelectMention,
  onSelectHash,
}: ComposerCompletionPopoverProps) {
  const { L } = useI18n();
  const popClass = "mention-pop";

  return (
    <>
      {showUnmatchedMentionHint && (
        <div ref={popoverRef} className={`${popClass} is-empty-hint`} role="status">
          {L(
            "未匹配到可用成员，将作为普通文本发送",
            "No matching available member; will be sent as plain text",
          )}
        </div>
      )}

      {activeKind === "mention" && (
        <div ref={popoverRef} className={popClass}>
          {mentionCandidates.map((item, idx) => (
            <MentionCandidateRow
              key={item.id}
              item={item}
              selected={idx === safeActiveIdx}
              onHover={() => onHoverIdx(idx)}
              onSelect={() => onSelectMention(item)}
            />
          ))}
        </div>
      )}

      {activeKind === "hash" && (
        <div ref={popoverRef} className={`${popClass} is-wide`}>
          {hashCandidates.map((cand, idx) => (
            <HashCandidateRow
              key={cand.id}
              cand={cand}
              selected={idx === safeActiveIdx}
              onHover={() => onHoverIdx(idx)}
              onSelect={() => onSelectHash(cand)}
            />
          ))}
        </div>
      )}
    </>
  );
}
