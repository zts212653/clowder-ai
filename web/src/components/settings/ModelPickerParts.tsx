import { Check, ChevronDown, Search, SlidersHorizontal } from "lucide-react";
import type { Agent, DetectedHarness, ModelOption } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { formatEffortShort, resolveEffortTier } from "../../lib/topicEffort";
import { HarnessGlyph } from "../../ui/AgentAvatar";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

export const MODEL_SEARCH_RENDER_LIMIT = 120;
export const COLLAPSED_GROUP_LIMIT = 4;

export interface NormalizedModelOption extends ModelOption {
  cleanName: string;
  subText: string;
  resolvedGroup: string;
}

export interface ModelGroup {
  name: string;
  items: NormalizedModelOption[];
}

export function ModelPickerTopBar({
  query,
  optionsLength,
  showCustomInput,
  customDraft,
  scanning,
  onQueryChange,
  onToggleCustom,
  onCustomDraftChange,
  onApplyCustom,
  onRefresh,
}: {
  query: string;
  optionsLength: number;
  showCustomInput: boolean;
  customDraft: string;
  scanning: boolean;
  onQueryChange: (val: string) => void;
  onToggleCustom: () => void;
  onCustomDraftChange: (val: string) => void;
  onApplyCustom: () => void;
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="model-pop-a-top">
        <Search size={14} className="model-pop-a-icon" />
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={
            optionsLength > 0
              ? L(`搜索 ${optionsLength} 个模型…`, `Search ${optionsLength} models…`)
              : L("搜索模型…", "Search models…")
          }
          autoFocus
        />
        <button
          type="button"
          className={`model-pop-a-tool${showCustomInput ? " is-active" : ""}`}
          title={L("手动输入自定义模型 ID", "Enter custom model ID")}
          onClick={onToggleCustom}
        >
          <SlidersHorizontal size={13} />
        </button>
        <button
          type="button"
          className="model-pop-a-tool"
          title={L("重新从本机 CLI 拉取模型列表", "Refresh models from local CLI")}
          onClick={onRefresh}
        >
          <RefreshSpinner active={scanning} size={13} />
        </button>
      </div>

      {showCustomInput && (
        <div className="model-pop-a-custom">
          <input
            value={customDraft}
            onChange={(e) => onCustomDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                onApplyCustom();
              }
            }}
            placeholder={L("输入模型 ID，回车应用…", "Enter model ID and press Enter…")}
            autoFocus
          />
          <button type="button" className="btn primary model-pop-a-apply" onClick={onApplyCustom}>
            {L("应用", "Apply")}
          </button>
        </div>
      )}
    </>
  );
}

