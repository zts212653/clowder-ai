import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { Agent, DetectedHarness, ModelOption } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { supportsFast } from "../../lib/memberDraft";
import { buildDefaultModelTooltip } from "../../lib/modelPickerTooltip";
import { dshRoute, formatEffortShort, resolveModelOption } from "../../lib/topicEffort";
import { getHarnessInfo } from "../../ui/AgentAvatar";
import {
  COLLAPSED_GROUP_LIMIT,
  MODEL_SEARCH_RENDER_LIMIT,
  ModelPickerFooter,
  ModelPickerList,
  ModelPickerTopBar,
  type ModelGroup,
  type NormalizedModelOption,
} from "./ModelPickerParts";
import "./ModelPickerPopover.css";

export { formatEffortShort };

const GROUP_PREFIX_MAP: Record<string, string> = {
  auto: "Routing Group",
  codex: "ChatGPT",
  devin: "Devin",
  grok: "Grok",
  deepseek: "DeepSeek",
  "opencode-go": "OpenCode Go",
  anthropic: "Anthropic",
  google: "Google",
};

const TRAILING_GROUP_SUFFIX_RE =
  /\s*·\s*(routing group|ChatGPT|Devin|Grok|DeepSeek|OpenCode Go)$/i;

export function resolveHarnessModelOptions(
  harness: DetectedHarness | undefined,
  adapter: string,
): ModelOption[] {
  if (harness?.modelOptions && harness.modelOptions.length > 0) {
    return harness.modelOptions;
  }
  const fallbackIds = harness?.models ?? getHarnessInfo(adapter).models;
  const fallbackEfforts = harness?.defaultEffortLevels;
  return fallbackIds.map((id) => ({
    id,
    label: id,
    effortLevels: fallbackEfforts,
  }));
}

function normalizeModelOption(adapter: string, opt: ModelOption): NormalizedModelOption {
  let group = (opt.group ?? "").trim();
  let cleanName = (opt.label || opt.id).trim();
  let subText = adapter === "deepseek" ? dshRoute(opt.id) : opt.id;

  if (adapter === "claude") {
    if (!opt.id.includes("/")) {
      group = tr("快捷槽位", "Quick Aliases");
      if (cleanName === opt.id) cleanName = opt.id.charAt(0).toUpperCase() + opt.id.slice(1);
    } else {
      const prefix = opt.id.split("/")[0];
      group = GROUP_PREFIX_MAP[prefix] ?? prefix.toUpperCase();
      cleanName = cleanName.replace(TRAILING_GROUP_SUFFIX_RE, "");
    }
  } else if (adapter === "codex") {
    if (!opt.id.includes("/")) {
      group = "OpenAI · Codex";
    } else {
      const prefix = opt.id.split("/")[0];
      group = GROUP_PREFIX_MAP[prefix] ?? prefix;
      cleanName = cleanName.replace(TRAILING_GROUP_SUFFIX_RE, "");
    }
  } else if (adapter === "antigravity") {
    if (opt.id.startsWith("gemini-4")) group = "Gemini 4";
    else if (opt.id.includes("orchestrator")) group = "Orchestrator";
    else if (opt.id.startsWith("claude")) group = "Claude 5.5";
    else group = tr("其他", "Other");
  } else if (group) {
    const prefix = `${group} · `;
    if (cleanName.toLowerCase().startsWith(prefix.toLowerCase()) && cleanName.length > prefix.length) {
      cleanName = cleanName.slice(prefix.length).trim();
    }
  } else {
    group = tr("可用模型", "Available Models");
  }

  return { ...opt, cleanName, subText, resolvedGroup: group || tr("可用模型", "Available Models") };
}

export function getDisplayModelTitle(
  adapter: string,
  model: string,
  options: ModelOption[],
): string {
  const m = model.trim();
  if (!m) return tr("CLI 默认", "CLI Default");
  const opt = resolveModelOption(m, options);
  if (!opt) return m;
  return normalizeModelOption(adapter, opt).cleanName;
}

interface ModelPickerPopoverProps {
  adapter: string;
  harness?: DetectedHarness;
  options: ModelOption[];
  model: string;
  reasoningEffort: string;
  serviceTier?: Agent["codexServiceTier"];
  cacheTtl?: Agent["claudeCacheTtl"];
  fastSupported?: boolean;
  onSelectTier: (tier: NonNullable<Agent["codexServiceTier"]>) => void;
  onSelectCacheTtl: (ttl: NonNullable<Agent["claudeCacheTtl"]>) => void;
  scanning: boolean;
  hasReadinessBanner: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  onSelectModel: (model: string, nextEffort: string, shouldClose: boolean) => void;
  onSelectEffort: (effort: string) => void;
  onRefresh: () => void;
  onClose: () => void;
}

