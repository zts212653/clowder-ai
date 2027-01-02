import {
  AlertCircle,
  AlertTriangle,
  Bell,
  CornerUpLeft,
  FileText,
  Film,
  Flame,
  Folder,
  Globe,
  Hash,
  Image as ImageIcon,
  Info,
  Layers,
  Lightbulb,
  Music,
  Users,
} from "lucide-react";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import React, {
  Children,
  createContext,
  isValidElement,
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  type ImgHTMLAttributes,
  type MutableRefObject,
  type ReactNode,
  type SourceHTMLAttributes,
  type VideoHTMLAttributes,
} from "react";
import type { Work } from "../../lib/api";
import { decorateCatEmotesInText } from "./catEmoteDecorator";
import {
  findInlineTokensInText,
  GROUP_DISPLAY_LABELS,
  MODE_DISPLAY_LABELS,
  type MentionAliasEntry,
} from "../../lib/composerHighlight";
import {
  classifyFileRefMediaKind,
  classifyMarkdownHref,
  parseLocalFileRef,
  resolveRelativeFileRef,
  type LocalFileMediaKind,
} from "../../lib/fileRef";
import {
  buildLoopDeepLink,
  formatLoopChipFallbackLabel,
  parseLoopDeepLink,
} from "../../lib/loopLink";
import { relayClient } from "../../lib/relayClient";
import {
  appendImageWidthParam,
  resolveMarkdownImageSrc,
  type LightboxImageItem,
} from "../../lib/topicImages";
import {
  buildTopicDeepLink,
  formatMessageChipFallbackLabel,
  formatTopicChipFallbackLabel,
  parseTopicDeepLink,
} from "../../lib/topicLink";
import { parseWorkTokenRef } from "../../lib/works";
import { isGroupHumanAgent, isGroupSelfHumanAgent } from "../../lib/groupMentions";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import type { FileActionsContextValue } from "../../ui/FileContextMenu";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { RelayImage, RelayVideo } from "../../ui/RelayImage";
import {
  findAnchorTargetInRoot,
  isMediaOnlyHastElement,
  resolveImageSrcSet,
  type HastLikeNode,
} from "./githubCompat";
import { parseCodePathRef } from "./preprocess";

export interface MarkdownRenderContext {
  topicId?: string;
  basePath?: string;
  streaming: boolean;
  disableMentions: boolean;
  untrusted: boolean;
  isEn: boolean;
  L: <T = string>(zh: T, en: T) => T;
  mentionAliasTable: readonly MentionAliasEntry[];
  worksBySlug: Map<string, Work>;
  topicTitles: ReadonlyMap<string, string>;
  onSelectTopic?: (topicId: string, messageId?: string) => void;
  loopTitles?: ReadonlyMap<string, string>;
  onSelectLoop?: (loopId: string) => void;
  onOpenMemberSettings?: (memberId?: string) => void;
  knownMemberIds?: ReadonlySet<string>;
  onOpenFile?: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  fileActions: FileActionsContextValue | null;
  onOpenLightbox?: (img: LightboxImageItem) => void;
  setLightboxImg: (img: LightboxImageItem | null) => void;
  rootRef: MutableRefObject<HTMLDivElement | null>;
}

export const InsideLinkContext = createContext(false);

export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

export const ALERT_ICONS: Record<AlertKind, typeof Info> = {
  note: Info,
  tip: Lightbulb,
  important: AlertCircle,
  warning: AlertTriangle,
  caution: Flame,
};

export function getAlertLabel(kind: AlertKind, L: <T = string>(zh: T, en: T) => T): string {
  switch (kind) {
    case "note":
      return L("说明", "Note");
    case "tip":
      return L("提示", "Tip");
    case "important":
      return L("重要", "Important");
    case "warning":
      return L("注意", "Warning");
    case "caution":
      return L("警告", "Caution");
  }
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\n|$)/i;

export function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

