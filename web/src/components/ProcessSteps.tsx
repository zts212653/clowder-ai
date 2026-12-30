import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  Copy,
  Eye,
  Globe,
  Minimize2,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { type Agent, type Message, type ToolEvent, type ToolImage } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { formatStepDuration } from "../lib/messageTimeline";
import {
  buildLivePreviewText,
  buildProcessTimeline,
  formatInputPayload,
  summarizeProcessTimeline,
  tryParseUnifiedDiff,
  type DiffLine,
  type ProcessItem,
  type ToolCategory,
} from "../lib/processStepsModel";
import { useFileActions } from "../ui/FileContextMenu";
import { MarkdownContent } from "./markdown/MarkdownContent";
import {
  collectProcessGroupImages,
  resolveHydratedBlockEvents,
  ToolImageGrid,
  useHydratedMessageSteps,
} from "./ProcessStepsParts";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import { LiveElapsed } from "../ui/LiveElapsed";
import "../styles/process-steps.css";

export { buildProcessTimeline, summarizeProcessTimeline };
export type { DiffLine, ProcessItem, ToolCategory };

type IOTab = "input" | "output" | "all";
const MAX_INLINE_CHARS = 24000;

function formatDuration(ms?: number): string {
  return formatStepDuration(ms);
}

function StepIcon({ item }: { item: ProcessItem }) {
  if (item.kind === "thinking") return <Brain size={14} />;
  switch (item.category) {
    case "shell":
      return <Terminal size={14} />;
    case "read":
      return <Eye size={14} />;
    case "edit":
      return <Pencil size={14} />;
    case "search":
      return <Search size={14} />;
    case "web":
      return <Globe size={14} />;
    case "subagent":
      return <Bot size={14} />;
    case "compaction":
      return <Minimize2 size={14} />;
    default:
      return <Wrench size={14} />;
  }
}

function CopyTextButton({ text }: { text: string }) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <button
      type="button"
      className={`ps-copy-btn${copied ? " is-copied" : ""}`}
      onClick={handleCopy}
      aria-label={copied ? L("已复制", "Copied") : L("复制", "Copy")}
    >
      {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
      <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
    </button>
  );
}

function TruncatedPre({ text, className }: { text: string; className?: string }) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const needsTrunc = !expanded && text.length > MAX_INLINE_CHARS;
  const shown = needsTrunc ? text.slice(0, MAX_INLINE_CHARS) : text;
  return (
    <>
      <pre className={`ps-pre${className ? ` ${className}` : ""}`}>{shown}</pre>
      {needsTrunc && (
        <button type="button" className="ps-trunc-btn" onClick={() => setExpanded(true)}>
          {L(
            `展开剩余 ${(text.length - MAX_INLINE_CHARS).toLocaleString()} 字符`,
            `Show remaining ${(text.length - MAX_INLINE_CHARS).toLocaleString()} chars`,
          )}
        </button>
      )}
    </>
  );
}

function ProcessStepStatusBadge({
  item,
  silentHint,
}: {
  item: ProcessItem;
  silentHint?: string;
}) {
  const { L } = useI18n();
  if (item.kind === "tool" && item.status === "running") {
    return (
      <span className="ps-status-run">
        <WorkingIndicator size={11} />
        <span>{L("执行中", "Running")}</span>
        {silentHint && <span className="ps-status-silent">· {silentHint}</span>}
      </span>
    );
  }
  if (item.kind === "tool" && item.status === "error") {
    return (
      <span className="ps-status-err">
        {typeof item.exitCode === "number" ? `exit ${item.exitCode}` : L("出错", "Error")}
      </span>
    );
  }
  if (((item.kind === "tool" && item.status === "ok") || item.kind === "thinking") && Boolean(item.durationMs)) {
    return <span className="ps-status-ok">{formatDuration(item.durationMs)}</span>;
  }
  return null;
}

