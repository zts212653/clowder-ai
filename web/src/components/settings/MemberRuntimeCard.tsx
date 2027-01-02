import { providerHint } from "../../lib/onboardingState";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AccountsSnapshot, Agent, AgentRoute, DetectedHarness, ModelOption } from "../../lib/api";
import { refreshHarnessesThenNotify } from "../../lib/harnessRefresh";
import { useI18n } from "../../lib/i18n";
import {
  MAX_AGENT_ROUTES,
  computeRouteQuotaHint,
  getEffectiveAgentRoutes,
  normalizeAgentRoutePolicy,
  pickNextDefaultRoute,
  supportsFast,
  withUpdatedAgentRoutes,
} from "../../lib/memberDraft";
import { buildDefaultModelTooltip } from "../../lib/modelPickerTooltip";
import {
  dshRoute,
  formatEffortDefaultTag,
  formatEffortShort,
  formatEffortTooltip,
  resolveEffortTier,
  resolveModelOption,
  shortenModelLabel,
} from "../../lib/topicEffort";
import { HarnessGlyph, getHarnessInfo } from "../../ui/AgentAvatar";
import { Checkbox } from "../../ui/Checkbox";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import {
  ModelPickerPopover,
  getDisplayModelTitle,
  resolveHarnessModelOptions,
} from "./ModelPickerPopover";
import {
  MemberAccountRow,
  resolveMemberAccountDisplay,
  type MemberAccountDisplay,
} from "./MemberAccountRow";
import "./MemberRoutes.css";
import type { MemberPopover } from "./useMembersDraft";

interface RouteModelView {
  harness: DetectedHarness | undefined;
  modelOptions: ReturnType<typeof resolveHarnessModelOptions>;
  selectedOpt: ModelOption | null;
  effortLevels: string[];
  defaultEffort: string;
  defaultModel: string;
  modelLabel: string;
  effortLabel: string;
  effortTier: ReturnType<typeof resolveEffortTier>;
}

function resolveRouteModelView(
  route: AgentRoute,
  harnesses: DetectedHarness[],
  L: (zh: string, en: string) => string,
): RouteModelView {
  const harness = harnesses.find((h) => h.id === route.adapter);
  const modelOptions = resolveHarnessModelOptions(harness, route.adapter);
  const selectedOpt = route.model ? resolveModelOption(route.model, modelOptions) ?? null : null;
  const effortLevels = selectedOpt ? selectedOpt.effortLevels ?? [] : harness?.defaultEffortLevels ?? [];
  const defaultEffort = selectedOpt?.defaultEffort ? selectedOpt.defaultEffort : harness?.defaultEffort ?? "";
  const defaultModel =
    route.adapter === "deepseek" && harness?.defaultModel
      ? dshRoute(harness.defaultModel)
      : harness?.defaultModelLabel || harness?.defaultModel || "";
  const displayModelTitle = route.model
    ? selectedOpt
      ? getDisplayModelTitle(route.adapter, selectedOpt.id, [selectedOpt])
      : route.model.trim()
    : "";
  const modelLabel = route.model
    ? route.adapter === "deepseek"
      ? dshRoute(route.model)
      : shortenModelLabel(displayModelTitle)
    : defaultModel
      ? L(
          `CLI 默认 · ${route.adapter === "deepseek" ? defaultModel : shortenModelLabel(defaultModel)}`,
          `CLI default · ${route.adapter === "deepseek" ? defaultModel : shortenModelLabel(defaultModel)}`,
        )
      : L("CLI 默认", "CLI default");
  const effortVal = route.reasoningEffort ?? "";
  const effortTier = resolveEffortTier(effortVal || defaultEffort, effortLevels);
  const effortLabel = effortVal ? formatEffortShort(effortVal) : formatEffortDefaultTag(defaultEffort);
  return {
    harness,
    modelOptions,
    selectedOpt,
    effortLevels,
    defaultEffort,
    defaultModel,
    modelLabel,
    effortLabel,
    effortTier,
  };
}