export function extractGitHubAlert(
  children: ReactNode,
): { kind: AlertKind; body: ReactNode } | null {
  const arr = Children.toArray(children).filter(
    (c) => !(typeof c === "string" && c.trim() === ""),
  );
  if (arr.length === 0) return null;
  const first = arr[0];
  if (!isValidElement<{ children?: ReactNode }>(first)) return null;
  const pChildren = Children.toArray(first.props.children);
  if (pChildren.length === 0 || typeof pChildren[0] !== "string") return null;
  const match = pChildren[0].match(ALERT_MARKER_RE);
  if (!match) return null;

  const kind = match[1].toLowerCase() as AlertKind;
  const remainderFirstText = pChildren[0].slice(match[0].length);
  const newPChildren: ReactNode[] = [];
  if (remainderFirstText) newPChildren.push(remainderFirstText);
  for (let i = 1; i < pChildren.length; i++) newPChildren.push(pChildren[i]);
  if (newPChildren.length > 0 && isValidElement(newPChildren[0]) && newPChildren[0].type === "br") {
    newPChildren.shift();
  }

  const nextNodes: ReactNode[] = [];
  if (newPChildren.length > 0) {
    nextNodes.push(React.cloneElement(first, { key: "alert-p0" }, ...newPChildren));
  }
  for (let i = 1; i < arr.length; i++) nextNodes.push(arr[i]);
  return { kind, body: nextNodes };
}

function WorkRefKindIcon({ work }: { work?: Work }) {
  if (!work) return <Layers size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "html") return <Globe size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "image") return <ImageIcon size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "doc") return <FileText size={11.5} className="md-work-ref-icon" />;
  if (work.kind === "media") {
    return work.latest?.mimeType.startsWith("audio/") ? (
      <Music size={11.5} className="md-work-ref-icon" />
    ) : (
      <Film size={11.5} className="md-work-ref-icon" />
    );
  }
  return <Layers size={11.5} className="md-work-ref-icon" />;
}

function FileRefKindIcon({ kind }: { kind: LocalFileMediaKind }) {
  switch (kind) {
    case "image":
      return <ImageIcon size={11.5} className="md-file-ref-icon" />;
    case "video":
      return <Film size={11.5} className="md-file-ref-icon" />;
    case "audio":
      return <Music size={11.5} className="md-file-ref-icon" />;
    case "dir":
      return <Folder size={11.5} className="md-file-ref-icon" />;
    default:
      return <FileText size={11.5} className="md-file-ref-icon" />;
  }
}

export function renderTopicRefChip(
  topicId: string,
  fallbackLabel: string | undefined,
  ctx: MarkdownRenderContext,
  key?: string,
  messageId?: string,
) {
  const resolved = ctx.topicTitles.get(topicId)?.trim();
  const cleanFallback =
    fallbackLabel && !parseTopicDeepLink(fallbackLabel) ? fallbackLabel.trim() : "";
  const cleanId = topicId.trim();
  const defaultFallback = ctx.isEn
    ? `Topic ${cleanId.length > 10 ? cleanId.slice(0, 8) : cleanId || "?"}`
    : formatTopicChipFallbackLabel(topicId);
  const label = messageId
    ? cleanFallback ||
      (resolved
        ? ctx.L(`${resolved} · 原消息`, `${resolved} · Original message`)
        : formatMessageChipFallbackLabel())
    : resolved || cleanFallback || defaultFallback;
  const deepLink = buildTopicDeepLink(topicId, messageId);
  const titleText = messageId
    ? ctx.onSelectTopic
      ? ctx.L(`跳回原消息「${label}」`, `Jump to original message “${label}”`)
      : ctx.L(`引用来源「${label}」`, `Quote source “${label}”`)
    : ctx.onSelectTopic
      ? ctx.L(`打开话题「${label}」(${deepLink})`, `Open topic “${label}” (${deepLink})`)
      : ctx.L(`话题「${label}」(${deepLink})`, `Topic “${label}” (${deepLink})`);
  const icon = messageId ? (
    <CornerUpLeft size={11.5} className="md-topic-ref-icon" />
  ) : (
    <ChatBubbleIcon size={12} className="md-topic-ref-icon" />
  );

  if (ctx.onSelectTopic) {
    return (
      <button
        key={key}
        type="button"
        className="md-topic-ref"
        title={titleText}
        onClick={() => ctx.onSelectTopic?.(topicId, messageId)}
        onContextMenu={(e) => {
          ctx.fileActions?.openLinkContextMenu(e, { url: deepLink, label });
        }}
      >
        {icon}
        <span className="md-topic-ref-label">{label}</span>
      </button>
    );
  }
  return (
    <span key={key} className="md-topic-ref is-static" title={titleText}>
      {icon}
      <span className="md-topic-ref-label">{label}</span>
    </span>
  );
}

