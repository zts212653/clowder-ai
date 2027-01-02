import React, {
  Children,
  Suspense,
  createContext,
  isValidElement,
  lazy,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Agent, Work } from "../../lib/api";
import { buildMentionAliasTable } from "../../lib/composerHighlight";
import { markdownUrlTransform, rehypeNormalizeLocalFileHrefs } from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import type { LightboxImageItem } from "../../lib/topicImages";
import { extractReferencedTopicIdsFromText } from "../../lib/topicLink";
import { resolveStreamingMarkdownThrottleMs } from "../../lib/topicStreamBatcher";
import { useUIStyle } from "../../lib/uiStyle";
import { useFileActions } from "../../ui/FileContextMenu";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { useTopicLinkContext } from "../../ui/TopicLinkContext";
import { CodeBlock } from "./CodeBlock";
import { rehypeGithubHeadingSlugs } from "./githubCompat";

const ImageLightbox = lazy(() =>
  import("./FilePreviewModal").then((m) => ({ default: m.ImageLightbox })),
);
const HtmlVisualFrame = lazy(() =>
  import("./HtmlVisualFrame").then((m) => ({ default: m.HtmlVisualFrame })),
);
import {
  ALERT_ICONS,
  InsideLinkContext,
  decorateMentions,
  extractGitHubAlert,
  extractText,
  getAlertLabel,
  renderImageNode,
  renderInlineCodeNode,
  renderLinkNode,
  renderSourceNode,
  renderVideoNode,
  type MarkdownRenderContext,
} from "./markdownDecorators";
import { REMARK_PLUGINS } from "./markdownPlugins";
import { isTrailingUnclosedFence, preprocessMarkdown } from "./preprocess";
import { TableBlock } from "./TableBlock";

export interface MarkdownContentProps {
  content: string;
  topicId?: string;
  basePath?: string;
  agents?: Agent[];
  works?: readonly Work[];
  streaming?: boolean;
  compact?: boolean;
  disableMentions?: boolean;
  /** External/untrusted content (friends, groups, remote events): render safe Markdown without local host links, local media, or HTML preview iframes. */
  untrusted?: boolean;
  onOpenFile?: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  onOpenLightbox?: (img: LightboxImageItem) => void;
}

// Allow safe rich HTML elements (details/summary/kbd/mark/sub/sup/task checkbox/video) and math classes
// before rehype-katex transforms math nodes into KaTeX DOM.
// `clobberPrefix: ""` prevents double-prefixing GFM footnote IDs (`user-content-user-content-fn-*`)
// since remark-rehype already prefixes footnote IDs and anchor lookups are scoped to `.md-root`.
const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: "",
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "details",
    "summary",
    "kbd",
    "mark",
    "sub",
    "sup",
    "ins",
    "del",
    "video",
  ],
  protocols: {
    ...defaultSchema.protocols,
    href: [
      "http", "https", "mailto", "file", "clowder",
      // Only ArkWeb has the validated dialer action. Keep other targets unchanged.
      ...(typeof window !== "undefined" && window.location?.origin === "https://clowder.localhost" ? ["tel"] : []),
    ],
    src: ["http", "https", "file", "data"],
    poster: ["http", "https", "file", "data"],
  },
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ["className", /^(language-.+|math-inline|math-display)$/],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ["className", /^(math|math-inline|math-display)$/],
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ["className", /^(math|math-inline|math-display)$/],
    ],
    details: ["open"],
    input: ["type", "checked", "disabled"],
    video: [
      "src",
      "poster",
      "controls",
      "loop",
      "muted",
      "playsInline",
      "preload",
      "width",
      "height",
    ],
  },
};

type RehypePlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
type RehypePluginEntry = RehypePlugins[number];

const REHYPE_PLUGINS_PLAIN: RehypePlugins = [
  rehypeNormalizeLocalFileHrefs,
  [rehypeSanitize, sanitizeSchema],
  rehypeGithubHeadingSlugs,
];

let rehypeRawEntry: RehypePluginEntry | null = null;
let rehypeRawPromise: Promise<RehypePluginEntry | null> | null = null;
let rehypeKatexEntry: RehypePluginEntry | null = null;
let katexLoadPromise: Promise<RehypePluginEntry | null> | null = null;
const rehypeComboCache = new Map<string, RehypePlugins>();