// Re-measures on window resize/scroll, popover resize, and readiness banner shifts above the anchor.
function useModelPickerPosition(
  anchorRef: RefObject<HTMLElement | null>,
  popRef: RefObject<HTMLDivElement | null>,
  hasReadinessBanner: boolean,
) {
  const [posStyle, setPosStyle] = useState<CSSProperties>({
    position: "fixed",
    visibility: "hidden",
  });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const popWidth = Math.min(352, window.innerWidth - 24);
      const popHeight = popRef.current?.offsetHeight || 356;

      let left = rect.right - popWidth + 6;
      if (left < 12) left = 12;
      if (left + popWidth > window.innerWidth - 12) left = window.innerWidth - popWidth - 12;

      let top = rect.bottom + 6;
      const maxTop = window.innerHeight - popHeight - 14;
      if (top > maxTop) top = Math.max(14, maxTop);

      setPosStyle({ position: "fixed", top, left, width: popWidth, visibility: "visible" });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    if (popRef.current) ro?.observe(popRef.current);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      ro?.disconnect();
    };
  }, [anchorRef, popRef, hasReadinessBanner]);

  return posStyle;
}

function buildGroupedModels(
  normalized: NormalizedModelOption[],
  query: string,
  expandedGroups: Record<string, boolean>,
): { groups: ModelGroup[]; totalMatched: number; renderedCount: number } {
  const q = query.trim().toLowerCase();
  const map = new Map<string, NormalizedModelOption[]>();
  const order: string[] = [];
  let matched = 0;

  for (const item of normalized) {
    if (
      q &&
      !item.id.toLowerCase().includes(q) &&
      !item.cleanName.toLowerCase().includes(q) &&
      !item.subText.toLowerCase().includes(q) &&
      !(item.resolvedModel ?? "").toLowerCase().includes(q) &&
      !item.resolvedGroup.toLowerCase().includes(q)
    ) {
      continue;
    }
    matched++;
    let arr = map.get(item.resolvedGroup);
    if (!arr) {
      arr = [];
      map.set(item.resolvedGroup, arr);
      order.push(item.resolvedGroup);
    }
    arr.push(item);
  }

  const out: ModelGroup[] = [];
  let rendered = 0;
  for (const name of order) {
    const items = map.get(name) ?? [];
    if (rendered >= MODEL_SEARCH_RENDER_LIMIT) break;
    const remaining = MODEL_SEARCH_RENDER_LIMIT - rendered;
    const isExpanded = Boolean(q) || Boolean(expandedGroups[name]);
    const cap = isExpanded ? remaining : Math.min(COLLAPSED_GROUP_LIMIT, remaining);
    out.push({ name, items });
    rendered += Math.min(items.length, cap);
  }
  return { groups: out, totalMatched: matched, renderedCount: rendered };
}

function useModelPickerDerived({
  adapter,
  harness,
  options,
  model,
  query,
  expandedGroups,
}: {
  adapter: string;
  harness?: DetectedHarness;
  options: ModelOption[];
  model: string;
  query: string;
  expandedGroups: Record<string, boolean>;
}) {
  const { L, resolvedLocale } = useI18n();
  const normalized = useMemo(
    () => options.map((o) => normalizeModelOption(adapter, o)),
    [adapter, options, resolvedLocale],
  );
  const selectedOpt = useMemo(
    () => (model ? resolveModelOption(model, normalized) ?? null : null),
    [model, normalized],
  );
  const availableEfforts = useMemo(
    () => (selectedOpt ? selectedOpt.effortLevels ?? [] : harness?.defaultEffortLevels ?? []),
    [selectedOpt, harness],
  );
  const defaultEffortHint = useMemo(
    () => (selectedOpt?.defaultEffort ? selectedOpt.defaultEffort : harness?.defaultEffort ?? ""),
    [selectedOpt, harness],
  );
  const defaultModelHint = harness?.defaultModelLabel || harness?.defaultModel || "";
  const defaultModel = harness?.defaultModel?.trim();
  const defaultOption = defaultModel
    ? resolveModelOption(defaultModel, options)
    : options.find((opt) => opt.isDefault);
  const defaultModelTitle = buildDefaultModelTooltip({
    defaultModel,
    defaultModelLabel: harness?.defaultModelLabel,
    defaultDescription: defaultOption?.description,
    harnessLabel: getHarnessInfo(adapter).label,
  });
  const grouped = useMemo(
    () => buildGroupedModels(normalized, query, expandedGroups),
    [normalized, query, expandedGroups],
  );
  const defaultGroupName = L("可用模型", "Available Models");
  const q = query.trim().toLowerCase();
  const showDefaultRow =
    !q ||
    L("cli 默认 default", "cli default 默认").includes(q) ||
    defaultModelHint.toLowerCase().includes(q) ||
    (defaultModel ?? "").toLowerCase().includes(q);
  const currentTitle = model ? selectedOpt?.cleanName || model : L("CLI 默认", "CLI Default");
  const currentSub = !model
    ? defaultModelHint
      ? L(`CLI 默认 · ${defaultModelHint}`, `CLI Default · ${defaultModelHint}`)
      : L(`${getHarnessInfo(adapter).label} 默认模型`, `${getHarnessInfo(adapter).label} default model`)
    : selectedOpt && selectedOpt.subText && selectedOpt.subText !== currentTitle
      ? selectedOpt.subText
      : L(`${getHarnessInfo(adapter).label} 指定模型`, `${getHarnessInfo(adapter).label} custom model`);

  return {
    selectedOptionId: selectedOpt?.id ?? "",
    availableEfforts, defaultEffortHint, defaultModelHint, defaultModelTitle,
    ...grouped, defaultGroupName, showDefaultRow, currentTitle, currentSub,
  };
}