export function renderLoopRefChip(
  loopId: string,
  fallbackLabel: string | undefined,
  ctx: MarkdownRenderContext,
  key?: string,
) {
  const resolved = ctx.loopTitles?.get(loopId)?.trim();
  const cleanFallback =
    fallbackLabel && !parseLoopDeepLink(fallbackLabel) ? fallbackLabel.trim() : "";
  const cleanId = loopId.trim();
  const defaultFallback = ctx.isEn
    ? `Follow-up ${cleanId.length > 10 ? cleanId.slice(0, 8) : cleanId || "?"}`
    : formatLoopChipFallbackLabel(loopId);
  const label = resolved || cleanFallback || defaultFallback;
  const deepLink = buildLoopDeepLink(loopId);
  const titleText = ctx.onSelectLoop
    ? ctx.L(`查看挂念「${label}」`, `View follow-up “${label}”`)
    : ctx.L(`挂念「${label}」(${deepLink})`, `Follow-up “${label}” (${deepLink})`);

  if (ctx.onSelectLoop) {
    return (
      <button
        key={key}
        type="button"
        className="md-loop-ref"
        title={titleText}
        onClick={() => ctx.onSelectLoop?.(loopId)}
      >
        <Bell size={11.5} className="md-loop-ref-icon" />
        <span className="md-loop-ref-label">{label}</span>
      </button>
    );
  }
  return (
    <span key={key} className="md-loop-ref is-static" title={titleText}>
      <Bell size={11.5} className="md-loop-ref-icon" />
      <span className="md-loop-ref-label">{label}</span>
    </span>
  );
}

export function decorateMentions(
  node: ReactNode,
  ctx: MarkdownRenderContext,
  insideLink = false,
): ReactNode {
  return Children.map(node, (child, idx) => {
    if (typeof child !== "string") return child;
    const hasMention =
      !ctx.disableMentions &&
      (child.includes("@") || child.includes("#") || child.toLowerCase().includes("clowder://topic/") || child.toLowerCase().includes("clowder://loop/"));
    if (!hasMention) return decorateCatEmotesInText(child, `em-${idx}`);
    const matches = findInlineTokensInText(child, ctx.mentionAliasTable);
    if (matches.length === 0) return decorateCatEmotesInText(child, `em-${idx}`);

    const parts: ReactNode[] = [];
    let lastIndex = 0;
    for (const m of matches) {
      if (m.start > lastIndex) parts.push(decorateCatEmotesInText(child.slice(lastIndex, m.start), `em-${idx}-${lastIndex}`));
      const rawToken = child.slice(m.start, m.end);
      if (m.kind === "topic" && m.topicRef) {
        parts.push(
          insideLink || ctx.untrusted
            ? rawToken
            : renderTopicRefChip(
                m.topicRef.topicId,
                m.topicRef.label,
                ctx,
                `tp-${idx}-${m.start}`,
                m.topicRef.messageId,
              ),
        );
      } else if (m.kind === "loop" && m.loopRef) {
        parts.push(
          insideLink || ctx.untrusted
            ? rawToken
            : renderLoopRefChip(m.loopRef.loopId, m.loopRef.label, ctx, `lp-${idx}-${m.start}`),
        );
      } else if (m.kind === "mention" && m.agent) {
        const isHuman = isGroupHumanAgent(m.agent);
        const isSelf = isHuman && isGroupSelfHumanAgent(m.agent);
        const label = m.agent.displayName || m.agent.name;
        const chipClass = [
          "md-mention-chip",
          isHuman ? "is-human" : "",
          isSelf ? "is-mention-me" : "",
        ]
          .filter(Boolean)
          .join(" ");
        parts.push(
          <span
            key={`m-${idx}-${m.start}`}
            className={chipClass}
            title={rawToken}
            data-copy-text={rawToken}
            style={
              !isHuman && m.agent.color
                ? ({ "--mention-color": m.agent.color } as React.CSSProperties)
                : undefined
            }
          >
            {isHuman ? (
              <HumanAvatar name={label} avatar={m.agent.avatar} size={AVATAR_SIZE.text} />
            ) : (
              <AgentAvatar agent={m.agent} size={AVATAR_SIZE.text} />
            )}
            <span>{label}</span>
          </span>,
        );
      } else if (m.kind === "group") {
        const key = rawToken.slice(1).toLowerCase();
        const zhLabel = GROUP_DISPLAY_LABELS[key];
        const groupLabel = zhLabel
          ? ctx.isEn
            ? zhLabel === GROUP_DISPLAY_LABELS.all
              ? "Everyone"
              : zhLabel === GROUP_DISPLAY_LABELS.所有人
                ? "Everyone"
                : "This topic"
            : zhLabel
          : rawToken;
        parts.push(
          <span key={`g-${idx}-${m.start}`} className="md-mention-chip is-group" title={rawToken} data-copy-text={rawToken}>
            <Users size={11.5} className="md-mention-ico" />
            <span>{groupLabel}</span>
          </span>,
        );
      } else {
        const key = rawToken.slice(1).toLowerCase();
        const modeLabel =
          key === "ideate"
            ? ctx.L("并行发散", "Brainstorm")
            : key === "execute"
              ? ctx.L("串行执行", "Execute")
              : key === "critique"
                ? ctx.L("尖锐审校", "Critique")
                : (MODE_DISPLAY_LABELS[key] ?? rawToken.slice(1));
        parts.push(
          <span key={`t-${idx}-${m.start}`} className="md-mode-chip" title={rawToken} data-copy-text={rawToken}>
            <Hash size={11} className="md-mention-ico" />
            <span>{modeLabel}</span>
          </span>,
        );
      }
      lastIndex = m.end;
    }
    if (lastIndex < child.length) {
      parts.push(decorateCatEmotesInText(child.slice(lastIndex), `em-${idx}-${lastIndex}`));
    }
    return parts;
  });
}