export interface MemberRuntimeCardProps {
  draft: Agent;
  selectedAgent: Agent | null;
  aliasesText: string;
  harnesses: DetectedHarness[];
  installedHarnesses: DetectedHarness[];
  missingHarnesses: DetectedHarness[];
  accountsSnap: AccountsSnapshot | null;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  scanning: boolean;
  isComposingRef: React.RefObject<boolean>;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  flushPendingMemberSave: () => void;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  onAgentsChanged: () => Promise<void> | void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenAccountsTab: (adapter: string) => void;
}

type SharedRouteEnv = Pick<
  MemberRuntimeCardProps,
  | "selectedAgent"
  | "harnesses"
  | "installedHarnesses"
  | "missingHarnesses"
  | "accountsSnap"
  | "openPop"
  | "setOpenPop"
  | "scanning"
  | "loadHarnesses"
  | "onAgentsChanged"
  | "onRequestHarnessLogin"
  | "onOpenAccountsTab"
>;

function MemberHarnessRow({
  route, env, onChangeRoute,
}: {
  route: AgentRoute;
  env: SharedRouteEnv;
  onChangeRoute: (next: AgentRoute) => void;
}) {
  const { L } = useI18n();
  const { installedHarnesses, missingHarnesses, openPop, setOpenPop } = env;
  return (
    <div className="inset-row" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
      <span className="inset-label">Harness</span>
      <button
        type="button"
        className={`inset-ghost-btn${openPop === "harness" ? " is-open" : ""}`}
        onClick={() => setOpenPop(openPop === "harness" ? "none" : "harness")}
      >
        <HarnessGlyph adapter={route.adapter} size={14} />
        <span>{getHarnessInfo(route.adapter).label}</span>
        <ChevronDown size={13} className="custom-select-caret" />
      </button>

      {openPop === "harness" && (
        <div className="custom-pop member-harness-pop">
          {installedHarnesses.length > 0 && (
            <>
              <div className="custom-pop-sec">{L("本机已安装", "Installed locally")}</div>
              {installedHarnesses.map((h) => (
                <button
                  key={h.id} type="button" className="custom-pop-item"
                  onClick={() => {
                    onChangeRoute({
                      adapter: h.id,
                      accountId: "",
                      model: "",
                      reasoningEffort: "",
                      codexServiceTier: "",
                      claudeCacheTtl: "",
                    });
                    setOpenPop("none");
                  }}
                >
                  <HarnessGlyph adapter={h.id} size={14} />
                  <span className="custom-pop-label">{h.label}</span>
                  {route.adapter === h.id ? (
                    <Check size={13} color="var(--blue)" />
                  ) : (
                    h.version && <span className="custom-pop-meta">{h.version}</span>
                  )}
                </button>
              ))}
            </>
          )}
          {missingHarnesses.length > 0 && (
            <>
              <div className="custom-pop-div" />
              <div className="custom-pop-sec">{L("未检测到", "Not detected")}</div>
              {missingHarnesses.map((h) => (
                <div key={h.id} className="custom-pop-item is-disabled">
                  <HarnessGlyph adapter={h.id} size={14} />
                  <span className="custom-pop-label">{h.label}</span>
                  <span className="custom-pop-meta">{L("未安装", "Not installed")}</span>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function MemberModelRow({
  route, view, env, fastSupported, onChangeRoute,
}: {
  route: AgentRoute;
  view: RouteModelView;
  env: SharedRouteEnv;
  fastSupported: boolean | undefined;
  onChangeRoute: (next: AgentRoute) => void;
}) {
  const { L } = useI18n();
  const { selectedAgent, openPop, setOpenPop, scanning, loadHarnesses, onAgentsChanged } = env;
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const model = route.model ?? "";
  const effort = route.reasoningEffort ?? "";
  const serviceTier = route.codexServiceTier ?? "";
  const cacheTtl = route.claudeCacheTtl ?? "";
  const effortTooltip = formatEffortTooltip(effort || view.defaultEffort, !effort);
  const displayModelTitle = model
    ? view.selectedOpt
      ? getDisplayModelTitle(route.adapter, view.selectedOpt.id, [view.selectedOpt])
      : model.trim()
    : "";
  const resolvedModelId = view.selectedOpt?.resolvedModel?.trim();
  const modelTitle = model
    ? `${displayModelTitle} (${resolvedModelId && resolvedModelId !== model ? `${model} · ${resolvedModelId}` : model})`
    : buildDefaultModelTooltip({
        defaultModel: view.harness?.defaultModel,
        defaultModelLabel: view.defaultModel,
        harnessLabel: getHarnessInfo(route.adapter).label,
      });
  return (
    <div className="inset-row" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
      <span className="inset-label">
        {view.effortLevels.length > 0 ? L("模型与强度", "Model & effort") : L("模型", "Model")}
      </span>
      <button
        ref={modelTriggerRef} type="button"
        className={`inset-ghost-btn inset-value-btn${openPop === "model" ? " is-open" : ""}`}
        title={modelTitle}
        onClick={() => setOpenPop(openPop === "model" ? "none" : "model")}
      >
        <span className="inset-value-txt">{view.modelLabel}</span>
        {view.effortLevels.length > 0 && (
          <span
            className="inset-effort-tag"
            title={effortTooltip}
            aria-label={effortTooltip}
            data-effort-tier={view.effortTier ?? undefined}
          >
            {view.effortLabel}
          </span>
        )}
        {route.adapter === "codex" && serviceTier && (
          <span className="inset-effort-tag">
            {serviceTier === "default"
              ? L("标准", "Standard")
              : fastSupported === false
                ? L("Fast 不可用", "Fast unavailable")
                : "Fast"}
          </span>
        )}
        {route.adapter === "claude" && cacheTtl && (
          <span className="inset-effort-tag">
            {L(`${cacheTtl} 缓存`, `${cacheTtl} cache`)}
          </span>
        )}
        <ChevronDown size={13} className="custom-select-caret" />
      </button>

      {openPop === "model" && (
        <ModelPickerPopover
          adapter={route.adapter} harness={view.harness} options={view.modelOptions}
          model={model} reasoningEffort={effort} serviceTier={serviceTier} cacheTtl={cacheTtl}
          fastSupported={fastSupported}
          onSelectTier={(codexServiceTier) => onChangeRoute({ ...route, codexServiceTier })}
          onSelectCacheTtl={(claudeCacheTtl) => onChangeRoute({ ...route, claudeCacheTtl })}
          scanning={scanning} hasReadinessBanner={Boolean(selectedAgent?.runtimeUnavailable)}
          anchorRef={modelTriggerRef}
          onSelectModel={(nextModel, nextEffort, shouldClose) => {
            onChangeRoute({ ...route, model: nextModel, reasoningEffort: nextEffort });
            if (shouldClose) setOpenPop("none");
          }}
          onSelectEffort={(lv) => onChangeRoute({ ...route, reasoningEffort: lv })}
          onRefresh={() => void refreshHarnessesThenNotify(() => loadHarnesses(true), () => onAgentsChanged())}
          onClose={() => setOpenPop("none")}
        />
      )}
    </div>
  );
}

function RouteInlineEditor({
  route, view, accountDisplay, env, onChangeRoute,
}: {
  route: AgentRoute;
  view: RouteModelView;
  accountDisplay: MemberAccountDisplay;
  env: SharedRouteEnv;
  onChangeRoute: (next: AgentRoute) => void;
}) {
  const { L } = useI18n();
  const { accountsSnap, openPop, setOpenPop, scanning, loadHarnesses, onAgentsChanged, onRequestHarnessLogin, onOpenAccountsTab } = env;
  const currentHarness = view.harness;
  const fastSupported =
    currentHarness?.modelsSource === "live" && !route.accountId ? supportsFast(view.selectedOpt) : undefined;
  const hint = !route.accountId && providerHint(currentHarness, L);
  const recheck = () => void refreshHarnessesThenNotify(() => loadHarnesses(true), () => onAgentsChanged());

  return (
    <div className="member-route-editor" onClick={(e) => e.stopPropagation()}>
      <MemberHarnessRow route={route} env={env} onChangeRoute={onChangeRoute} />
      <div className="inset-div" />
      {currentHarness?.installed && (
        <MemberAccountRow
          adapter={route.adapter}
          accountId={route.accountId ?? ""}
          currentHarness={currentHarness}
          accountsSnap={accountsSnap}
          resolvedDisplay={accountDisplay}
          openPop={openPop}
          setOpenPop={setOpenPop}
          onSelectAccountId={(id) => onChangeRoute({ ...route, accountId: id })}
          onRefresh={recheck}
          onRequestHarnessLogin={onRequestHarnessLogin}
          onOpenAccountsTab={onOpenAccountsTab}
        />
      )}
      {(hint || (currentHarness?.id === "deepseek" && currentHarness.authStatus === "logged_out")) && (
        <div className="acct-quota-hint" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
            {hint || L("未检测到本机模型或服务商", "No local model or provider detected")}
          </span>
          <button type="button" className="inset-ghost-btn" style={{ color: "var(--blue)" }} disabled={scanning} onClick={recheck}>
            {L("重新检测", "Check again")}
          </button>
        </div>
      )}
      <MemberModelRow route={route} view={view} env={env} fastSupported={fastSupported} onChangeRoute={onChangeRoute} />
    </div>
  );
}

function MemberRouteItem({
  route, idx, total, expanded, env,
  onToggleExpand, onMove, onDelete, onChangeRoute,
}: {
  route: AgentRoute;
  idx: number;
  total: number;
  expanded: boolean;
  env: SharedRouteEnv;
  onToggleExpand: () => void;
  onMove: (dir: -1 | 1) => void;
  onDelete: () => void;
  onChangeRoute: (next: AgentRoute) => void;
}) {
  const { L } = useI18n();
  const view = resolveRouteModelView(route, env.harnesses, L);
  const accountDisplay = resolveMemberAccountDisplay(route.adapter, route.accountId ?? "", view.harness, env.accountsSnap, L);
  const quotaHint = computeRouteQuotaHint(route, env.accountsSnap, view.harness, L, undefined, accountDisplay);

  return (
    <div className="member-route-item">
      {idx > 0 && <div className="inset-div" />}
      <div className={`member-route-row${expanded ? " is-expanded" : ""}`}>
        <button
          type="button"
          className="member-route-trigger"
          aria-expanded={expanded}
          onClick={onToggleExpand}
        >
          <span className="member-route-idx">
            {idx === 0 ? L("主", "1") : idx + 1}
          </span>
          <HarnessGlyph adapter={route.adapter} size={15} />
          <span className="member-route-main">
            <span className="member-route-line1">
              <span className="member-route-model">{view.modelLabel}</span>
              {view.effortLevels.length > 0 && view.effortLabel && (
                <span className="inset-effort-tag" data-effort-tier={view.effortTier ?? undefined}>
                  {view.effortLabel}
                </span>
              )}
              {route.adapter === "codex" && route.codexServiceTier === "priority" && (
                <span className="inset-effort-tag">Fast</span>
              )}
              {route.adapter === "claude" && route.claudeCacheTtl && (
                <span className="inset-effort-tag">
                  {L(`${route.claudeCacheTtl} 缓存`, `${route.claudeCacheTtl} cache`)}
                </span>
              )}
            </span>
            <span className="member-route-line2">
              <span>{getHarnessInfo(route.adapter).label}</span>
              <span>·</span>
              <span>{accountDisplay.triggerLabel}</span>
              {quotaHint && (
                <>
                  <span>·</span>
                  <span
                    className={`member-route-quota${quotaHint.tone === "danger" ? " is-danger" : quotaHint.tone === "warn" ? " is-warn" : ""}`}
                  >
                    {quotaHint.text}
                  </span>
                </>
              )}
            </span>
          </span>
        </button>

        {total > 1 && (
          <div className="member-route-actions">
            <button
              type="button"
              className="member-route-icon-btn"
              title={L("上移", "Move up")}
              aria-label={L("上移路由", "Move route up")}
              disabled={idx === 0}
              onClick={() => onMove(-1)}
            >
              <ArrowUp size={13} />
            </button>
            <button
              type="button"
              className="member-route-icon-btn"
              title={L("下移", "Move down")}
              aria-label={L("下移路由", "Move route down")}
              disabled={idx === total - 1}
              onClick={() => onMove(1)}
            >
              <ArrowDown size={13} />
            </button>
            <button
              type="button"
              className="member-route-icon-btn is-danger"
              title={L("移除", "Remove")}
              aria-label={L("移除路由", "Remove route")}
              onClick={onDelete}
            >
              <Trash2 size={13} />
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <RouteInlineEditor
          route={route} view={view} accountDisplay={accountDisplay} env={env}
          onChangeRoute={onChangeRoute}
        />
      )}
    </div>
  );
}

function MemberAdvancedDetails({
  draft, aliasesText, isComposingRef, updateMemberDraft, flushPendingMemberSave,
}: {
  draft: Agent;
  aliasesText: string;
  isComposingRef: React.RefObject<boolean>;
  updateMemberDraft: MemberRuntimeCardProps["updateMemberDraft"];
  flushPendingMemberSave: () => void;
}) {
  const { L } = useI18n();
  return (
    <details className="member-adv">
      <summary>
        <ChevronRight size={12} />
        <span>{L("高级选项（@标识 · 别名）", "Advanced (@handle · aliases)")}</span>
      </summary>
      <div className="member-adv-body">
        <div className="settings-grid-2">
          <div className="field">
            <label>{L("主 @ 标识", "Primary @ handle")}</label>
            <input
              value={draft.name}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={(e) => { isComposingRef.current = false; updateMemberDraft({ ...draft, name: e.currentTarget.value }, aliasesText); }}
              onChange={(e) => updateMemberDraft({ ...draft, name: e.target.value }, aliasesText)}
              onBlur={() => flushPendingMemberSave()}
            />
          </div>
          <div className="field">
            <label>{L("@ 别名（逗号分隔）", "@ aliases (comma-separated)")}</label>
            <input
              value={aliasesText}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={(e) => { isComposingRef.current = false; updateMemberDraft(draft, e.currentTarget.value); }}
              onChange={(e) => updateMemberDraft(draft, e.target.value)}
              onBlur={() => flushPendingMemberSave()}
              placeholder={L("留空即可；可填额外外号", "Optional extra nicknames")}
            />
          </div>
        </div>
        <Checkbox
          checked={draft.available}
          onChange={(checked) => updateMemberDraft({ ...draft, available: checked }, aliasesText, true)}
        >
          {L("启用此成员", "Enable this member")}
        </Checkbox>
      </div>
    </details>
  );
}

export function MemberRuntimeCard({
  draft, selectedAgent, aliasesText, harnesses, installedHarnesses, missingHarnesses,
  accountsSnap, openPop, setOpenPop, scanning, isComposingRef, updateMemberDraft,
  flushPendingMemberSave, loadHarnesses, onAgentsChanged, onRequestHarnessLogin, onOpenAccountsTab,
}: MemberRuntimeCardProps) {
  const { L } = useI18n();
  const routes = useMemo(() => getEffectiveAgentRoutes(draft), [draft]);
  const policy = normalizeAgentRoutePolicy(draft.routePolicy);
  const [editingIdx, setEditingIdx] = useState<number | null>(() => (routes.length <= 1 ? 0 : null));
  const lastDraftIdRef = useRef(draft.id);

  useEffect(() => {
    if (lastDraftIdRef.current !== draft.id) {
      lastDraftIdRef.current = draft.id;
      setEditingIdx(routes.length <= 1 ? 0 : null);
    } else if (editingIdx !== null && editingIdx >= routes.length) {
      setEditingIdx(routes.length <= 1 ? 0 : null);
    }
  }, [draft.id, routes.length, editingIdx]);

  const commitRoutes = (nextRoutes: AgentRoute[], nextPolicy = draft.routePolicy) => {
    updateMemberDraft(withUpdatedAgentRoutes(draft, nextRoutes, nextPolicy), aliasesText, true);
  };

  const handleAddRoute = () => {
    if (routes.length >= MAX_AGENT_ROUTES) return;
    const nextRoute = pickNextDefaultRoute(routes, accountsSnap);
    const nextRoutes = [...routes, nextRoute];
    setOpenPop("none");
    setEditingIdx(nextRoutes.length - 1);
    commitRoutes(nextRoutes);
  };

  const handleMoveRoute = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= routes.length) return;
    const nextRoutes = routes.slice();
    [nextRoutes[idx], nextRoutes[target]] = [nextRoutes[target], nextRoutes[idx]];
    setOpenPop("none");
    if (editingIdx === idx) setEditingIdx(target);
    else if (editingIdx === target) setEditingIdx(idx);
    commitRoutes(nextRoutes);
  };

  const handleDeleteRoute = (idx: number) => {
    if (routes.length <= 1) return;
    const nextRoutes = routes.filter((_, i) => i !== idx);
    setOpenPop("none");
    if (nextRoutes.length <= 1) setEditingIdx(0);
    else if (editingIdx === idx) setEditingIdx(null);
    else if (editingIdx !== null && editingIdx > idx) setEditingIdx(editingIdx - 1);
    commitRoutes(nextRoutes);
  };

  const handleUpdateRoute = (idx: number, nextRoute: AgentRoute) => {
    const nextRoutes = routes.map((r, i) => (i === idx ? nextRoute : r));
    commitRoutes(nextRoutes);
  };

  const routeEnv: SharedRouteEnv = {
    selectedAgent, harnesses, installedHarnesses, missingHarnesses, accountsSnap,
    openPop, setOpenPop, scanning, loadHarnesses, onAgentsChanged,
    onRequestHarnessLogin, onOpenAccountsTab,
  };

  return (
    <>
      <section>
        <div className="sec-head is-plain">
          <span>{L("运行路由", "Runtime routes")}</span>
          <span className="sec-head-note">
            {L("按顺位主用，撞限流依次顺延", "Uses primary first; fails over on rate limits")}
          </span>
          <div className="sec-head-actions">
            {routes.length > 1 && (
              <div className="seg seg-sm" role="group" aria-label={L("新话题选路策略", "New topic routing strategy")}>
                <button
                  type="button"
                  className={`seg-btn${policy === "priority" ? " is-active" : ""}`}
                  aria-pressed={policy === "priority"}
                  onClick={() => commitRoutes(routes, "priority")}
                >
                  {L("按顺位", "Priority")}
                </button>
                <button
                  type="button"
                  className={`seg-btn${policy === "balance" ? " is-active" : ""}`}
                  aria-pressed={policy === "balance"}
                  onClick={() => commitRoutes(routes, "balance")}
                >
                  {L("同模型均衡", "Balance same model")}
                </button>
              </div>
            )}
            <button
              type="button"
              className="btn btn-sm ghost"
              disabled={routes.length >= MAX_AGENT_ROUTES}
              onClick={handleAddRoute}
            >
              <Plus size={14} />
              <span>{L("添加路由", "Add route")}</span>
            </button>
          </div>
        </div>

        <div className="unit-box member-routes">
          {routes.map((route, idx) => (
            <MemberRouteItem
              key={idx}
              route={route}
              idx={idx}
              total={routes.length}
              expanded={editingIdx === idx}
              env={routeEnv}
              onToggleExpand={() => {
                setOpenPop("none");
                setEditingIdx((cur) => (cur === idx ? null : idx));
              }}
              onMove={(dir) => handleMoveRoute(idx, dir)}
              onDelete={() => handleDeleteRoute(idx)}
              onChangeRoute={(next) => handleUpdateRoute(idx, next)}
            />
          ))}
        </div>
      </section>

      <div className="member-routes-note">
        {L(
          "话题启动后锁定当前落点以保 Prompt Cache；仅在 429 或额度耗尽时顺延至下一路由。",
          "Each topic locks onto its chosen route to preserve Prompt Cache, failing over only on 429 or quota exhaustion.",
        )}
      </div>

      <MemberAdvancedDetails
        draft={draft} aliasesText={aliasesText} isComposingRef={isComposingRef}
        updateMemberDraft={updateMemberDraft} flushPendingMemberSave={flushPendingMemberSave}
      />
    </>
  );
}
