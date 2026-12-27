import {
  ArrowUpRight,
  Bell,
  CornerUpLeft,
  FileCode2,
  FileText,
  Film,
  Folder,
  Globe,
  Hash,
  Image as ImageIcon,
  Layers,
  MessageCircle,
  Music,
  Users,
} from "lucide-react";
import type { CSSProperties } from "react";
import type { Work } from "../../lib/api";
import {
  GROUP_DISPLAY_LABELS,
  MODE_DISPLAY_LABELS,
  type HighlightKind,
  type HighlightSegment,
} from "../../lib/composerHighlight";
import { tr } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";

export interface PillHost {
  id: string;
  el: HTMLSpanElement;
  seg: HighlightSegment;
}

const PILL_CLASS_BY_KIND: Record<Exclude<HighlightKind, "plain" | "emote">, string> = {
  mention: "composer-pill is-mention",
  friend: "composer-pill is-friend",
  group: "composer-pill is-group",
  mode: "composer-pill is-mode",
  file: "composer-pill is-file",
  work: "composer-pill is-work",
  topic: "composer-pill is-topic",
  loop: "composer-pill is-loop",
};

function renderWorkPillIcon(work?: Work) {
  if (!work) return <Layers size={12} className="composer-pill-ico" />;
  if (work.kind === "html") return <Globe size={12} className="composer-pill-ico" />;
  if (work.kind === "image") return <ImageIcon size={12} className="composer-pill-ico" />;
  if (work.kind === "doc") return <FileText size={12} className="composer-pill-ico" />;
  if (work.kind === "media") {
    return work.latest?.mimeType.startsWith("audio/") ? (
      <Music size={12} className="composer-pill-ico" />
    ) : (
      <Film size={12} className="composer-pill-ico" />
    );
  }
  return <Layers size={12} className="composer-pill-ico" />;
}

export function renderPillInner(seg: HighlightSegment) {
  if (seg.kind === "mention" && seg.agent) {
    return (
      <>
        <AgentAvatar agent={seg.agent} size={AVATAR_SIZE.inline} />
        <span className="composer-pill-label">{seg.agent.displayName || seg.agent.name}</span>
      </>
    );
  }
  if (seg.kind === "friend" && seg.friendTarget) {
    const ft = seg.friendTarget;
    const avatarAgent = {
      displayName: ft.catName || ft.friendName,
      name: ft.catName || ft.friendName,
      avatar: ft.avatar,
      color: ft.color,
      adapter: ft.adapter,
    };
    return (
      <>
        <ArrowUpRight size={11.5} className="composer-pill-ico" />
        <AgentAvatar agent={avatarAgent} size={AVATAR_SIZE.inline} />
        <span className="composer-pill-label">{ft.displayLabel}</span>
      </>
    );
  }
  if (seg.kind === "group") {
    const key = seg.text.slice(1).toLowerCase();
    return (
      <>
        <Users size={12} className="composer-pill-ico" />
        <span className="composer-pill-label">{GROUP_DISPLAY_LABELS[key] ?? seg.text}</span>
      </>
    );
  }
  if (seg.kind === "mode") {
    const key = seg.text.slice(1).toLowerCase();
    return (
      <>
        <Hash size={11.5} className="composer-pill-ico" />
        <span className="composer-pill-label">{MODE_DISPLAY_LABELS[key] ?? seg.text.slice(1)}</span>
      </>
    );
  }
  if (seg.kind === "file") {
    return (
      <>
        {seg.fileRef?.isDir ? (
          <Folder size={12} className="composer-pill-ico" />
        ) : (
          <FileCode2 size={12} className="composer-pill-ico" />
        )}
        <span className="composer-pill-label">{seg.fileLabel ?? seg.text.slice(1, -1)}</span>
      </>
    );
  }
  if (seg.kind === "work" && seg.workRef) {
    const ver = seg.workRef.version ?? seg.work?.latestVersion;
    return (
      <>
        {renderWorkPillIcon(seg.work)}
        <span className="composer-pill-label">{seg.workLabel ?? seg.workRef.slug}</span>
        {ver !== undefined && ver > 0 && <span className="composer-pill-ver">v{ver}</span>}
      </>
    );
  }
  if (seg.kind === "topic" && seg.topicRef) {
    return (
      <>
        {seg.topicRef.messageId ? (
          <CornerUpLeft size={11.5} className="composer-pill-ico" />
        ) : (
          <MessageCircle size={12.5} className="composer-pill-ico" />
        )}
        <span className="composer-pill-label">{seg.topicLabel ?? seg.topicRef.topicId}</span>
      </>
    );
  }
  if (seg.kind === "loop" && seg.loopRef) {
    return (
      <>
        <Bell size={11.5} className="composer-pill-ico" />
        <span className="composer-pill-label">{seg.loopLabel ?? seg.loopRef.loopId}</span>
      </>
    );
  }
  return <span className="composer-pill-label">{seg.text}</span>;
}