export function renderInlineCodeNode(
  { className, children, ...rest }: HTMLAttributes<HTMLElement> & { children?: ReactNode },
  insideLink: boolean,
  ctx: MarkdownRenderContext,
): ReactNode {
  const text = extractText(children);
  if (!ctx.untrusted && !insideLink && !className && !text.includes("\n")) {
    const workRef = parseWorkTokenRef(text);
    if (workRef) {
      const matchedWork = ctx.worksBySlug.get(workRef.slug);
      const label = matchedWork?.title?.trim() || workRef.slug;
      const ver = workRef.version ?? matchedWork?.latestVersion;
      const verText = ver !== undefined && ver > 0 ? `v${ver}` : "";
      const tip = matchedWork
        ? ctx.L(
            `打开作品「${matchedWork.title}」${verText ? ` (${verText})` : ""}`,
            `Open work “${matchedWork.title}”${verText ? ` (${verText})` : ""}`,
          )
        : ctx.L(
            `打开作品 ${workRef.slug}${verText ? ` (${verText})` : ""}`,
            `Open work ${workRef.slug}${verText ? ` (${verText})` : ""}`,
          );
      const workCopyText = verText ? `${label} ${verText}` : label;
      if (ctx.onOpenWork) {
        return (
          <button
            type="button"
            className="md-work-ref"
            title={tip}
            data-copy-text={workCopyText}
            onClick={() => ctx.onOpenWork?.(matchedWork?.id ?? workRef.slug, workRef.version)}
          >
            <WorkRefKindIcon work={matchedWork} />
            <span className="md-work-ref-label">{label}</span>
            {verText && <span className="md-work-ref-ver">{verText}</span>}
          </button>
        );
      }
      return (
        <span className="md-work-ref is-static" title={workRef.raw} data-copy-text={workCopyText}>
          <WorkRefKindIcon work={matchedWork} />
          <span className="md-work-ref-label">{label}</span>
          {verText && <span className="md-work-ref-ver">{verText}</span>}
        </span>
      );
    }
    if (ctx.onOpenFile && ctx.topicId) {
      const ref = parseCodePathRef(text);
      if (ref) {
        const resolvedRaw =
          ctx.basePath && /^(?:\.\.?[\\/])/.test(ref.path)
            ? resolveRelativeFileRef(ref.raw, ctx.basePath)
            : ref.raw;
        const parsed = parseLocalFileRef(resolvedRaw);
        const mediaKind = classifyFileRefMediaKind(resolvedRaw);
        return (
          <button
            type="button"
            className="md-file-ref"
            title={`${parsed.displayPath}\n${ctx.L("右键更多操作", "Right-click for more")}`}
            onClick={() => ctx.onOpenFile?.(resolvedRaw)}
            onContextMenu={(e) => {
              ctx.fileActions?.openContextMenu(e, {
                fileRef: resolvedRaw,
                isDir: mediaKind === "dir",
              });
            }}
          >
            <FileRefKindIcon kind={mediaKind} />
            <span>{text}</span>
          </button>
        );
      }
    }
  }
  return (
    <code className={className ? `md-inline-code ${className}` : "md-inline-code"} {...rest}>
      {children}
    </code>
  );
}

