import { ChevronRight, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type LibraryInstrSet, type LibraryViewData } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon, groupTwinTargets, type TargetGroup } from "./LibraryAgentIcons";
import { tildePath, type LibraryNotice, type RunLibraryMutation } from "./helpers";
import { InstrSetRow, InstrSetTemplates, NewInstrSetRow } from "./InstructionsSetCards";
import {
  clearInstrOverrides,
  getDirtyInstrSets,
  getInstrSetDraft,
  reconcileInstrOverrides,
  updateInstrOverride,
  type InstrDraft,
  type InstrOverrideMap,
} from "./libraryDrafts";

interface InstructionsTabProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  runMutation: RunLibraryMutation;
}

function useInstructionDrafts({
  data,
  busy,
  setBusy,
  setNotice,
  applyView,
}: Pick<InstructionsTabProps, "data" | "busy" | "setBusy" | "setNotice" | "applyView">) {
  const { L } = useI18n();
  const [overrides, setOverrides] = useState<InstrOverrideMap>({});

  useEffect(() => {
    setOverrides((prev) => reconcileInstrOverrides(prev, data.instrSets));
  }, [data.instrSets]);

  const dirtyInstrSets = useMemo(
    () => getDirtyInstrSets(data.instrSets, overrides),
    [data.instrSets, overrides],
  );

  const handleChangeDraft = useCallback((set: LibraryInstrSet, next: InstrDraft) => {
    setOverrides((prev) => updateInstrOverride(prev, set, next));
  }, []);

  const handleClearOverride = useCallback((id: string) => {
    setOverrides((prev) => clearInstrOverrides(prev, [id]));
  }, []);

  const handleSaveDirtyInstructions = useCallback(async () => {
    if (dirtyInstrSets.length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    const savedIds: string[] = [];
    let lastView: LibraryViewData | null = null;
    let probCount = 0;
    try {
      for (const s of dirtyInstrSets) {
        const d = overrides[s.id];
        if (!d) continue;
        const res = await api.updateLibraryInstrSet(s.id, {
          name: s.id === "default" ? undefined : d.name,
          text: d.text,
        });
        savedIds.push(s.id);
        lastView = res.view;
        probCount = res.view.problems?.length ?? res.sync?.problems?.length ?? 0;
      }
      if (lastView) {
        setOverrides((prev) => clearInstrOverrides(prev, savedIds));
        applyView(lastView);
      }
      if (probCount === 0) {
        setNotice({ kind: "ok", text: L("指令集已保存并同步", "Instruction sets saved and synced") });
      }
    } catch (e) {
      if (lastView) {
        setOverrides((prev) => clearInstrOverrides(prev, savedIds));
        applyView(lastView);
      }
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }, [applyView, busy, dirtyInstrSets, L, overrides, setBusy, setNotice]);

  const handleDiscardDirtyInstructions = useCallback(() => {
    setOverrides({});
  }, []);

  useEffect(() => {
    if (dirtyInstrSets.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveDirtyInstructions();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dirtyInstrSets.length, handleSaveDirtyInstructions]);

  return {
    overrides,
    dirtyInstrSets,
    handleChangeDraft,
    handleClearOverride,
    handleSaveDirtyInstructions,
    handleDiscardDirtyInstructions,
  };
}

interface InstrAgentGroupRowProps {
  group: TargetGroup;
  isOn: boolean;
  isOpen: boolean;
  busy: boolean;
  onToggleOpen: () => void;
  onToggleEnabled: () => void;
}

function InstrAgentGroupRow({
  group: g,
  isOn,
  isOpen,
  busy,
  onToggleOpen,
  onToggleEnabled,
}: InstrAgentGroupRowProps) {
  const { L } = useI18n();
  return (
    <div className="lib-group-item">
      <div
        className={`lib-row is-clickable${isOpen ? " is-open" : ""}${isOn ? "" : " is-dim-icon"}`}
        onClick={onToggleOpen}
      >
        <AgentBrandIcon id={g.primary.id} name={g.primary.name} size={20} className="lib-row-brand" />
        <div className="lib-who">
          <div className="lib-name-line"><span className="lib-name">{g.label}</span></div>
          <div className="lib-sub is-mono">{tildePath(g.primary.instructionsPath)}</div>
        </div>
        <div className="lib-tags">
          {g.overrideExists && (
            <span
              className="lib-tag is-warn"
              title={L(`检测到 ${g.overridePath} 存在，会覆盖主指令文件`, `Detected ${g.overridePath}, which overrides the main instruction file`)}
            >
              {L("存在覆盖文件", "Override file")}
            </span>
          )}
          {g.ownInstrLines > 0 && (
            <span
              className="lib-tag"
              title={L("该文件含你自己的手写内容，猫咖会完整保留", "Contains your own handwritten notes; Clowder preserves them")}
            >
              {L(`自有 ${g.ownInstrLines} 行`, `${g.ownInstrLines} custom lines`)}
            </span>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={isOn}
          aria-label={L(`${g.label} 同步指令`, `Sync instructions for ${g.label}`)}
          className={`toggle-switch lib-switch${isOn ? " is-on" : ""}`}
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onToggleEnabled();
          }}
        />
        <span className="lib-chev"><ChevronRight size={13} /></span>
      </div>

      {isOpen && (
        <div className="lib-detail is-agent-detail" onClick={(e) => e.stopPropagation()}>
          {g.overrideExists && (
            <div className="lib-warn-box">
              {L(
                <>检测到 <span className="lib-mono">{tildePath(g.overridePath)}</span> 非空，{g.primary.name} 会优先读取该文件而忽略主文件。</>,
                <>Detected non-empty <span className="lib-mono">{tildePath(g.overridePath)}</span>; {g.primary.name} reads it instead of the main file.</>,
              )}
            </div>
          )}
          <div className="lib-aside">
            {L("写入位置：", "Target path: ")}<span className="lib-mono">{g.primary.instructionsPath}</span>
          </div>
          {g.ids.length > 1 && (
            <div className="lib-aside">
              {L(`${g.label} 共用同一份全局指令文件，开关会自动保持同步。`, `${g.label} share the same global instruction file and stay toggled together.`)}
            </div>
          )}
          {g.primary.id === "cursor" && (
            <div className="lib-aside">
              {L("Cursor 仅对位于用户主目录下的项目自动加载该规则文件。", "Cursor only auto-loads this rule file for projects inside your home directory.")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface InstrAgentsSectionProps {
  instrAgentGroups: TargetGroup[];
  instrAgents: string[];
  activeSetNames: string[];
  openAgentKey: string | null;
  setOpenAgentKey: (key: string | null) => void;
  busy: boolean;
  onToggleGroup: (g: TargetGroup, turnOn: boolean) => void;
}

function InstrAgentsSection({
  instrAgentGroups,
  instrAgents,
  activeSetNames,
  openAgentKey,
  setOpenAgentKey,
  busy,
  onToggleGroup,
}: InstrAgentsSectionProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="sec-head">
        <span>Agents</span>
        <span className="sec-head-note">
          {activeSetNames.length > 0
            ? L(`正在读取 ${activeSetNames.join("、")}`, `Reading ${activeSetNames.join(", ")}`)
            : L("当前所有指令集均已关闭", "All instruction sets are currently off")}
        </span>
        <span className="sec-head-note is-end">{L("只写标记块之间，保留你手写的内容", "Writes inside marker blocks only; preserves your edits")}</span>
      </div>

      <div className="lib-card">
        {instrAgentGroups.length === 0 ? (
          <div className="lib-none">{L("未检测到支持全局指令文件的本机 Agent。", "No local agents supporting global instruction files detected.")}</div>
        ) : (
          instrAgentGroups.map((g) => {
            const isOn = g.ids.some((id) => instrAgents.includes(id));
            return (
              <InstrAgentGroupRow
                key={g.key}
                group={g}
                isOn={isOn}
                isOpen={openAgentKey === g.key}
                busy={busy}
                onToggleOpen={() => setOpenAgentKey(openAgentKey === g.key ? null : g.key)}
                onToggleEnabled={() => onToggleGroup(g, !isOn)}
              />
            );
          })
        )}
      </div>
    </>
  );
}

function useInstructionsTabDerived(data: LibraryViewData, defaultSetLabel: string) {
  const instrTargets = useMemo(() => data.targets.filter((t) => t.canInstructions), [data]);
  const enabledInstrTargets = useMemo(
    () => instrTargets.filter((t) => (data.instrAgents ?? []).includes(t.id)),
    [instrTargets, data],
  );
  const instrAgentGroups = useMemo(() => {
    const groups = groupTwinTargets(instrTargets);
    const activeSet = new Set(data.instrAgents ?? []);
    return [...groups].sort((a, b) => {
      const aOn = a.ids.some((id) => activeSet.has(id));
      const bOn = b.ids.some((id) => activeSet.has(id));
      return aOn === bOn ? 0 : aOn ? -1 : 1;
    });
  }, [instrTargets, data]);
  const activeSetNames = useMemo(
    () => data.instrSets.filter((s) => s.on).map((s) => s.name || defaultSetLabel),
    [data, defaultSetLabel],
  );
  const missingBuiltinTemplates = useMemo(() => {
    if (!data.builtinInstrTemplates?.length) return [];
    const existingIds = new Set(data.instrSets.map((s) => s.id));
    return data.builtinInstrTemplates.filter((tpl) => !existingIds.has(tpl.id));
  }, [data]);
  return { enabledInstrTargets, instrAgentGroups, activeSetNames, missingBuiltinTemplates };
}

function InstructionsSaveBar({
  dirtyCount,
  busy,
  onDiscard,
  onSave,
}: {
  dirtyCount: number;
  busy: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { L } = useI18n();
  if (dirtyCount === 0) return null;
  return (
    <div className="lib-savebar">
      <span className="lib-savebar-note">
        {L(`有 ${dirtyCount} 处未保存的指令修改`, `${dirtyCount} unsaved instruction edit(s)`)}
      </span>
      <div className="lib-savebar-acts">
        <button type="button" className="btn ghost btn-sm" disabled={busy} onClick={onDiscard}>
          {L("放弃", "Discard")}
        </button>
        <button type="button" className="btn primary btn-sm" disabled={busy} onClick={onSave}>
          {L("保存并同步", "Save & sync")}
        </button>
      </div>
    </div>
  );
}

interface InstructionsSetsCardProps {
  data: LibraryViewData;
  overrides: InstrOverrideMap;
  onChangeDraft: (set: LibraryInstrSet, next: InstrDraft) => void;
  onClearOverride: (id: string) => void;
  enabledInstrTargets: LibraryViewData["targets"];
  missingBuiltinTemplates: NonNullable<LibraryViewData["builtinInstrTemplates"]>;
  busy: boolean;
  runMutation: RunLibraryMutation;
}

function InstructionsSetsCard({
  data,
  overrides,
  onChangeDraft,
  onClearOverride,
  enabledInstrTargets,
  missingBuiltinTemplates,
  busy,
  runMutation,
}: InstructionsSetsCardProps) {
  const { L } = useI18n();
  const [openSetId, setOpenSetId] = useState<string | null>(null);
  const [addingSet, setAddingSet] = useState(false);
  const [confirmRemoveSetId, setConfirmRemoveSetId] = useState<string | null>(null);
  const [confirmResetSetId, setConfirmResetSetId] = useState<string | null>(null);

  const isMac =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const builtinSummaries = new Map(
    (data.builtinInstrTemplates ?? []).map((tpl) => [tpl.id, L(tpl.summary, tpl.summaryEn || tpl.summary)]),
  );

  return (
    <div className="lib-card">
      <div className="sec-head">
        <span>{L("共享指令", "Shared Instructions")}</span>
        <span className="sec-head-note">Markdown · {isMac ? "⌘S" : "Ctrl+S"}</span>
        <span className="sec-head-actions">
          <button type="button" className="btn ghost btn-sm" disabled={addingSet} onClick={() => setAddingSet(true)}>
            <Plus size={13} />
            <span>{L("新建指令集", "New instruction set")}</span>
          </button>
        </span>
      </div>

      {addingSet && (
        <NewInstrSetRow
          busy={busy}
          onCreated={setOpenSetId}
          onClose={() => setAddingSet(false)}
          runMutation={runMutation}
        />
      )}

      {data.instrSets.map((s) => (
        <InstrSetRow
          key={s.id}
          set={s}
          draft={getInstrSetDraft(s, overrides)}
          isOpen={openSetId === s.id}
          busy={busy}
          builtinSummary={builtinSummaries.get(s.id)}
          enabledInstrTargets={enabledInstrTargets}
          confirmRemove={confirmRemoveSetId === s.id}
          confirmReset={confirmResetSetId === s.id}
          onToggleOpen={() => {
            setOpenSetId(openSetId === s.id ? null : s.id);
            setConfirmRemoveSetId(null);
            setConfirmResetSetId(null);
          }}
          onChangeDraft={(next) => onChangeDraft(s, next)}
          onSetConfirmRemove={(val) => setConfirmRemoveSetId(val ? s.id : null)}
          onSetConfirmReset={(val) => setConfirmResetSetId(val ? s.id : null)}
          onRestored={() => onClearOverride(s.id)}
          onDeleted={() => {
            setConfirmRemoveSetId(null);
            setConfirmResetSetId(null);
            setOpenSetId(null);
          }}
          runMutation={runMutation}
        />
      ))}

      <InstrSetTemplates
        templates={missingBuiltinTemplates}
        busy={busy}
        onCreated={setOpenSetId}
        runMutation={runMutation}
      />
    </div>
  );
}

export function InstructionsTab({
  data,
  busy,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: InstructionsTabProps) {
  const { L } = useI18n();
  const [openAgentKey, setOpenAgentKey] = useState<string | null>(null);

  const {
    overrides,
    dirtyInstrSets,
    handleChangeDraft,
    handleClearOverride,
    handleSaveDirtyInstructions,
    handleDiscardDirtyInstructions,
  } = useInstructionDrafts({ data, busy, setBusy, setNotice, applyView });

  const { enabledInstrTargets, instrAgentGroups, activeSetNames, missingBuiltinTemplates } =
    useInstructionsTabDerived(data, L("默认全局指令", "Default Global Instructions"));

  const handleToggleInstrAgentGroup = (g: TargetGroup, turnOn: boolean) => {
    const idSet = new Set(g.ids);
    const current = data.instrAgents ?? [];
    const next = turnOn
      ? Array.from(new Set([...current, ...g.ids]))
      : current.filter((id) => !idSet.has(id));
    void runMutation(() => api.setLibraryInstrAgents(next));
  };

  return (
    <>
      <p className="lib-intro">
        {L(
          "开启中的指令默认在猫咖生效，并同步至下方开启的 Agent。数据目录：",
          "Enabled instructions apply in Clowder by default and sync to the agents enabled below. Data dir: ",
        )}
        <span className="lib-mono">{tildePath(data.dir)}</span>
      </p>

      <InstructionsSetsCard
        data={data}
        overrides={overrides}
        onChangeDraft={handleChangeDraft}
        onClearOverride={handleClearOverride}
        enabledInstrTargets={enabledInstrTargets}
        missingBuiltinTemplates={missingBuiltinTemplates}
        busy={busy}
        runMutation={runMutation}
      />

      <InstrAgentsSection
        instrAgentGroups={instrAgentGroups}
        instrAgents={data.instrAgents ?? []}
        activeSetNames={activeSetNames}
        openAgentKey={openAgentKey}
        setOpenAgentKey={setOpenAgentKey}
        busy={busy}
        onToggleGroup={handleToggleInstrAgentGroup}
      />

      <InstructionsSaveBar
        dirtyCount={dirtyInstrSets.length}
        busy={busy}
        onDiscard={handleDiscardDirtyInstructions}
        onSave={() => void handleSaveDirtyInstructions()}
      />
    </>
  );
}