export function ModelPickerPopover(props: ModelPickerPopoverProps) {
  const { adapter, harness, options, model, reasoningEffort, serviceTier = "", cacheTtl = "", fastSupported } = props;
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [showCustomInput, setShowCustomInput] = useState(() =>
    Boolean(model && !resolveModelOption(model, options)),
  );
  const [customDraft, setCustomDraft] = useState(model);

  useEffect(() => {
    setCustomDraft(model);
  }, [model]);

  const posStyle = useModelPickerPosition(props.anchorRef, popRef, props.hasReadinessBanner);
  const alternative = fastSupported === false ? options.find(supportsFast) : undefined;
  const d = useModelPickerDerived({ adapter, harness, options, model, query, expandedGroups });

  const applyCustomModel = () => {
    const trimmed = customDraft.trim();
    const fallbackEfforts = harness?.defaultEffortLevels ?? [];
    const nextEffort = fallbackEfforts.includes(reasoningEffort) ? reasoningEffort : "";
    props.onSelectModel(trimmed, nextEffort, fallbackEfforts.length === 0);
    setShowCustomInput(false);
  };

  return createPortal(
    <div
      ref={popRef}
      className="model-pop-a"
      style={posStyle}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={L("选择模型与思考强度", "Select model and reasoning effort")}
    >
      <ModelPickerTopBar
        query={query}
        optionsLength={options.length}
        showCustomInput={showCustomInput}
        customDraft={customDraft}
        scanning={props.scanning}
        onQueryChange={setQuery}
        onToggleCustom={() => setShowCustomInput((v) => !v)}
        onCustomDraftChange={setCustomDraft}
        onApplyCustom={applyCustomModel}
        onRefresh={props.onRefresh}
      />
      <ModelPickerList
        model={model}
        selectedOptionId={d.selectedOptionId}
        reasoningEffort={reasoningEffort}
        harness={harness}
        optionsLength={options.length}
        scanning={props.scanning}
        query={query}
        groups={d.groups}
        totalMatched={d.totalMatched}
        renderedCount={d.renderedCount}
        expandedGroups={expandedGroups}
        showDefaultRow={d.showDefaultRow}
        defaultModelHint={d.defaultModelHint}
        defaultModelTitle={d.defaultModelTitle}
        defaultGroupName={d.defaultGroupName}
        onSelectModel={props.onSelectModel}
        onExpandGroup={(name) => setExpandedGroups((prev) => ({ ...prev, [name]: true }))}
      />
      <ModelPickerFooter
        adapter={adapter}
        currentTitle={d.currentTitle}
        currentSub={d.currentSub}
        availableEfforts={d.availableEfforts}
        reasoningEffort={reasoningEffort}
        defaultEffortHint={d.defaultEffortHint}
        serviceTier={serviceTier}
        cacheTtl={cacheTtl}
        fastSupported={fastSupported}
        alternative={alternative}
        onSelectEffort={props.onSelectEffort}
        onSelectTier={props.onSelectTier}
        onSelectCacheTtl={props.onSelectCacheTtl}
        onSelectAlternative={(opt) => {
          setQuery("");
          props.onSelectModel(
            opt.id,
            opt.effortLevels?.includes(reasoningEffort) ? reasoningEffort : "",
            false,
          );
        }}
        onRefresh={props.onRefresh}
        onClose={props.onClose}
      />
    </div>,
    document.body,
  );
}