function renderFileLinkNode(
  {
    href,
    children,
    title,
    mergedClass,
    mediaOnly,
    rawFileRef,
    rest,
  }: {
    href?: string;
    children?: ReactNode;
    title?: string;
    mergedClass?: string;
    mediaOnly: boolean;
    rawFileRef: string;
    rest: AnchorHTMLAttributes<HTMLAnchorElement>;
  },
  ctx: MarkdownRenderContext,
): ReactNode {
  const fileRef = ctx.basePath ? resolveRelativeFileRef(rawFileRef, ctx.basePath) : rawFileRef;
  const parsed = parseLocalFileRef(fileRef);
  const mediaKind = classifyFileRefMediaKind(fileRef);
  const fileTitle =
    title ||
    `${parsed.displayPath}\n${ctx.L("右键更多操作", "Right-click for more")}`;
  const handleContextMenu = (e: React.MouseEvent) => {
    ctx.fileActions?.openContextMenu(e, {
      fileRef,
      label: extractText(children) || parsed.basename,
      isDir: mediaKind === "dir",
    });
  };
  return (
    <InsideLinkContext.Provider value={true}>
      {mediaOnly ? (
        <a
          {...rest}
          href={href}
          className={mergedClass}
          title={fileTitle}
          onClick={(e) => {
            e.preventDefault();
            ctx.onOpenFile?.(fileRef);
          }}
          onContextMenu={handleContextMenu}
        >
          {children}
        </a>
      ) : (
        <button
          type="button"
          className="md-file-ref is-link"
          title={fileTitle}
          onClick={() => ctx.onOpenFile?.(fileRef)}
          onContextMenu={handleContextMenu}
        >
          <FileRefKindIcon kind={mediaKind} />
          <span>{children}</span>
        </button>
      )}
    </InsideLinkContext.Provider>
  );
}

export function renderLinkNode(
  {
    node,
    href,
    children,
    title,
    className,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown; children?: ReactNode },
  ctx: MarkdownRenderContext,
): ReactNode {
  const classified = classifyMarkdownHref(href);
  const mediaOnly = isMediaOnlyHastElement(node as HastLikeNode | undefined);
  const mergedClass =
    [className, mediaOnly ? "md-link-media" : ""].filter(Boolean).join(" ") || undefined;

  if (classified.kind === "topic") {
    if (ctx.untrusted) return <span>{children}</span>;
    return (
      <InsideLinkContext.Provider value={true}>
        {renderTopicRefChip(
          classified.topicId,
          extractText(children) || title,
          ctx,
          undefined,
          classified.messageId,
        )}
      </InsideLinkContext.Provider>
    );
  }
  if (classified.kind === "loop") {
    if (ctx.untrusted) return <span>{children}</span>;
    return (
      <InsideLinkContext.Provider value={true}>
        {renderLoopRefChip(classified.loopId, extractText(children) || title, ctx)}
      </InsideLinkContext.Provider>
    );
  }
  if (classified.kind === "member") {
    if (ctx.untrusted) return <span>{children}</span>;
    const label = extractText(children) || title || ctx.L("成员设置", "Member settings");
    if (ctx.knownMemberIds && !ctx.knownMemberIds.has(classified.memberId)) {
      const removedLabel = ctx.L(`${label}（已删除）`, `${label} (removed)`);
      return (
        <span
          className="md-topic-ref is-static"
          title={ctx.L(`成员不存在或已删除（${classified.memberId}）`, `Member not found or removed (${classified.memberId})`)}
        >
          <Users size={12} aria-hidden="true" />
          <span>{removedLabel}</span>
        </span>
      );
    }
    if (ctx.onOpenMemberSettings) {
      return (
        <InsideLinkContext.Provider value={true}>
          <button
            type="button"
            className="md-topic-ref"
            title={ctx.L(`打开成员设置（${classified.memberId}）`, `Open member settings (${classified.memberId})`)}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              ctx.onOpenMemberSettings?.(classified.memberId);
            }}
          >
            <Users size={12} aria-hidden="true" />
            <span>{label}</span>
          </button>
        </InsideLinkContext.Provider>
      );
    }
    return <span>{label}</span>;
  }
  if (classified.kind === "file") {
    if (ctx.untrusted) return <span>{children}</span>;
    if (ctx.onOpenFile && ctx.topicId) {
      return renderFileLinkNode(
        { href, children, title, mergedClass, mediaOnly, rawFileRef: classified.fileRef, rest },
        ctx,
      );
    }
  }
  if (classified.kind === "anchor") {
    if (!href || !href.trim()) {
      return <span>{children}</span>;
    }
    return (
      <InsideLinkContext.Provider value={true}>
        <a
          {...rest}
          href={href}
          className={mergedClass}
          title={title}
          onClick={(e) => {
            const target = findAnchorTargetInRoot(ctx.rootRef.current, href);
            if (target) {
              e.preventDefault();
              target.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }}
        >
          {children}
        </a>
      </InsideLinkContext.Provider>
    );
  }
  return (
    <InsideLinkContext.Provider value={true}>
      <a
        {...rest}
        href={href}
        className={mergedClass}
        title={
          title ||
          (href ? `${href}\n${ctx.L("右键更多操作", "Right-click for more")}` : undefined)
        }
        target="_blank"
        rel="noopener noreferrer"
        onContextMenu={(e) => {
          if (!href || !ctx.fileActions) return;
          ctx.fileActions.openLinkContextMenu(e, { url: href, label: extractText(children) });
        }}
      >
        {children}
      </a>
    </InsideLinkContext.Provider>
  );
}