function ProcessStepSubtabs({
  activeTab,
  outputTabLabel,
  onPickTab,
}: {
  activeTab: IOTab;
  outputTabLabel: string;
  onPickTab: (next: IOTab) => void;
}) {
  const { L } = useI18n();
  const tabs = [
    ["input", L("输入", "Input")],
    ["output", outputTabLabel],
    ["all", L("全部", "All")],
  ] as const;
  return (
    <div className="ps-subtabs" role="tablist" aria-label={L("输入输出切换", "Switch input/output view")}>
      {tabs.map(([key, label]) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={activeTab === key}
          className={`ps-subtab${activeTab === key ? " is-active" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            onPickTab(key);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function ProcessStepHeader({
  item,
  isOpen,
  onToggle,
  activeTab,
  outputTabLabel,
  silentHint,
  onPickTab,
}: {
  item: ProcessItem;
  isOpen: boolean;
  onToggle: () => void;
  activeTab: IOTab;
  outputTabLabel: string;
  silentHint?: string;
  onPickTab: (next: IOTab) => void;
}) {
  const { L } = useI18n();
  const iconStatusCls =
    item.kind === "tool"
      ? item.status === "error"
        ? " is-error"
        : item.status === "running"
          ? " is-running"
          : ""
      : item.running
        ? " is-running"
        : "";
  const targetPreview =
    item.kind === "thinking"
      ? isOpen
        ? ""
        : item.text.replace(/\s+/g, " ").trim()
      : item.target.trim() === item.verb.trim()
        ? ""
        : item.target;
  const triggerTitle =
    item.kind === "tool"
      ? (targetPreview ? `${item.verb} ${targetPreview}` : item.verb).slice(0, 500)
      : undefined;

  return (
    <div className="ps-row-head">
      <button
        type="button"
        className="ps-row-trigger"
        aria-expanded={isOpen}
        title={triggerTitle}
        onClick={onToggle}
      >
        <span className={`ps-row-icon${iconStatusCls}`}>
          <StepIcon item={item} />
        </span>
        <span className="ps-verb">{item.kind === "thinking" ? "Thinking" : item.verb}</span>
        {targetPreview && (
          <span className={`ps-target${item.kind === "thinking" ? " is-prose" : ""}`}>
            {targetPreview}
          </span>
        )}
      </button>

      <div className="ps-row-right">
        {isOpen && item.kind === "tool" && (
          <ProcessStepSubtabs
            activeTab={activeTab}
            outputTabLabel={outputTabLabel}
            onPickTab={onPickTab}
          />
        )}
        <ProcessStepStatusBadge item={item} silentHint={silentHint} />
        <button
          type="button"
          className="ps-chev-btn"
          aria-expanded={isOpen}
          aria-label={isOpen ? L("收起步骤", "Collapse step") : L("展开步骤", "Expand step")}
          onClick={onToggle}
        >
          <ChevronRight size={12} className={`ps-chev${isOpen ? " is-open" : ""}`} />
        </button>
      </div>
    </div>
  );
}

function ProcessStepInputSection({
  formattedInput,
  hasInput,
  onOpenFile,
}: {
  formattedInput: ReturnType<typeof formatInputPayload>;
  hasInput: boolean;
  onOpenFile: (path: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  return (
    <div className="ps-io-section">
      <div className="ps-io-head">
        <span>{formattedInput.label}</span>
        {hasInput && <CopyTextButton text={formattedInput.text} />}
      </div>
      {!hasInput ? (
        <div className="ps-empty">{L("无输入参数", "No input")}</div>
      ) : formattedInput.diff ? (
        <>
          {formattedInput.diffPath && (
            <button
              type="button"
              className="ps-diff-meta"
              title={L(
                `点击打开 ${formattedInput.diffPath}（右键更多操作）`,
                `Click to open ${formattedInput.diffPath} (right-click for more)`,
              )}
              onClick={() => onOpenFile(formattedInput.diffPath!)}
              onContextMenu={(e) => {
                fileActions?.openContextMenu(e, { fileRef: formattedInput.diffPath! });
              }}
            >
              {formattedInput.diffPath}
            </button>
          )}
          <div className="ps-diff">
            {formattedInput.diff.map((line, idx) => (
              <div className={`ps-diff-line is-${line.kind}`} key={idx}>
                {line.text}
              </div>
            ))}
          </div>
        </>
      ) : (
        <TruncatedPre
          text={formattedInput.text}
          className={formattedInput.isCmd ? "is-cmd" : ""}
        />
      )}
    </div>
  );
}

function ProcessStepOutputSection({
  item,
  itemImages,
  hasTextOutput,
  hasOutput,
  outputDiff,
  onOpenLightbox,
}: {
  item: Extract<ProcessItem, { kind: "tool" }>;
  itemImages: ToolImage[];
  hasTextOutput: boolean;
  hasOutput: boolean;
  outputDiff: DiffLine[] | null;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ps-io-section">
      <div className="ps-io-head">
        <span>
          {outputDiff
            ? L("变更 Diff", "Diff")
            : item.status === "error"
              ? L("输出（含错误）", "Output (error)")
              : item.status === "running" && hasTextOutput
                ? L("实时输出（最新尾部）", "Live output (tail)")
                : L("输出", "Output")}
        </span>
        {hasTextOutput && <CopyTextButton text={item.rawOutput} />}
      </div>
      {!hasOutput ? (
        <div className="ps-empty">
          {item.status === "running"
            ? L("正在等待工具返回…", "Waiting for tool output…")
            : L("暂无输出记录", "No output")}
        </div>
      ) : (
        <>
          {itemImages.length > 0 && (
            <ToolImageGrid images={itemImages} compact onOpenLightbox={onOpenLightbox} />
          )}
          {hasTextOutput &&
            (outputDiff ? (
              <div className="ps-diff">
                {outputDiff.map((line, idx) => (
                  <div className={`ps-diff-line is-${line.kind}`} key={idx}>
                    {line.text}
                  </div>
                ))}
              </div>
            ) : (
              <TruncatedPre
                text={item.rawOutput}
                className={item.status === "error" ? "is-err" : ""}
              />
            ))}
        </>
      )}
    </div>
  );
}

interface ProcessStepRowProps {
  item: ProcessItem;
  isOpen: boolean;
  onToggle: () => void;
  topicId: string;
  agents: Agent[];
  silentHint?: string;
  onOpenFile: (path: string) => void;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}

/**
 * Single unified component for BOTH collapsed and expanded step states.
 * The header row geometry never switches DOM shape, preventing layout shift on toggle.
 */
function ProcessStepRow({
  item,
  isOpen,
  onToggle,
  topicId,
  agents,
  silentHint,
  onOpenFile,
  onOpenLightbox,
}: ProcessStepRowProps) {
  const { L, resolvedLocale } = useI18n();
  const hasInput = item.kind === "tool" && item.rawInput.trim().length > 0;
  const itemImages = item.kind === "tool" && item.images ? item.images : [];
  const hasTextOutput = item.kind === "tool" && item.rawOutput.trim().length > 0;
  const hasOutput = hasTextOutput || itemImages.length > 0;
  const defaultTab: IOTab =
    hasInput && itemImages.length === 0 ? "input" : hasOutput ? "output" : "input";
  const [tab, setTab] = useState<IOTab>(defaultTab);
  const [tabTouched, setTabTouched] = useState(false);

  const formattedInput = useMemo(
    () => (item.kind === "tool" ? formatInputPayload(item.category, item.rawInput, resolvedLocale) : null),
    [item, resolvedLocale],
  );
  const outputDiff = useMemo(
    () => (item.kind === "tool" ? tryParseUnifiedDiff(item.rawOutput) : null),
    [item],
  );

  const outputTabLabel = outputDiff ? "Diff" : L("输出", "Output");
  const activeTab: IOTab =
    !tabTouched && item.kind === "tool" && item.status === "running" && hasTextOutput ? "all" : tab;
  const showInput = activeTab === "input" || activeTab === "all";
  const showOutput = activeTab === "output" || activeTab === "all";

  return (
    <div className={`ps-node${isOpen ? " is-open" : ""}`}>
      <ProcessStepHeader
        item={item}
        isOpen={isOpen}
        onToggle={onToggle}
        activeTab={activeTab}
        outputTabLabel={outputTabLabel}
        silentHint={silentHint}
        onPickTab={(next) => {
          setTabTouched(true);
          setTab(next);
        }}
      />

      {isOpen && (
        <div className="ps-body">
          {item.kind === "thinking" ? (
            <div className="ps-think-body">
              <MarkdownContent
                content={item.text}
                topicId={topicId}
                agents={agents}
                streaming={item.running}
                compact
                onOpenFile={onOpenFile}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          ) : (
            <>
              {showInput && formattedInput && (
                <ProcessStepInputSection
                  formattedInput={formattedInput}
                  hasInput={hasInput}
                  onOpenFile={onOpenFile}
                />
              )}
              {showOutput && (
                <ProcessStepOutputSection
                  item={item}
                  itemImages={itemImages}
                  hasTextOutput={hasTextOutput}
                  hasOutput={hasOutput}
                  outputDiff={outputDiff}
                  onOpenLightbox={onOpenLightbox}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface ProcessStepsProps {
  message: Message;
  topicId: string;
  agents: Agent[];
  blockId?: string;
  drawerModelLine?: string;
  onOpenFile: (path: string) => void;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
  eventsOverride?: ToolEvent[];
  includeLegacyThinking?: boolean;
  streamingOverride?: boolean;
  hasBodyAfter?: boolean;
  showFooterMeta?: boolean;
  elapsedMs?: number;
  liveStartMs?: number | null;
  silentHint?: string;
}

function ProcessStepsDrawerList({
  items,
  expandedSteps,
  onToggleStep,
  topicId,
  agents,
  summaryLive,
  runningToolId,
  silentHint,
  showFooterMeta,
  drawerModelLine,
  message,
  onOpenFile,
  onOpenLightbox,
}: {
  items: ProcessItem[];
  expandedSteps: Record<string, boolean>;
  onToggleStep: (id: string) => void;
  topicId: string;
  agents: Agent[];
  summaryLive: boolean;
  runningToolId: string | null;
  silentHint?: string;
  showFooterMeta: boolean;
  drawerModelLine?: string;
  message: Message;
  onOpenFile: (path: string) => void;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const inTok = message.usage?.inputTokens ?? 0;
  const outTok = message.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(message.usage && (inTok || outTok));

  return (
    <div className="ps-list">
      {items.map((item) => (
        <ProcessStepRow
          key={item.id}
          item={item}
          isOpen={Boolean(expandedSteps[item.id])}
          onToggle={() => onToggleStep(item.id)}
          topicId={topicId}
          agents={agents}
          silentHint={summaryLive && runningToolId === item.id ? silentHint : undefined}
          onOpenFile={onOpenFile}
          onOpenLightbox={onOpenLightbox}
        />
      ))}
      {showFooterMeta && (drawerModelLine || hasUsage) && (
        <div className="ps-footer-meta">
          {drawerModelLine && <span>{drawerModelLine}</span>}
          {drawerModelLine && hasUsage && <span aria-hidden="true">·</span>}
          {hasUsage && (
            <span>
              {L(
                `输入 ${inTok.toLocaleString()} / 输出 ${outTok.toLocaleString()} tokens`,
                `In ${inTok.toLocaleString()} / Out ${outTok.toLocaleString()} tokens`,
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export const ProcessSteps = memo(function ProcessSteps({
  message,
  topicId,
  agents,
  blockId,
  drawerModelLine,
  onOpenFile,
  onOpenLightbox,
  eventsOverride,
  includeLegacyThinking = true,
  streamingOverride,
  hasBodyAfter,
  showFooterMeta = true,
  elapsedMs,
  liveStartMs,
  silentHint,
}: ProcessStepsProps) {
  const { L, resolvedLocale } = useI18n();
  const [groupOpen, setGroupOpen] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  const effectiveStatus =
    streamingOverride !== undefined ? (streamingOverride ? "streaming" : "complete") : message.status;
  const isStreaming = effectiveStatus === "streaming";
  const needsHydration = Boolean(message.toolEventsSlimmed && !isStreaming);
  const hydrated = useHydratedMessageSteps(topicId, message, needsHydration, groupOpen);

  const resolvedSource = useMemo(() => {
    if (hydrated.detail) {
      const resolved = resolveHydratedBlockEvents(message, hydrated.detail, blockId, eventsOverride);
      return {
        thinking: includeLegacyThinking ? resolved.thinking : undefined,
        toolEvents: resolved.toolEvents,
        status: effectiveStatus,
      };
    }
    return eventsOverride !== undefined
      ? {
          thinking: includeLegacyThinking ? message.thinking : undefined,
          toolEvents: eventsOverride,
          status: effectiveStatus,
        }
      : message;
  }, [blockId, effectiveStatus, eventsOverride, hydrated.detail, includeLegacyThinking, message]);

  const items = useMemo(
    () =>
      buildProcessTimeline(resolvedSource, resolvedLocale, {
        skipTargetSummary: !groupOpen && !isStreaming,
      }),
    [resolvedSource, resolvedLocale, groupOpen, isStreaming],
  );
  const groupImages = useMemo(() => collectProcessGroupImages(items), [items]);
  if (items.length === 0) return null;

  const summary = summarizeProcessTimeline(
    items,
    isStreaming,
    hasBodyAfter ?? message.content.trim().length > 0,
    elapsedMs,
    resolvedLocale,
  );
  let runningToolId: string | null = null;
  for (const item of items) {
    if (item.kind === "tool" && item.status === "running") runningToolId = item.id;
  }
  const fallbackStartMs = message.createdAt ? Date.parse(message.createdAt) : NaN;
  const resolvedLiveStartMs = liveStartMs ?? (Number.isFinite(fallbackStartMs) ? fallbackStartMs : null);
  const collapsedLiveTail = buildLivePreviewText(items, summary.live, groupOpen, resolvedLocale);

  return (
    <div className="ps-wrap">
      <button
        type="button"
        className={`ps-summary${summary.live ? " is-live" : ""}`}
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((v) => !v)}
      >
        <ChevronRight size={13} className={`ps-chev${groupOpen ? " is-open" : ""}`} />
        {summary.live && <WorkingIndicator size={11} />}
        <span className="ps-summary-text">{summary.text}</span>
        {summary.meta && <span className="ps-summary-meta">{summary.meta}</span>}
        {summary.live && silentHint && <span className="ps-summary-silent">{silentHint}</span>}
        {summary.live && (
          <LiveElapsed
            startMs={resolvedLiveStartMs}
            className="ps-summary-meta"
            prefix={summary.meta || silentHint ? "· " : undefined}
          />
        )}
      </button>

      {collapsedLiveTail && (
        <pre className="ps-live-tail" aria-label={L("工具实时输出预览", "Live tool output preview")}>
          {collapsedLiveTail}
        </pre>
      )}

      {groupImages.length > 0 && (
        <ToolImageGrid images={groupImages} onOpenLightbox={onOpenLightbox} />
      )}

      {groupOpen &&
        (needsHydration && !hydrated.detail ? (
          <div className="ps-list">
            {hydrated.error ? (
              <div className="ps-empty">
                <span>{L("步骤详情加载失败", "Failed to load step details")}</span>{" "}
                <button type="button" className="ps-trunc-btn" onClick={hydrated.retry}>
                  {L("重试", "Retry")}
                </button>
              </div>
            ) : (
              <div className="ps-empty">{L("正在加载步骤详情…", "Loading step details…")}</div>
            )}
          </div>
        ) : (
          <ProcessStepsDrawerList
            items={items}
            expandedSteps={expandedSteps}
            onToggleStep={(id) => setExpandedSteps((prev) => ({ ...prev, [id]: !prev[id] }))}
            topicId={topicId}
            agents={agents}
            summaryLive={summary.live}
            runningToolId={runningToolId}
            silentHint={silentHint}
            showFooterMeta={showFooterMeta}
            drawerModelLine={drawerModelLine}
            message={message}
            onOpenFile={onOpenFile}
            onOpenLightbox={onOpenLightbox}
          />
        ))}
    </div>
  );
});
