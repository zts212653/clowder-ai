import { Plus, Webhook } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, isAgentReady, subscribeGlobalEvents, type Agent, type EventMode, type IngressSource, type Project } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { getCached, hasCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import {
  IngressDetailFooter,
  IngressIdentityGroup,
  IngressLocalCliDock,
  IngressRoutingGroup,
  IngressSourceRow,
  IngressTokenBanner,
  blankDraft,
  draftFromSource,
  parseMaxWakes,
  sameTargets,
  type IngressView,
  type SourceDraft,
} from "./IngressSettingsParts";
import { IngressRelayGroup, IngressWakeConditionsGroup } from "./IngressWebhookGroups";
import { SettingsHeader } from "../ui/SettingsHeader";
import "./IngressSettingsTab.css";

interface IngressSettingsTabProps {
  agents: Agent[];
  projects: Project[];
  onClose: () => void;
}

function useIngressState() {
  const [sources, setSources] = useState<IngressSource[]>(
    () => getCached<IngressSource[]>(VIEW_CACHE_KEYS.ingressSources) ?? [],
  );
  const [loading, setLoading] = useState(() => !hasCached(VIEW_CACHE_KEYS.ingressSources));
  const [err, setErr] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [view, setView] = useState<IngressView>("list");
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<SourceDraft>(blankDraft);
  const [cliExpanded, setCliExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [confirmRotateRelay, setConfirmRotateRelay] = useState(false);
  const [relayMeta, setRelayMeta] = useState({ available: false, connected: false });
  const [freshToken, setFreshToken] = useState<{ sourceId: string; token: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");

  const selectedSource = useMemo(
    () => (view === "detail" ? sources.find((s) => s.id === selectedId) ?? null : null),
    [view, sources, selectedId],
  );

  const updateSources = useCallback((updater: (prev: IngressSource[]) => IngressSource[]) => {
    setSources((prev) => {
      const next = updater(prev);
      setCached(VIEW_CACHE_KEYS.ingressSources, next);
      return next;
    });
  }, []);

  const refreshSources = useCallback(async () => {
    try {
      const resp = await api.listIngressSourcesDetail();
      setSources(resp.sources);
      setCached(VIEW_CACHE_KEYS.ingressSources, resp.sources);
      setRelayMeta({ available: Boolean(resp.relayAvailable), connected: Boolean(resp.relayConnected) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!hasCached(VIEW_CACHE_KEYS.ingressSources)) setLoading(true);
    setErr("");
    void refreshSources();
    return subscribeGlobalEvents({
      onIngressSourcesChanged: () => { void refreshSources(); },
      onRelayStatusUpdated: (st) => {
        setRelayMeta({ available: Boolean(st.relayUrl), connected: Boolean(st.connected) });
      },
    });
  }, [refreshSources]);

  useEffect(() => {
    if (view === "list") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setView("list"); setSelectedId(""); setConfirmDelete(false); setConfirmRotate(false); setConfirmRotateRelay(false);
        setErr(""); setSavedNotice("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [view]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 1600);
    });
  };

  const resetSubstate = () => {
    setErr(""); setSavedNotice(""); setConfirmDelete(false); setConfirmRotate(false); setConfirmRotateRelay(false);
  };

  return {
    sources, loading, err, setErr, savedNotice, setSavedNotice, view, setView,
    selectedId, setSelectedId, draft, setDraft, cliExpanded, setCliExpanded,
    confirmDelete, setConfirmDelete, confirmRotate, setConfirmRotate,
    confirmRotateRelay, setConfirmRotateRelay, relayMeta,
    freshToken, setFreshToken, copiedKey, selectedSource, updateSources, copyText,
    openNew: () => { setDraft(blankDraft()); setSelectedId(""); setView("new"); resetSubstate(); },
    openDetail: (src: IngressSource) => { setSelectedId(src.id); setDraft(draftFromSource(src)); setView("detail"); resetSubstate(); },
    backToList: () => { setView("list"); setSelectedId(""); resetSubstate(); },
    toggleDraftTarget: (agentId: string) => setDraft((prev) => ({
      ...prev,
      defaultTargets: prev.defaultTargets.includes(agentId)
        ? prev.defaultTargets.filter((id) => id !== agentId)
        : [...prev.defaultTargets, agentId],
    })),
  };
}

function useIngressMutations(s: ReturnType<typeof useIngressState>) {
  const { L } = useI18n();
  const [submitting, setSubmitting] = useState(false);

  const handleCreate = async () => {
    const id = s.draft.id.trim().toLowerCase();
    if (!id) { s.setErr(L("请填写收件口 ID（仅小写字母、数字、- 或 _）", "Enter an ingress ID (lowercase letters, numbers, - or _)")); return; }
    const maxWakes = parseMaxWakes(s.draft.maxWakesText);
    if (maxWakes === null) { s.setErr(L("每小时最多唤醒次数请填写 1–500，或填 -1 表示不限", "Max wakes per hour must be 1–500, or -1 for unlimited")); return; }
    setSubmitting(true); s.setErr("");
    try {
      const res = await api.createIngressSource({
        id, name: s.draft.name.trim() || id, defaultMode: s.draft.defaultMode,
        defaultProjectId: s.draft.defaultProjectId, defaultTargets: s.draft.defaultTargets,
        maxWakesPerHour: maxWakes, hmacSecret: s.draft.hmacSecret.trim(), enabled: true,
        relayEnabled: s.draft.relayEnabled,
        wakePattern: s.draft.wakePattern.trim(),
        wakeCooldownSec: s.draft.wakeCooldownSec,
        wakeCheckCmd: s.draft.wakeCheckCmd.trim(),
        wakeCheckTimeoutSec: s.draft.wakeCheckTimeoutSec,
        wakeFallbackMode: s.draft.wakeFallbackMode,
      });
      s.updateSources((prev) => [...prev.filter((x) => x.id !== res.source.id), res.source]);
      s.setFreshToken({ sourceId: res.source.id, token: res.token });
      s.setSelectedId(res.source.id); s.setDraft(draftFromSource(res.source)); s.setView("detail");
    } catch (e) { s.setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSubmitting(false); }
  };

  const handleSave = async () => {
    if (!s.selectedSource || submitting) return;
    const maxWakes = parseMaxWakes(s.draft.maxWakesText);
    if (maxWakes === null) { s.setErr(L("每小时最多唤醒次数请填写 1–500，或填 -1 表示不限", "Max wakes per hour must be 1–500, or -1 for unlimited")); return; }
    setSubmitting(true); s.setErr(""); s.setSavedNotice("");
    try {
      const payload: Parameters<typeof api.updateIngressSource>[1] = {
        name: s.draft.name.trim() || s.selectedSource.id, defaultMode: s.draft.defaultMode,
        defaultProjectId: s.draft.defaultProjectId, defaultTargets: s.draft.defaultTargets,
        maxWakesPerHour: maxWakes, enabled: s.draft.enabled,
        relayEnabled: s.draft.relayEnabled,
        wakePattern: s.draft.wakePattern.trim(),
        wakeCooldownSec: s.draft.wakeCooldownSec,
        wakeCheckCmd: s.draft.wakeCheckCmd.trim(),
        wakeCheckTimeoutSec: s.draft.wakeCheckTimeoutSec,
        wakeFallbackMode: s.draft.wakeFallbackMode,
      };
      if (s.draft.clearHmac) payload.hmacSecret = "";
      else if (s.draft.hmacSecret.trim()) payload.hmacSecret = s.draft.hmacSecret.trim();
      const updated = await api.updateIngressSource(s.selectedSource.id, payload);
      s.updateSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      s.setDraft(draftFromSource(updated));
      const savedLabel = L("已保存", "Saved");
      s.setSavedNotice(savedLabel);
      setTimeout(() => s.setSavedNotice((c) => (c === savedLabel ? "" : c)), 1800);
    } catch (e) { s.setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSubmitting(false); }
  };

  const handleQuickToggleEnabled = async () => {
    if (!s.selectedSource || submitting) return;
    const nextEnabled = !s.draft.enabled;
    s.setDraft((prev) => ({ ...prev, enabled: nextEnabled })); s.setErr("");
    try {
      const updated = await api.updateIngressSource(s.selectedSource.id, { enabled: nextEnabled });
      s.updateSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
    } catch (e) {
      s.setDraft((prev) => ({ ...prev, enabled: !nextEnabled }));
      s.setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRotate = async (src: IngressSource) => {
    s.setErr(""); s.setConfirmRotate(false);
    try {
      const res = await api.rotateIngressSourceToken(src.id);
      s.setFreshToken({ sourceId: res.source.id, token: res.token });
      s.updateSources((prev) => prev.map((x) => (x.id === res.source.id ? res.source : x)));
    } catch (e) { s.setErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleRotateRelay = async (src: IngressSource) => {
    s.setErr(""); s.setConfirmRotateRelay(false);
    try {
      const updated = await api.rotateIngressRelayToken(src.id);
      s.updateSources((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      s.setDraft((prev) => ({ ...prev, relayEnabled: updated.relayEnabled }));
    } catch (e) { s.setErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleDelete = async (src: IngressSource) => {
    s.setErr("");
    try {
      await api.deleteIngressSource(src.id);
      if (s.freshToken?.sourceId === src.id) s.setFreshToken(null);
      s.updateSources((prev) => prev.filter((x) => x.id !== src.id));
      s.backToList();
    } catch (e) { s.setErr(e instanceof Error ? e.message : String(e)); }
  };

  return { submitting, handleCreate, handleSave, handleQuickToggleEnabled, handleRotate, handleRotateRelay, handleDelete };
}

function useIngressCopyAndHelpers(freshToken: { sourceId: string; token: string } | null) {
  const { L } = useI18n();
  const maxWakesPresets = useMemo(
    () => [
      { value: -1, label: L("不限", "Unlimited"), sub: L("默认", "Default") },
      { value: 10, label: L("10 次", "10"), sub: L("保守", "Low") },
      { value: 30, label: L("30 次", "30"), sub: L("常规", "Normal") },
      { value: 60, label: L("60 次", "60"), sub: L("高频", "High") },
    ],
    [L],
  );
  const modeMeta = useMemo<Record<EventMode, { short: string; label: string }>>(
    () => ({
      wake: { short: L("唤醒猫", "Wake"), label: L("唤醒猫处理", "Wake agent") },
      record: { short: L("仅留痕", "Log only"), label: L("仅留痕", "Log only") },
      notify: { short: L("喊我", "Notify"), label: L("直接喊我", "Notify me") },
    }),
    [L],
  );
  const localCliExample = L(
    `clowder emit --source ci --key "pr-42" --title "CI 失败" "go test 超时"`,
    `clowder emit --source ci --key "pr-42" --title "CI failed" "go test timed out"`,
  );
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3030";
  const endpointOf = (id: string) => `${origin}/api/v1/ingest/${encodeURIComponent(id)}`;
  const curlOf = (src: IngressSource) => {
    const tokenPlaceholder = freshToken?.sourceId === src.id ? freshToken.token : "<YOUR_TOKEN>";
    const samplePayload = L(
      `'{"topicKey":"demo","title":"测试事件","body":"收到一条外部事件"}'`,
      `'{"topicKey":"demo","title":"Test event","body":"Received an external event"}'`,
    );
    return `curl -X POST ${endpointOf(src.id)} \\\n  -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  -H "Idempotency-Key: evt-001" \\\n  -H "Content-Type: application/json" \\\n  -d ${samplePayload}`;
  };
  const relayCurlOf = (url: string) =>
    L(`curl -X POST "${url}" -d "任务跑完了，loss=0.12"`, `curl -X POST "${url}" -d "Job finished, loss=0.12"`);
  return { maxWakesPresets, modeMeta, localCliExample, endpointOf, curlOf, relayCurlOf };
}

function IngressEditorView({
  s, m, projects, availableAgents, modeMeta, maxWakesPresets, endpointOf, curlOf, relayCurlOf, isDetailDirty, onClose,
}: {
  s: ReturnType<typeof useIngressState>;
  m: ReturnType<typeof useIngressMutations>;
  projects: Project[];
  availableAgents: Agent[];
  modeMeta: ReturnType<typeof useIngressCopyAndHelpers>["modeMeta"];
  maxWakesPresets: ReturnType<typeof useIngressCopyAndHelpers>["maxWakesPresets"];
  endpointOf: (id: string) => string;
  curlOf: (src: IngressSource) => string;
  relayCurlOf: (url: string) => string;
  isDetailDirty: boolean;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const isNew = s.view === "new";
  const src = s.selectedSource;
  return (
    <>
      <SettingsHeader
        back={{ label: L("返回", "Back"), onClick: s.backToList }}
        title={isNew ? L("新建收件口", "New ingress") : src?.name} onClose={onClose}
        actions={!isNew && src ? (
          <>
            <span className="sec-head-note">{s.draft.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}</span>
            <button
              type="button" role="switch" aria-checked={s.draft.enabled} aria-label={L("启用收件口", "Enable ingress")}
              className={`toggle-switch${s.draft.enabled ? " is-on" : ""}`} onClick={() => void m.handleQuickToggleEnabled()}
            />
          </>
        ) : undefined}
      />
      <div className="ingress-wrap">
        <div className="settings-body">
          {s.err && <div className="msg-error" style={{ marginLeft: 0 }}>{s.err}</div>}
          {!isNew && src && (
            <IngressTokenBanner
              freshToken={s.freshToken} onlyForSourceId={src.id} copiedKey={s.copiedKey}
              onCopy={s.copyText} onDismiss={() => s.setFreshToken(null)}
            />
          )}
          <IngressIdentityGroup
            isNew={isNew} src={src} draft={s.draft} setDraft={s.setDraft} copiedKey={s.copiedKey}
            confirmRotate={s.confirmRotate} endpointOf={endpointOf} curlOf={curlOf}
            onCopy={s.copyText} onConfirmRotate={() => s.setConfirmRotate(true)}
            onRotate={(target) => void m.handleRotate(target)}
          />
          <IngressRelayGroup
            isNew={isNew} src={src} draft={s.draft} setDraft={s.setDraft}
            relayAvailable={s.relayMeta.available} relayConnected={s.relayMeta.connected}
            copiedKey={s.copiedKey} confirmRotateRelay={s.confirmRotateRelay}
            relayCurlOf={relayCurlOf} onCopy={s.copyText}
            onConfirmRotateRelay={() => s.setConfirmRotateRelay(true)}
            onRotateRelay={(target) => void m.handleRotateRelay(target)}
          />
          <IngressRoutingGroup
            isNew={isNew} src={src} draft={s.draft} setDraft={s.setDraft}
            projects={projects} availableAgents={availableAgents}
            modeMeta={modeMeta} maxWakesPresets={maxWakesPresets} onToggleTarget={s.toggleDraftTarget}
          />
          <IngressWakeConditionsGroup draft={s.draft} setDraft={s.setDraft} />
        </div>
        <IngressDetailFooter
          isNew={isNew} src={src} confirmDelete={s.confirmDelete} savedNotice={s.savedNotice}
          submitting={m.submitting} isDetailDirty={isDetailDirty}
          onAskDelete={() => s.setConfirmDelete(true)} onCancelDelete={() => s.setConfirmDelete(false)}
          onDelete={(target) => void m.handleDelete(target)} onCancelNew={s.backToList}
          onCreate={() => void m.handleCreate()} onSave={() => void m.handleSave()}
        />
      </div>
    </>
  );
}

export function IngressSettingsTab({ agents, projects, onClose }: IngressSettingsTabProps) {
  const { L, resolvedLocale } = useI18n();
  const s = useIngressState();
  const m = useIngressMutations(s);
  const { maxWakesPresets, modeMeta, localCliExample, endpointOf, curlOf, relayCurlOf } = useIngressCopyAndHelpers(s.freshToken);
  const availableAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const isDetailDirty = Boolean(
    s.view === "detail" && s.selectedSource && (
      s.draft.name.trim() !== s.selectedSource.name ||
      s.draft.defaultMode !== s.selectedSource.defaultMode ||
      s.draft.defaultProjectId !== (s.selectedSource.defaultProjectId ?? "") ||
      !sameTargets(s.draft.defaultTargets, s.selectedSource.defaultTargets ?? []) ||
      s.draft.maxWakesText.trim() !== String(s.selectedSource.maxWakesPerHour) ||
      s.draft.enabled !== s.selectedSource.enabled ||
      s.draft.relayEnabled !== Boolean(s.selectedSource.relayEnabled) ||
      s.draft.wakePattern.trim() !== (s.selectedSource.wakePattern ?? "") ||
      s.draft.wakeCooldownSec !== (s.selectedSource.wakeCooldownSec ?? 0) ||
      s.draft.wakeCheckCmd.trim() !== (s.selectedSource.wakeCheckCmd ?? "") ||
      s.draft.wakeCheckTimeoutSec !== (s.selectedSource.wakeCheckTimeoutSec || 30) ||
      s.draft.wakeFallbackMode !== (s.selectedSource.wakeFallbackMode === "notify" ? "notify" : "record") ||
      s.draft.hmacSecret.trim() !== "" || s.draft.clearHmac
    ),
  );

  if (s.view === "new" || (s.view === "detail" && s.selectedSource)) {
    return (
      <IngressEditorView
        s={s} m={m} projects={projects} availableAgents={availableAgents}
        modeMeta={modeMeta} maxWakesPresets={maxWakesPresets}
        endpointOf={endpointOf} curlOf={curlOf} relayCurlOf={relayCurlOf}
        isDetailDirty={isDetailDirty} onClose={onClose}
      />
    );
  }

  return (
    <>
      <SettingsHeader
        title={L("外部事件收件口", "Event Ingress")} onClose={onClose}
        actions={s.sources.length > 0 ? (
          <button type="button" className="btn primary btn-sm" onClick={s.openNew}>
            <Plus size={13} /><span>{L("新建收件口", "New ingress")}</span>
          </button>
        ) : undefined}
      />
      <div className="ingress-wrap">
        <div className="settings-body">
          {s.err && <div className="msg-error" style={{ marginLeft: 0 }}>{s.err}</div>}
          <IngressTokenBanner freshToken={s.freshToken} copiedKey={s.copiedKey} onCopy={s.copyText} onDismiss={() => s.setFreshToken(null)} />
          {s.loading ? (
            <div className="ingress-loading">{L("加载中...", "Loading…")}</div>
          ) : s.sources.length === 0 ? (
            <div className="empty-stage">
              <div className="empty-stage-ico"><Webhook size={20} /></div>
              <div className="empty-stage-title">{L("还没有外部 HTTP 收件口", "No HTTP event ingresses yet")}</div>
              <div className="empty-stage-desc">{L("为 GitHub、监控告警或第三方服务创建独立收件口，支持独立鉴权、幂等去重与唤醒限流。", "Create isolated endpoints for GitHub, alerts, or third-party webhooks with per-source auth, deduplication, and wake rate limits.")}</div>
              <div className="empty-stage-actions">
                <button type="button" className="btn primary" onClick={s.openNew}><Plus size={14} /><span>{L("新建收件口", "New ingress")}</span></button>
              </div>
              <div className="ingress-empty-foot">{L("对外暴露反代时只需转发", "When exposing via reverse proxy, only forward")} <code>/api/v1/ingest/*</code></div>
            </div>
          ) : (
            <>
              <div className="inset-group">
                {s.sources.map((src, idx) => (
                  <IngressSourceRow
                    key={src.id} src={src} idx={idx} modeMeta={modeMeta} projects={projects}
                    agents={agents} resolvedLocale={resolvedLocale} copiedKey={s.copiedKey}
                    endpointOf={endpointOf} curlOf={curlOf} relayCurlOf={relayCurlOf}
                    onOpenDetail={s.openDetail} onCopy={s.copyText}
                  />
                ))}
              </div>
              <div className="ingress-list-foot">
                <span>{L(`共 ${s.sources.length} 个收件口 · 点击任意项编辑路由规则与凭证`, `${s.sources.length} ingress(es) · Click any item to edit routing & credentials`)}</span>
                <span>{L("反代转发", "Reverse proxy")} <code>/api/v1/ingest/*</code></span>
              </div>
            </>
          )}
        </div>
        <IngressLocalCliDock
          localCliExample={localCliExample} copiedKey={s.copiedKey} cliExpanded={s.cliExpanded}
          onCopy={() => s.copyText("cli-example", localCliExample)}
          onToggleExpand={() => s.setCliExpanded((v) => !v)}
        />
      </div>
    </>
  );
}
