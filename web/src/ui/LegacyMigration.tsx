import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, isAgentReady, type Agent, type LegacyDetectResponse, type Topic } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import { SelectField } from "./SelectField";
import { buildLegacySummaryLines, type LegacySummaryLines } from "./legacyMigrationSummary";
import "./LegacyMigration.css";

interface Props {
  autoFocusPath?: boolean;
  variant?: "banner" | "settings";
  agents: Agent[];
  hideWhenNoReadyAgents?: boolean;
  configureLabel?: string;
  onConfigure?: () => void;
  onOpenTopic?: (topicId: string) => void;
  onStarted: (topic: Topic) => void;
}

type LegacyBusy = "scan" | "pick" | "start" | "dismiss" | null;
type SummaryLines = LegacySummaryLines;

function useLegacyMigrationState(agents: Agent[], onStarted: (topic: Topic) => void) {
  const { L } = useI18n();
  const readyAgents = useMemo(() => agents.filter(isAgentReady), [agents]);
  const initialCached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
  const initialRoot = initialCached?.found ? (initialCached.activeSource?.rootDir ?? "") : "";

  const [path, setPath] = useState(initialRoot);
  const [appliedPath, setAppliedPath] = useState(initialRoot);
  const [scan, setScan] = useState<{ path: string; force?: boolean; seq: number }>({ path: "", force: false, seq: 0 });
  const [result, setResult] = useState<LegacyDetectResponse | undefined>(initialCached);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectedLeadId, setSelectedLeadId] = useState("");
  const [busy, setBusy] = useState<LegacyBusy>(() => (initialCached ? null : "scan"));
  const [error, setError] = useState("");
  const [needsAgent, setNeedsAgent] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    const isDefault = scan.path === "";
    if (isDefault && !scan.force) {
      const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
      if (cached) {
        const autoRoot = cached.found ? (cached.activeSource?.rootDir ?? "") : "";
        setResult(cached);
        setSelectedIdx(0);
        setPath(autoRoot);
        setAppliedPath(autoRoot);
        setError("");
        setBusy(null);
        return () => { active = false; };
      }
    }
    setBusy("scan");
    setResult(undefined);
    setSelectedIdx(0);
    setError("");
    const req = isDefault
      ? fetchCached(VIEW_CACHE_KEYS.legacyMigrationDetect, () => api.detectLegacyMigration(""), {
          force: Boolean(scan.force),
        })
      : api.detectLegacyMigration(scan.path);
    req.then(
      (data) => {
        if (!active) return;
        setResult(data);
        if (isDefault) {
          const autoRoot = data.found ? (data.activeSource?.rootDir ?? "") : "";
          setPath(autoRoot);
          setAppliedPath(autoRoot);
        } else {
          setAppliedPath(scan.path);
        }
      },
      (err: Error) => {
        if (!active) return;
        setResult(undefined);
        setAppliedPath(scan.path);
        setError(err.message);
      },
    ).finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [scan]);

  useEffect(() => {
    setNeedsAgent(false);
    setSelectedLeadId((curr) => (curr && readyAgents.some((a) => a.id === curr) ? curr : (readyAgents[0]?.id ?? "")));
  }, [readyAgents]);

  const dirty = path.trim() !== appliedPath;
  const candidates = !dirty && result?.candidates ? result.candidates : [];
  const source = !dirty && result?.found ? (candidates[selectedIdx] ?? result.activeSource ?? null) : null;
  const canRun = readyAgents.length > 0 && !needsAgent;
  const lastTopicId = result?.lastTopicId?.trim() || "";

  function triggerRescan(nextPath: string) {
    setScan((prev) => ({ path: nextPath.trim(), force: true, seq: prev.seq + 1 }));
  }

  function selectCandidate(idx: number) {
    setSelectedIdx(idx);
    const chosen = candidates[idx];
    if (chosen?.rootDir) {
      setPath(chosen.rootDir);
      setAppliedPath(chosen.rootDir);
      setError("");
    }
  }

  function clearPath() {
    setPath("");
    setError("");
    inputRef.current?.focus();
  }

  async function act(action: "pick" | "start" | "dismiss") {
    setBusy(action);
    setError("");
    try {
      if (action === "pick") {
        const picked = await api.pickFolder();
        if (picked.unsupported) setError(L("请直接输入目录路径。", "Enter the folder path manually."));
        if (picked.path) {
          setPath(picked.path);
          triggerRescan(picked.path);
        }
      } else if (action === "dismiss") {
        await api.dismissLegacyMigration();
        const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
        if (cached) setCached(VIEW_CACHE_KEYS.legacyMigrationDetect, { ...cached, dismissed: true });
        setResult((prev) => (prev ? { ...prev, dismissed: true } : undefined));
      } else if (source) {
        const { topic } = await api.startLegacyMigration({
          sourceDir: source.rootDir,
          leadAgentId: selectedLeadId || undefined,
        });
        const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
        if (cached) {
          setCached(VIEW_CACHE_KEYS.legacyMigrationDetect, { ...cached, dismissed: true, lastTopicId: topic.id });
        }
        setResult((prev) => (prev ? { ...prev, dismissed: true, lastTopicId: topic.id } : undefined));
        onStarted(topic);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "no_ready_agent") setNeedsAgent(true);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return {
    readyAgents, path, setPath, appliedPath, scan, triggerRescan, result,
    selectedIdx, selectCandidate, clearPath, inputRef,
    selectedLeadId, setSelectedLeadId, busy, error, setError, dirty, candidates,
    source, canRun, lastTopicId, act,
  };
}

function LegacyLeadPicker({
  canRun, readyAgents, selectedLeadId, busy, onSelect,
}: {
  canRun: boolean;
  readyAgents: Agent[];
  selectedLeadId: string;
  busy: LegacyBusy;
  onSelect: (id: string) => void;
}) {
  const { L } = useI18n();
  if (!canRun || readyAgents.length === 0) return null;
  return (
    <div className="legacy-lead-picker" role="group" aria-label={L("选择带队统筹成员", "Choose lead member")}>
      {readyAgents.map((a) => {
        const active = a.id === selectedLeadId;
        const label = a.displayName || a.name;
        return (
          <button
            key={a.id}
            type="button"
            className={`legacy-lead-btn${active ? " is-active" : ""}`}
            aria-label={L(`由 ${label} 统筹搬家`, `Lead move with ${label}`)}
            aria-pressed={active}
            title={L(`由 ${label} 统筹搬家`, `Lead move with ${label}`)}
            disabled={!!busy}
            onClick={() => onSelect(a.id)}
          >
            <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
          </button>
        );
      })}
    </div>
  );
}

function LegacyMigrationResultRow({
  state, summary, configureLabel, onConfigure, onOpenTopic,
}: {
  state: ReturnType<typeof useLegacyMigrationState>;
  summary: SummaryLines;
  configureLabel?: string;
  onConfigure?: () => void;
  onOpenTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const { readyAgents, path, scan, selectedLeadId, setSelectedLeadId, busy, error, dirty, source, canRun, lastTopicId, act } = state;

  if (busy === "scan") {
    return (
      <div className="general-inset-row legacy-result-row">
        <div className="legacy-result-main" role="status">
          <div className="general-row-hint">{L("正在扫描旧版数据…", "Scanning legacy data…")}</div>
        </div>
      </div>
    );
  }

  if (dirty) {
    return (
      <div className="general-inset-row legacy-result-row">
        <div className="legacy-result-main" role="status">
          <div className="general-row-hint">
            {path.trim()
              ? L("路径已修改，点击「重新扫描」检查该目录。", "Path changed. Click Rescan to check this folder.")
              : L("已清空路径，点击「重新扫描」自动查找默认目录。", "Path cleared. Click Rescan to search default folders.")}
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="general-inset-row legacy-result-row">
        <div className="legacy-result-main" role="alert">
          <div className="legacy-error">{error}</div>
        </div>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="general-inset-row legacy-result-row">
        <div className="legacy-result-main" role="status">
          <div className="general-row-hint">
            {scan.path
              ? L("该目录下未发现旧版数据", "No legacy data in this folder")
              : L("未发现旧版数据", "No legacy data found")}
          </div>
        </div>
        {lastTopicId && onOpenTopic && (
          <div className="legacy-result-ctrl">
            <button type="button" className="btn btn-sm" onClick={() => onOpenTopic(lastTopicId)}>
              {L("查看上次搬家", "Open last move")}
            </button>
          </div>
        )}
      </div>
    );
  }

  const showSubpath = Boolean(source.activeDir && source.activeDir !== source.rootDir);
  const ctaLabel = summary.showReviewOptionsCTA
    ? L("查看可选项", "Review options")
    : lastTopicId
      ? L("重新搬家", "Move again")
      : L("开始搬家", "Start move");

  return (
    <div className="general-inset-row legacy-result-row">
      <div className="legacy-result-main" role="status">
        <div className={`legacy-primary-line${summary.isZeroRecommended ? " is-muted" : ""}`}>
          {summary.primary}
        </div>
        {summary.secondary && (
          <div className="legacy-secondary-line">{summary.secondary}</div>
        )}
        {showSubpath && (
          <div className="legacy-subpath-line">
            {L("数据目录：", "Data dir: ")}
            {source.activeDir}
          </div>
        )}
        {!canRun && (
          <div className="general-row-feedback">
            {L("搬家需要至少一位就绪成员。", "Set up a ready member to start the move.")}
          </div>
        )}
      </div>
      <div className="legacy-result-ctrl">
        {canRun ? (
          <>
            <LegacyLeadPicker
              canRun={canRun} readyAgents={readyAgents}
              selectedLeadId={selectedLeadId} busy={busy} onSelect={setSelectedLeadId}
            />
            <div className="legacy-actions">
              {lastTopicId && onOpenTopic && (
                <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => onOpenTopic(lastTopicId)}>
                  {L("查看上次搬家", "Open last move")}
                </button>
              )}
              <button type="button" className="btn btn-sm primary" disabled={!!busy} onClick={() => act("start")}>
                {busy === "start" ? L("创建话题中…", "Creating topic…") : ctaLabel}
              </button>
            </div>
          </>
        ) : (
          onConfigure && (
            <div className="legacy-actions">
              <button type="button" className="btn btn-sm" onClick={onConfigure}>
                {configureLabel || L("成员设置", "Members")}
              </button>
            </div>
          )
        )}
      </div>
    </div>
  );
}

function LegacyMigrationSettingsView({
  state, summary, configureLabel, onConfigure, onOpenTopic,
}: {
  state: ReturnType<typeof useLegacyMigrationState>;
  summary: SummaryLines;
  configureLabel?: string;
  onConfigure?: () => void;
  onOpenTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const { path, setPath, triggerRescan, selectedIdx, selectCandidate, clearPath, inputRef, busy, setError, candidates, act } = state;

  return (
    <div className="inset-group legacy-migration-group" aria-busy={!!busy}>
      <form
        className="general-inset-row legacy-migration-scan-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) triggerRescan(path);
        }}
      >
        <span className="general-row-title">{L("旧版目录", "Legacy folder")}</span>
        <div className="legacy-path-field">
          <input
            ref={inputRef}
            className="legacy-path-input"
            aria-label={L("旧版目录", "Legacy folder")}
            placeholder={L("留空自动查找旧版目录", "Leave blank to search default folders")}
            disabled={!!busy}
            value={path}
            onChange={(e) => { setPath(e.target.value); setError(""); }}
          />
          {path && !busy && (
            <button
              type="button"
              className="legacy-path-clear"
              aria-label={L("清空路径", "Clear path")}
              title={L("清空路径", "Clear path")}
              onClick={clearPath}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <div className="general-row-ctrl">
          <button className="btn btn-sm" type="button" disabled={!!busy} onClick={() => act("pick")}>
            {L("选择目录", "Choose folder")}
          </button>
          <button className="btn btn-sm" disabled={!!busy} type="submit">
            {busy === "scan" ? L("扫描中…", "Scanning…") : L("重新扫描", "Rescan")}
          </button>
        </div>
      </form>

      {candidates.length > 1 && (
        <>
          <div className="inset-div" />
          <div className="general-inset-row legacy-migration-row">
            <div className="general-row-copy">
              <div className="general-row-inline">
                <span className="general-row-title">{L("候选目录", "Found folders")}</span>
                <span className="general-row-hint legacy-tabular">
                  {L(`共检测到 ${candidates.length} 个旧版目录`, `${candidates.length} legacy folders detected`)}
                </span>
              </div>
            </div>
            <div className="general-row-ctrl legacy-candidate-ctrl">
              <SelectField
                variant="inset"
                ariaLabel={L("选择旧版目录", "Select legacy folder")}
                disabled={!!busy}
                value={String(selectedIdx)}
                onChange={(next) => selectCandidate(Number(next))}
                maxWidth={320}
                options={candidates.map((c, idx) => ({
                  value: String(idx),
                  label: `${c.kind} · ${c.rootDir}`,
                }))}
              />
            </div>
          </div>
        </>
      )}

      <div className="inset-div" />
      <LegacyMigrationResultRow
        state={state} summary={summary}
        configureLabel={configureLabel} onConfigure={onConfigure} onOpenTopic={onOpenTopic}
      />
    </div>
  );
}

export function LegacyMigration({
  variant = "banner",
  autoFocusPath,
  agents,
  hideWhenNoReadyAgents = false,
  configureLabel,
  onConfigure,
  onOpenTopic,
  onStarted,
}: Props) {
  const { L } = useI18n();
  const isSettings = variant === "settings";
  const state = useLegacyMigrationState(agents, onStarted);

  const focused = useRef(false);
  const { inputRef, busy } = state;
  useEffect(() => {
    if (!autoFocusPath || focused.current || busy || !inputRef.current) return;
    focused.current = true;
    inputRef.current.focus({ preventScroll: true });
    inputRef.current.scrollIntoView({ block: "nearest" });
  }, [autoFocusPath, busy, inputRef]);

  if (!isSettings) {
    if (hideWhenNoReadyAgents && state.readyAgents.length === 0) return null;
    if (!state.source || state.result?.dismissed || state.lastTopicId) return null;
  }

  const summary = buildLegacySummaryLines(state.source?.counts, L);
  if (isSettings) {
    return (
      <LegacyMigrationSettingsView
        state={state} summary={summary}
        configureLabel={configureLabel} onConfigure={onConfigure} onOpenTopic={onOpenTopic}
      />
    );
  }

  const ctaLabel = summary.showReviewOptionsCTA
    ? L("查看可选项", "Review options")
    : L("开始搬家", "Start move");

  return (
    <div className="legacy-migration-banner" aria-busy={!!state.busy}>
      <div className="legacy-copy" role="status">
        <strong>{L("发现旧版 Clowder AI 数据", "Clowder AI data found")}</strong>
        {summary.primary && (
          <div className={`legacy-summary${summary.isZeroRecommended ? " is-muted" : ""}`}>
            {summary.primary}
          </div>
        )}
        {summary.secondary && (
          <div className="legacy-secondary-line">{summary.secondary}</div>
        )}
        {!state.canRun && (
          <div className="legacy-summary">
            {L("搬家需要至少一位就绪成员。", "Set up a ready member to start the move.")}
          </div>
        )}
      </div>
      <div className="legacy-result-ctrl">
        <LegacyLeadPicker
          canRun={state.canRun} readyAgents={state.readyAgents}
          selectedLeadId={state.selectedLeadId} busy={state.busy} onSelect={state.setSelectedLeadId}
        />
        <div className="legacy-actions">
          {state.canRun ? (
            <button type="button" className="btn btn-sm primary" disabled={!!state.busy} onClick={() => state.act("start")}>
              {state.busy === "start" ? L("创建话题中…", "Creating topic…") : ctaLabel}
            </button>
          ) : (
            onConfigure && (
              <button type="button" className="btn btn-sm" onClick={onConfigure}>
                {configureLabel || L("成员设置", "Members")}
              </button>
            )
          )}
          <button type="button" className="btn btn-sm ghost" disabled={!!state.busy} onClick={() => state.act("dismiss")}>
            {L("暂不", "Not now")}
          </button>
        </div>
      </div>
      {state.error && <div className="legacy-error" role="alert">{state.error}</div>}
    </div>
  );
}