export function pillTitle(seg: HighlightSegment): string {
  if (seg.kind === "mention" && seg.agent) {
    return tr(
      `@${seg.agent.name}（Backspace 整颗删除）`,
      `@${seg.agent.name} (Backspace to remove)`,
    );
  }
  if (seg.kind === "friend" && seg.friendTarget) {
    return tr(
      `本条直传给 ${seg.friendTarget.displayLabel}（Backspace 整颗删除）`,
      `Direct-send this message to ${seg.friendTarget.displayLabel} (Backspace to remove)`,
    );
  }
  if (seg.kind === "file" && seg.fileRef) return seg.fileRef.raw;
  if (seg.kind === "work" && seg.workRef) {
    const ver = seg.workRef.version ? ` v${seg.workRef.version}` : "";
    return seg.work
      ? tr(
          `作品「${seg.work.title}」(${seg.workRef.slug}${ver})（Backspace 整颗删除）`,
          `Work "${seg.work.title}" (${seg.workRef.slug}${ver}) (Backspace to remove)`,
        )
      : tr(
          `作品 ${seg.workRef.slug}${ver}（Backspace 整颗删除）`,
          `Work ${seg.workRef.slug}${ver} (Backspace to remove)`,
        );
  }
  if (seg.kind === "topic" && seg.topicRef) {
    if (seg.topicRef.messageId) {
      return seg.topicLabel
        ? tr(
            `引用来源「${seg.topicLabel}」（Backspace 整颗删除）`,
            `Quote source "${seg.topicLabel}" (Backspace to remove)`,
          )
        : tr(
            `引用原消息（Backspace 整颗删除）`,
            `Quoted message (Backspace to remove)`,
          );
    }
    return seg.topicLabel
      ? tr(
          `话题「${seg.topicLabel}」(${seg.topicRef.raw})（Backspace 整颗删除）`,
          `Topic "${seg.topicLabel}" (${seg.topicRef.raw}) (Backspace to remove)`,
        )
      : tr(
          `${seg.topicRef.raw}（Backspace 整颗删除）`,
          `${seg.topicRef.raw} (Backspace to remove)`,
        );
  }
  if (seg.kind === "loop" && seg.loopRef) {
    return seg.loopLabel
      ? tr(
          `挂念「${seg.loopLabel}」（Backspace 整颗删除）`,
          `Follow-up "${seg.loopLabel}" (Backspace to remove)`,
        )
      : tr(
          `${seg.loopRef.raw}（Backspace 整颗删除）`,
          `${seg.loopRef.raw} (Backspace to remove)`,
        );
  }
  return seg.text;
}

export function refreshPillHostsMetadata(
  prev: PillHost[],
  chipSegments: HighlightSegment[],
): PillHost[] {
  const portalSegments = chipSegments.filter((s) => s.kind !== "emote");
  if (prev.length !== portalSegments.length) return prev;
  let changed = false;
  const updated = prev.map((host, idx) => {
    const nextSeg = portalSegments[idx];
    if (
      host.seg.workLabel === nextSeg.workLabel &&
      host.seg.work?.kind === nextSeg.work?.kind &&
      host.seg.work?.latestVersion === nextSeg.work?.latestVersion &&
      host.seg.topicLabel === nextSeg.topicLabel &&
      host.seg.loopLabel === nextSeg.loopLabel &&
      host.seg.agent?.displayName === nextSeg.agent?.displayName &&
      host.seg.agent?.avatar === nextSeg.agent?.avatar &&
      host.seg.friendTarget?.displayLabel === nextSeg.friendTarget?.displayLabel &&
      host.seg.friendTarget?.avatar === nextSeg.friendTarget?.avatar &&
      host.el.title === pillTitle(nextSeg)
    ) {
      return host;
    }
    changed = true;
    host.el.title = pillTitle(nextSeg);
    return { ...host, seg: nextSeg };
  });
  return changed ? updated : prev;
}

export function buildRichEditorFragment(
  segments: HighlightSegment[],
  value: string,
): { frag: DocumentFragment; nextHosts: PillHost[] } {
  const frag = document.createDocumentFragment();
  const nextHosts: PillHost[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.isChip || seg.kind === "plain") {
      const lines = seg.text.split("\n");
      for (let li = 0; li < lines.length; li++) {
        if (lines[li].length > 0) frag.appendChild(document.createTextNode(lines[li]));
        if (li < lines.length - 1) frag.appendChild(document.createElement("br"));
      }
      continue;
    }
    if (seg.kind === "emote" && seg.emote) {
      // Render emotes as native inline <img> instead of contentEditable="false" inline-flex spans:
      // WebKit/WKWebView disables insertText after a lone non-editable inline-flex element.
      const img = document.createElement("img");
      img.className = "composer-emote-img";
      img.src = seg.emote.url;
      img.alt = seg.emote.code;
      img.title = seg.emote.code;
      img.draggable = false;
      img.setAttribute("data-token", seg.text);
      frag.appendChild(img);
      continue;
    }
    const span = document.createElement("span");
    span.contentEditable = "false";
    span.className = PILL_CLASS_BY_KIND[seg.kind as Exclude<HighlightKind, "plain" | "emote">];
    span.setAttribute("data-token", seg.text);
    span.title = pillTitle(seg);
    if (seg.color) {
      (span.style as CSSProperties & { setProperty: (k: string, v: string) => void }).setProperty(
        "--pill-color",
        seg.color,
      );
    }
    frag.appendChild(span);
    nextHosts.push({ id: `pill-${i}-${seg.start}-${seg.text}`, el: span, seg });
  }
  if (value.endsWith("\n")) {
    const trailingBr = document.createElement("br");
    trailingBr.setAttribute("data-trailing-br", "true");
    frag.appendChild(trailingBr);
  }
  return { frag, nextHosts };
}