export function renderSourceNode(
  { srcSet, ...rest }: SourceHTMLAttributes<HTMLSourceElement>,
  ctx: MarkdownRenderContext,
): ReactNode {
  const resolvedSrcSet = resolveImageSrcSet(
    srcSet,
    ctx.topicId,
    ctx.basePath,
    relayClient.isRemoteMode(),
    !ctx.untrusted,
  );
  if (!resolvedSrcSet) return null;
  return <source {...rest} srcSet={resolvedSrcSet} />;
}

export function renderVideoNode(
  { src, poster, controls, playsInline, className, ...rest }: VideoHTMLAttributes<HTMLVideoElement>,
  ctx: MarkdownRenderContext,
): ReactNode {
  const mediaOpts = { allowLocal: !ctx.untrusted };
  const resolvedSrc = src ? resolveMarkdownImageSrc(src, ctx.topicId, ctx.basePath, mediaOpts) : null;
  if (!resolvedSrc) return null;
  const resolvedPoster = poster
    ? resolveMarkdownImageSrc(poster, ctx.topicId, ctx.basePath, mediaOpts)?.url
    : undefined;
  return (
    <RelayVideo
      {...rest}
      src={resolvedSrc.url}
      poster={resolvedPoster}
      controls={controls}
      playsInline={playsInline}
      preload="metadata"
      className={className ? `md-video ${className}` : "md-video"}
    />
  );
}

export function renderImageNode(
  { src, alt, title, width, height, className, ...rest }: ImgHTMLAttributes<HTMLImageElement>,
  insideLink: boolean,
  ctx: MarkdownRenderContext,
): ReactNode {
  const resolved = resolveMarkdownImageSrc(src, ctx.topicId, ctx.basePath, {
    allowLocal: !ctx.untrusted,
  });
  if (!resolved) return null;
  const isRemoteImg = !resolved.localFileRef && /^https?:\/\//i.test(resolved.url);
  const openLightbox = () => {
    const payload: LightboxImageItem = {
      src: resolved.url,
      alt: alt ?? title,
      fileRef: resolved.localFileRef,
    };
    if (ctx.onOpenLightbox) ctx.onOpenLightbox(payload);
    else ctx.setLightboxImg(payload);
  };
  const imgClass = ["md-img", insideLink ? "is-linked" : "", className].filter(Boolean).join(" ");
  return (
    <RelayImage
      {...rest}
      src={appendImageWidthParam(resolved.url, 1280)}
      alt={alt ?? ""}
      width={width}
      height={height}
      title={
        title ||
        (!insideLink && (resolved.localFileRef || isRemoteImg)
          ? ctx.L("放大查看（右键更多操作）", "Zoom in (right-click for more)")
          : undefined)
      }
      loading="lazy"
      className={imgClass}
      onClick={insideLink ? undefined : openLightbox}
      onContextMenu={(e) => {
        if (resolved.localFileRef) {
          ctx.fileActions?.openContextMenu(e, {
            fileRef: resolved.localFileRef,
            label: alt || title || parseLocalFileRef(resolved.localFileRef).basename,
            imageSrc: resolved.url,
            onOpenLightbox: openLightbox,
          });
        } else if (isRemoteImg) {
          ctx.fileActions?.openLinkContextMenu(e, {
            url: resolved.url,
            label: alt || title,
            imageSrc: resolved.url,
            onOpenLightbox: openLightbox,
          });
        }
      }}
    />
  );
}