function getCachedRehypePlugins(wantHtml: boolean, wantMath: boolean): RehypePlugins {
  const raw = wantHtml ? rehypeRawEntry : null;
  const katex = wantMath ? rehypeKatexEntry : null;
  if (!raw && !katex) return REHYPE_PLUGINS_PLAIN;
  const key = `${raw ? 1 : 0}:${katex ? 1 : 0}`;
  let list = rehypeComboCache.get(key);
  if (!list) {
    list = [
      ...(raw ? [raw] : []),
      ...REHYPE_PLUGINS_PLAIN,
      ...(katex ? [katex] : []),
    ];
    rehypeComboCache.set(key, list);
  }
  return list;
}

function loadRehypeRawPlugin(): Promise<RehypePluginEntry | null> {
  if (rehypeRawEntry) return Promise.resolve(rehypeRawEntry);
  if (!rehypeRawPromise) {
    rehypeRawPromise = import("rehype-raw")
      .then((mod) => {
        rehypeRawEntry = mod.default;
        return rehypeRawEntry;
      })
      .catch(() => {
        rehypeRawPromise = null;
        return null;
      });
  }
  return rehypeRawPromise;
}

function loadKatexPlugin(): Promise<RehypePluginEntry | null> {
  if (rehypeKatexEntry) return Promise.resolve(rehypeKatexEntry);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import("rehype-katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([mod]) => {
        rehypeKatexEntry = [mod.default, { throwOnError: false, strict: false }];
        return rehypeKatexEntry;
      })
      .catch(() => {
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}

interface SegmentStreamState {
  unclosedFence: boolean;
  trimmedLength: number;
}

const DEFAULT_SEGMENT_STREAM: SegmentStreamState = {
  unclosedFence: false,
  trimmedLength: 0,
};

const SegmentStreamContext = createContext<SegmentStreamState>(DEFAULT_SEGMENT_STREAM);

function createMarkdownComponents(
  ctxRef: MutableRefObject<MarkdownRenderContext>,
): Components {
  const MarkdownCode: NonNullable<Components["code"]> = function MarkdownCode({ node: _node, ...rest }) {
    const insideLink = useContext(InsideLinkContext);
    return renderInlineCodeNode(rest, insideLink, ctxRef.current);
  };
  const MarkdownImage: NonNullable<Components["img"]> = function MarkdownImage({
    node: _node, src, alt, title, width, height, className, ...rest
  }) {
    const insideLink = useContext(InsideLinkContext);
    return renderImageNode(
      { src, alt, title, width, height, className, ...rest },
      insideLink,
      ctxRef.current,
    );
  };
  const MarkdownStrong: NonNullable<Components["strong"]> = function MarkdownStrong({
    node: _node,
    children,
    ...rest
  }) {
    const insideLink = useContext(InsideLinkContext);
    return <strong {...rest}>{decorateMentions(children, ctxRef.current, insideLink)}</strong>;
  };
  const MarkdownEm: NonNullable<Components["em"]> = function MarkdownEm({
    node: _node,
    children,
    ...rest
  }) {
    const insideLink = useContext(InsideLinkContext);
    return <em {...rest}>{decorateMentions(children, ctxRef.current, insideLink)}</em>;
  };
  const MarkdownDel: NonNullable<Components["del"]> = function MarkdownDel({
    node: _node,
    children,
    ...rest
  }) {
    const insideLink = useContext(InsideLinkContext);
    return <del {...rest}>{decorateMentions(children, ctxRef.current, insideLink)}</del>;
  };
  const MarkdownPre: NonNullable<Components["pre"]> = function MarkdownPre({ node, children }) {
    const ctx = ctxRef.current;
    const segStream = useContext(SegmentStreamContext);
    const child = Children.toArray(children)[0];
    if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
      const cls = child.props.className ?? "";
      if (!cls.includes("math-display")) {
        const isTrailing = isTrailingUnclosedFence(
          node?.position?.end?.offset,
          segStream.trimmedLength,
          segStream.unclosedFence,
        );
        return (
          <CodeBlock
            className={cls}
            code={extractText(child.props.children)}
            topicId={ctx.topicId}
            streaming={ctx.streaming && isTrailing}
            disableHtmlPreview={ctx.untrusted}
            onFillComposer={ctx.onFillComposer}
            onSendPrompt={ctx.onSendPrompt}
          />
        );
      }
    }
    return <pre className="md-code-pre">{children}</pre>;
  };
  return {
    pre: MarkdownPre,
    code: MarkdownCode,
    p({ node: _node, children, ...rest }) {
      return <p {...rest}>{decorateMentions(children, ctxRef.current)}</p>;
    },
    li({ node: _node, children, ...rest }) {
      return <li {...rest}>{decorateMentions(children, ctxRef.current)}</li>;
    },
    td({ node: _node, children, ...rest }) {
      return <td {...rest}>{decorateMentions(children, ctxRef.current)}</td>;
    },
    th({ node: _node, children, ...rest }) {
      return <th {...rest}>{decorateMentions(children, ctxRef.current)}</th>;
    },
    h1({ node: _node, children, ...rest }) {
      return <h1 {...rest}>{decorateMentions(children, ctxRef.current)}</h1>;
    },
    h2({ node: _node, children, ...rest }) {
      return <h2 {...rest}>{decorateMentions(children, ctxRef.current)}</h2>;
    },
    h3({ node: _node, children, ...rest }) {
      return <h3 {...rest}>{decorateMentions(children, ctxRef.current)}</h3>;
    },
    h4({ node: _node, children, ...rest }) {
      return <h4 {...rest}>{decorateMentions(children, ctxRef.current)}</h4>;
    },
    h5({ node: _node, children, ...rest }) {
      return <h5 {...rest}>{decorateMentions(children, ctxRef.current)}</h5>;
    },
    h6({ node: _node, children, ...rest }) {
      return <h6 {...rest}>{decorateMentions(children, ctxRef.current)}</h6>;
    },
    strong: MarkdownStrong,
    em: MarkdownEm,
    del: MarkdownDel,
    blockquote({ node: _node, children, ...rest }) {
      const alert = extractGitHubAlert(children);
      if (alert) {
        const Icon = ALERT_ICONS[alert.kind];
        return (
          <div className={`md-alert is-${alert.kind}`} data-alert-kind={alert.kind}>
            <div className="md-alert-title">
              <Icon size={13.5} />
              <span>{getAlertLabel(alert.kind, ctxRef.current.L)}</span>
            </div>
            <div className="md-alert-body">{alert.body}</div>
          </div>
        );
      }
      return <blockquote {...rest}>{children}</blockquote>;
    },
    table({ children }) {
      return <TableBlock>{children}</TableBlock>;
    },
    a(props) {
      return renderLinkNode(props, ctxRef.current);
    },
    source({ node: _node, ...rest }) {
      return renderSourceNode(rest, ctxRef.current);
    },
    video({ node: _node, ...rest }) {
      return renderVideoNode(rest, ctxRef.current);
    },
    img: MarkdownImage,
  };
}