function ModelPickerGroupSection({
  group,
  showHeader,
  model,
  selectedOptionId,
  reasoningEffort,
  query,
  expanded,
  onSelectModel,
  onExpandGroup,
}: {
  group: ModelGroup;
  showHeader: boolean;
  model: string;
  selectedOptionId: string;
  reasoningEffort: string;
  query: string;
  expanded: boolean;
  onSelectModel: (model: string, nextEffort: string, shouldClose: boolean) => void;
  onExpandGroup: () => void;
}) {
  const { L } = useI18n();
  const isExpanded = Boolean(query.trim()) || expanded;
  const limit = isExpanded ? MODEL_SEARCH_RENDER_LIMIT : COLLAPSED_GROUP_LIMIT;
  const visibleItems = group.items.slice(0, limit);
  const hiddenCount = group.items.length - visibleItems.length;

  return (
    <div className="model-pop-a-group">
      {showHeader && <div className="model-pop-a-group-head">{group.name}</div>}
      {visibleItems.map((opt) => {
        const isSelected = selectedOptionId ? opt.id === selectedOptionId : model === opt.id;
        const showMeta = Boolean(opt.subText && opt.subText !== opt.cleanName);
        return (
          <button
            key={opt.id}
            type="button"
            className={`model-pop-a-row${isSelected ? " is-selected" : ""}`}
            title={opt.description ? `${opt.id} · ${opt.description}` : opt.id}
            onClick={() => {
              const nextEfforts = opt.effortLevels ?? [];
              const nextEffort = nextEfforts.includes(reasoningEffort) ? reasoningEffort : "";
              onSelectModel(opt.id, nextEffort, nextEfforts.length === 0);
            }}
          >
            <span className="model-pop-a-row-main">
              <span className="model-pop-a-row-name">{opt.cleanName}</span>
              {opt.isDefault && <span className="model-pop-badge">{L("默认", "Default")}</span>}
            </span>
            {showMeta && <span className="model-pop-a-row-meta">{opt.subText}</span>}
            {isSelected && <Check size={14} color="var(--blue)" style={{ flexShrink: 0 }} />}
          </button>
        );
      })}
      {hiddenCount > 0 && !query.trim() && (
        <button type="button" className="model-pop-a-more" onClick={onExpandGroup}>
          <span>{L(`展开全部 ${group.items.length} 项`, `Show all ${group.items.length}`)}</span>
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

interface ModelPickerListProps {
  model: string;
  selectedOptionId: string;
  reasoningEffort: string;
  harness?: DetectedHarness;
  optionsLength: number;
  scanning: boolean;
  query: string;
  groups: ModelGroup[];
  totalMatched: number;
  renderedCount: number;
  expandedGroups: Record<string, boolean>;
  showDefaultRow: boolean;
  defaultModelHint: string;
  defaultModelTitle: string;
  defaultGroupName: string;
  onSelectModel: (model: string, nextEffort: string, shouldClose: boolean) => void;
  onExpandGroup: (groupName: string) => void;
}

export function ModelPickerList({
  model,
  selectedOptionId,
  reasoningEffort,
  harness,
  optionsLength,
  scanning,
  query,
  groups,
  totalMatched,
  renderedCount,
  expandedGroups,
  showDefaultRow,
  defaultModelHint,
  defaultModelTitle,
  defaultGroupName,
  onSelectModel,
  onExpandGroup,
}: ModelPickerListProps) {
  const { L } = useI18n();
  return (
    <div className="model-pop-a-list thin-scroll">
      {showDefaultRow && (
        <button
          type="button"
          className={`model-pop-a-row${!model ? " is-selected" : ""}`}
          title={defaultModelTitle}
          onClick={() => {
            const nextEfforts = harness?.defaultEffortLevels ?? [];
            const nextEffort = nextEfforts.includes(reasoningEffort) ? reasoningEffort : "";
            onSelectModel("", nextEffort, nextEfforts.length === 0);
          }}
        >
          <span className="model-pop-a-row-main">
            <span className="model-pop-a-row-name">{L("CLI 默认", "CLI Default")}</span>
          </span>
          {defaultModelHint && <span className="model-pop-a-row-meta">{defaultModelHint}</span>}
          {!model && <Check size={14} color="var(--blue)" style={{ flexShrink: 0 }} />}
        </button>
      )}

      {scanning && optionsLength === 0 && (
        <div className="custom-pop-empty">{L("正在读取本机 CLI 模型…", "Loading models from local CLI…")}</div>
      )}

      {!scanning && totalMatched === 0 && !showDefaultRow && (
        <div className="custom-pop-empty" style={{ textAlign: "center", padding: "12px 8px" }}>
          {L("没有匹配的模型", "No matching models")}
        </div>
      )}

      {groups.map((g) => (
        <ModelPickerGroupSection
          key={g.name}
          group={g}
          showHeader={groups.length > 1 || g.name !== defaultGroupName}
          model={model}
          selectedOptionId={selectedOptionId}
          reasoningEffort={reasoningEffort}
          query={query}
          expanded={Boolean(expandedGroups[g.name])}
          onSelectModel={onSelectModel}
          onExpandGroup={() => onExpandGroup(g.name)}
        />
      ))}

      {totalMatched > renderedCount && query.trim() !== "" && (
        <div className="custom-pop-empty">
          {L(
            `已显示前 ${renderedCount} / ${totalMatched} 项，继续输入缩小范围`,
            `Showing ${renderedCount} of ${totalMatched} — keep typing to narrow results`,
          )}
        </div>
      )}
    </div>
  );
}

function ModelPickerEffortSection({
  availableEfforts,
  reasoningEffort,
  defaultEffortHint,
  onSelectEffort,
}: {
  availableEfforts: string[];
  reasoningEffort: string;
  defaultEffortHint: string;
  onSelectEffort: (effort: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="model-pop-a-thinking">
      <div className="model-pop-a-thinking-head">
        <span className="model-pop-a-thinking-title">{L("思考强度", "Reasoning effort")}</span>
        <button
          type="button"
          className={`model-pop-a-thinking-reset${!reasoningEffort ? " is-default" : ""}`}
          onClick={() => onSelectEffort("")}
        >
          {!reasoningEffort
            ? defaultEffortHint
              ? L(`已用默认 (${formatEffortShort(defaultEffortHint)})`, `Default (${formatEffortShort(defaultEffortHint)})`)
              : L("已用默认", "Default")
            : L("恢复默认", "Reset")}
        </button>
      </div>
      <div className="model-pop-a-track" role="radiogroup" aria-label={L("思考强度", "Reasoning effort")}>
        {availableEfforts.map((lv) => {
          const active = reasoningEffort === lv;
          return (
            <button
              key={lv}
              type="button"
              role="radio"
              aria-checked={active}
              className={`model-pop-a-pill${active ? " is-active" : ""}`}
              data-effort-tier={resolveEffortTier(lv, availableEfforts) ?? undefined}
              title={lv}
              onClick={() => onSelectEffort(lv)}
            >
              {formatEffortShort(lv)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ModelPickerSpeedSection({
  serviceTier,
  fastSupported,
  alternative,
  onSelectTier,
  onSelectAlternative,
  onRefresh,
}: {
  serviceTier: NonNullable<Agent["codexServiceTier"]>;
  fastSupported?: boolean;
  alternative?: ModelOption;
  onSelectTier: (tier: NonNullable<Agent["codexServiceTier"]>) => void;
  onSelectAlternative: (opt: ModelOption) => void;
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="model-pop-a-thinking">
      <div className="model-pop-a-thinking-head">
        <span className="model-pop-a-thinking-title">{L("速度", "Speed")}</span>
        <span className="model-speed-note">{L("下次独立运行生效", "Applies to the next run")}</span>
      </div>
      <div className="model-pop-a-track" role="group" aria-label={L("速度", "Speed")}>
        {(["", "default", "priority"] as const).map((tier) => (
          <button
            key={tier}
            type="button"
            className={serviceTier === tier ? "model-pop-a-pill is-active" : "model-pop-a-pill"}
            aria-pressed={serviceTier === tier}
            disabled={tier === "priority" && fastSupported === false}
            onClick={() => onSelectTier(tier)}
          >
            {tier === "" ? L("跟随 CLI", "Follow CLI") : tier === "default" ? L("标准", "Standard") : "Fast"}
          </button>
        ))}
      </div>
      {fastSupported === false ? (
        <div className="model-speed-note">
          {L("当前模型不支持 Fast。", "Fast is unavailable for this model. ")}
          {alternative ? (
            <button type="button" onClick={() => onSelectAlternative(alternative)}>
              {L("切换至 ", "Switch to ")}
              {alternative.label || alternative.id}
            </button>
          ) : (
            <button type="button" onClick={onRefresh}>
              {L("刷新模型", "Refresh models")}
            </button>
          )}
        </div>
      ) : (
        <>
          {serviceTier === "priority" && (
            <div className="model-speed-note">
              {L("生成更快，可能增加额度消耗或费用。", "Faster generation may increase usage or cost.")}
            </div>
          )}
          {fastSupported === undefined && (
            <div className="model-speed-note">
              {L("实际可用性取决于模型和账号。", "Availability depends on the model and account.")}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ModelPickerCacheTTLSection({
  cacheTtl,
  onSelectCacheTtl,
}: {
  cacheTtl: NonNullable<Agent["claudeCacheTtl"]>;
  onSelectCacheTtl: (ttl: NonNullable<Agent["claudeCacheTtl"]>) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="model-pop-a-thinking">
      <div className="model-pop-a-thinking-head">
        <span className="model-pop-a-thinking-title">{L("缓存时长", "Cache TTL")}</span>
        <span className="model-speed-note">{L("下次独立运行生效", "Applies to the next run")}</span>
      </div>
      <div className="model-pop-a-track" role="group" aria-label={L("缓存时长", "Cache TTL")}>
        {(["", "5m", "1h"] as const).map((ttl) => (
          <button
            key={ttl}
            type="button"
            className={cacheTtl === ttl ? "model-pop-a-pill is-active" : "model-pop-a-pill"}
            aria-pressed={cacheTtl === ttl}
            onClick={() => onSelectCacheTtl(ttl)}
          >
            {ttl === "" ? L("跟随 CLI", "Follow CLI") : ttl === "5m" ? L("5 分钟", "5 min") : L("1 小时", "1 hour")}
          </button>
        ))}
      </div>
      <div className="model-speed-note">
        {L(
          "减少多猫等待时的缓存失效；API 按量写入成本略高（2× vs 1.25×），部分中转可能不支持。",
          "Reduces cache misses while waiting on other members; pay-as-you-go API cache writes cost more (2× vs 1.25×), and some proxies may not support 1h.",
        )}
      </div>
    </div>
  );
}

interface ModelPickerFooterProps {
  adapter: string;
  currentTitle: string;
  currentSub: string;
  availableEfforts: string[];
  reasoningEffort: string;
  defaultEffortHint: string;
  serviceTier: NonNullable<Agent["codexServiceTier"]>;
  cacheTtl: NonNullable<Agent["claudeCacheTtl"]>;
  fastSupported?: boolean;
  alternative?: ModelOption;
  onSelectEffort: (effort: string) => void;
  onSelectTier: (tier: NonNullable<Agent["codexServiceTier"]>) => void;
  onSelectCacheTtl: (ttl: NonNullable<Agent["claudeCacheTtl"]>) => void;
  onSelectAlternative: (opt: ModelOption) => void;
  onRefresh: () => void;
  onClose: () => void;
}

export function ModelPickerFooter(props: ModelPickerFooterProps) {
  const { L } = useI18n();
  return (
    <div className="model-pop-a-foot">
      <div className="model-pop-a-current">
        <span className="model-pop-a-glyph">
          <HarnessGlyph adapter={props.adapter} size={16} />
        </span>
        <div className="model-pop-a-current-txt">
          <div className="model-pop-a-current-name" title={props.currentTitle}>
            {props.currentTitle}
          </div>
          <div className="model-pop-a-current-sub" title={props.currentSub}>
            {props.currentSub}
          </div>
        </div>
        <button type="button" className="model-pop-a-done" title={L("完成", "Done")} onClick={props.onClose}>
          <Check size={14} color="var(--blue)" />
        </button>
      </div>

      {props.availableEfforts.length > 0 && (
        <ModelPickerEffortSection
          availableEfforts={props.availableEfforts}
          reasoningEffort={props.reasoningEffort}
          defaultEffortHint={props.defaultEffortHint}
          onSelectEffort={props.onSelectEffort}
        />
      )}

      {props.adapter === "codex" && (
        <ModelPickerSpeedSection
          serviceTier={props.serviceTier}
          fastSupported={props.fastSupported}
          alternative={props.alternative}
          onSelectTier={props.onSelectTier}
          onSelectAlternative={props.onSelectAlternative}
          onRefresh={props.onRefresh}
        />
      )}

      {props.adapter === "claude" && (
        <ModelPickerCacheTTLSection
          cacheTtl={props.cacheTtl}
          onSelectCacheTtl={props.onSelectCacheTtl}
        />
      )}
    </div>
  );
}