function MarkdownFrontmatterBlock({
  entries,
}: {
  entries: Array<{ key: string; value: string }>;
}) {
  const { L } = useI18n();
  const previewPairs = entries
    .filter((e) => e.value && !e.value.includes("\n"))
    .slice(0, 2)
    .map((e) => `${e.key}: ${e.value.length > 36 ? `${e.value.slice(0, 35)}…` : e.value}`)
    .join(" · ");
  return (
    <details className="md-frontmatter">
      <summary className="md-frontmatter-summary">
        <span className="md-frontmatter-badge">
          {L(`属性 · ${entries.length}`, `Properties · ${entries.length}`)}
        </span>
        {previewPairs && <span className="md-frontmatter-preview">{previewPairs}</span>}
      </summary>
      <dl className="md-frontmatter-list">
        {entries.map((e, ei) => (
          <div key={`${e.key}-${ei}`} className="md-frontmatter-row">
            <dt>{e.key}</dt>
            <dd>{e.value || "—"}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function useMarkdownRenderContext({
  content,
  topicId,
  basePath,
  agents,
  works,
  streaming,
  disableMentions,
  untrusted,
  onOpenFile,
  onOpenWork,
  onFillComposer,
  onSendPrompt,
  onOpenLightbox,
  setLightboxImg,
  rootRef,
}: MarkdownContentProps & {
  streaming: boolean;
  disableMentions: boolean;
  untrusted: boolean;
  setLightboxImg: React.Dispatch<React.SetStateAction<LightboxImageItem | null>>;
  rootRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { L, isEn, resolvedLocale } = useI18n();
  const fileActions = useFileActions();
  const topicLinkCtx = useTopicLinkContext();
  const { presets } = useUIStyle();

  const mentionAliasTable = useMemo(
    () => buildMentionAliasTable(agents ?? [], presets, { includeUnavailable: true }),
    [agents, presets],
  );
  const worksBySlug = useMemo(() => {
    const map = new Map<string, Work>();
    for (const w of works ?? []) {
      if (w.slug) map.set(w.slug, w);
    }
    return map;
  }, [works]);

  useEffect(() => {
    if (untrusted) return;
    const ensure = topicLinkCtx.onEnsureTopicTitles;
    if (!ensure || !content) return;
    const ids = extractReferencedTopicIdsFromText(content);
    const missing = ids.filter((id) => !topicLinkCtx.topicTitles.has(id));
    if (missing.length > 0) ensure(missing);
  }, [untrusted, content, topicLinkCtx.topicTitles, topicLinkCtx.onEnsureTopicTitles]);

  const currentCtx: MarkdownRenderContext = {
    topicId: untrusted ? undefined : topicId,
    basePath: untrusted ? undefined : basePath,
    streaming,
    disableMentions,
    untrusted,
    isEn,
    L,
    mentionAliasTable,
    worksBySlug,
    topicTitles: topicLinkCtx.topicTitles,
    onSelectTopic: untrusted ? undefined : topicLinkCtx.onSelectTopic,
    loopTitles: topicLinkCtx.loopTitles,
    onSelectLoop: untrusted ? undefined : topicLinkCtx.onSelectLoop,
    onOpenMemberSettings: untrusted ? undefined : topicLinkCtx.onOpenMemberSettings,
    knownMemberIds: topicLinkCtx.knownMemberIds,
    onOpenFile: untrusted ? undefined : onOpenFile,
    onOpenWork: untrusted ? undefined : onOpenWork,
    onFillComposer: untrusted ? undefined : onFillComposer,
    onSendPrompt: untrusted ? undefined : onSendPrompt,
    fileActions,
    onOpenLightbox,
    setLightboxImg,
    rootRef,
  };
  const ctxRef = useRef<MarkdownRenderContext>(currentCtx);
  ctxRef.current = currentCtx;

  const renderContextToken = useMemo(
    () => ({}),
    [
      topicId,
      basePath,
      streaming,
      disableMentions,
      untrusted,
      resolvedLocale,
      mentionAliasTable,
      worksBySlug,
      topicLinkCtx.topicTitles,
      topicLinkCtx.loopTitles,
      topicLinkCtx.knownMemberIds,
    ],
  );

  const components = useMemo(() => createMarkdownComponents(ctxRef), [resolvedLocale]);

  return { components, renderContextToken };
}

const MemoizedMarkdownSegment = memo(function MarkdownSegment({
  text,
  unclosedFence,
  components,
  rehypePlugins,
  renderContextToken: _renderContextToken,
}: {
  text: string;
  unclosedFence: boolean;
  components: Components;
  rehypePlugins: RehypePlugins;
  renderContextToken: object;
}) {
  const segmentStream = useMemo<SegmentStreamState>(
    () =>
      unclosedFence
        ? { unclosedFence: true, trimmedLength: text.trimEnd().length }
        : DEFAULT_SEGMENT_STREAM,
    [unclosedFence, text],
  );
  return (
    <SegmentStreamContext.Provider value={segmentStream}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        urlTransform={markdownUrlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </SegmentStreamContext.Provider>
  );
});

function useThrottledStreamingContent(content: string, streaming: boolean): string {
  // `null` means pass-through mode so short or completed replies never trigger a duplicate render.
  const [throttledContent, setThrottledContent] = useState<string | null>(null);
  const latestRef = useRef(content);
  const renderedRef = useRef(content);
  const lastCommitAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  latestRef.current = content;

  const delayMs = streaming ? resolveStreamingMarkdownThrottleMs(content.length) : 0;
  const passThrough = !streaming || delayMs === 0 || renderedRef.current.length === 0;
  const activeContent = passThrough ? content : (throttledContent ?? renderedRef.current);

  if (passThrough) {
    renderedRef.current = content;
  }

  useEffect(() => {
    if (passThrough) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastCommitAtRef.current = performance.now();
      setThrottledContent((prev) => (prev === null ? null : null));
      return;
    }

    if (content === renderedRef.current) return;

    const elapsed = performance.now() - lastCommitAtRef.current;
    if (elapsed >= delayMs) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      renderedRef.current = content;
      lastCommitAtRef.current = performance.now();
      setThrottledContent((prev) => (prev === content ? prev : content));
      return;
    }

    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const latest = latestRef.current;
        renderedRef.current = latest;
        lastCommitAtRef.current = performance.now();
        setThrottledContent((prev) => (prev === latest ? prev : latest));
      }, Math.max(1, Math.ceil(delayMs - elapsed)));
    }
  }, [content, delayMs, passThrough]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return activeContent;
}

function MarkdownContentInner(props: MarkdownContentProps) {
  const {
    content,
    topicId,
    streaming = false,
    compact = false,
    disableMentions = false,
    untrusted = false,
    onOpenFile,
    onFillComposer,
    onSendPrompt,
  } = props;
  const [lightboxImg, setLightboxImg] = useState<LightboxImageItem | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const renderContent = useThrottledStreamingContent(content, streaming);
  const preprocessed = useMemo(
    () => preprocessMarkdown(renderContent, streaming, { disableVisuals: untrusted }),
    [renderContent, streaming, untrusted],
  );
  const needsKatex = preprocessed.hasMath;
  const needsHtml = preprocessed.hasHtml;
  const [rawReady, setRawReady] = useState<boolean>(() => Boolean(rehypeRawEntry));
  const [katexReady, setKatexReady] = useState<boolean>(() => Boolean(rehypeKatexEntry));
  useEffect(() => {
    if (!needsHtml || rawReady) return;
    let active = true;
    void loadRehypeRawPlugin().then((loaded) => {
      if (active && loaded) setRawReady(true);
    });
    return () => {
      active = false;
    };
  }, [needsHtml, rawReady]);
  useEffect(() => {
    if (!needsKatex || katexReady) return;
    let active = true;
    void loadKatexPlugin().then((loaded) => {
      if (active && loaded) setKatexReady(true);
    });
    return () => {
      active = false;
    };
  }, [needsKatex, katexReady]);
  const activeRehypePlugins = getCachedRehypePlugins(needsHtml && rawReady, needsKatex && katexReady);
  const { components, renderContextToken } = useMarkdownRenderContext({
    ...props,
    content: renderContent,
    streaming,
    disableMentions,
    untrusted,
    setLightboxImg,
    rootRef,
  });

  if (preprocessed.segments.length === 0) return null;

  return (
    <div ref={rootRef} className={`md-root${compact ? " is-compact" : ""}`}>
      {preprocessed.segments.map((seg, idx) => {
        if (seg.kind === "frontmatter") {
          return <MarkdownFrontmatterBlock key={`fm-${idx}`} entries={seg.entries} />;
        }
        if (seg.kind === "visual") {
          return (
            <Suspense key={`vis-${idx}-${seg.file}`} fallback={null}>
              <HtmlVisualFrame
                file={seg.file}
                title={seg.title}
                topicId={topicId}
                streaming={streaming}
                onFillComposer={onFillComposer}
                onSendPrompt={onSendPrompt}
              />
            </Suspense>
          );
        }
        return (
          <MemoizedMarkdownSegment
            key={`md-${idx}`}
            text={seg.text}
            unclosedFence={Boolean(seg.unclosedFence)}
            components={components}
            rehypePlugins={activeRehypePlugins}
            renderContextToken={renderContextToken}
          />
        );
      })}

      {lightboxImg && (
        <Suspense fallback={null}>
          <ImageLightbox
            src={lightboxImg.src}
            alt={lightboxImg.alt}
            fileRef={lightboxImg.fileRef}
            onOpenFile={untrusted ? undefined : onOpenFile}
            onClose={() => setLightboxImg(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

export const MarkdownContent = memo(MarkdownContentInner);
