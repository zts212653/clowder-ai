import { ChevronRight, Plus, RotateCcw } from "lucide-react";
import {
  api,
  type LibraryInstrSet,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { isImeComposing } from "../../lib/ime";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "./LibraryAgentIcons";
import { instrSetSummary, type RunLibraryMutation } from "./helpers";

interface InstrSetFooterActionsProps {
  set: LibraryInstrSet;
  busy: boolean;
  confirmRemove: boolean;
  confirmReset: boolean;
  onSetConfirmRemove: (val: boolean) => void;
  onSetConfirmReset: (val: boolean) => void;
  onRestored: () => void;
  onDeleted: () => void;
  runMutation: RunLibraryMutation;
}

function InstrSetFooterActions({
  set: s,
  busy,
  confirmRemove,
  confirmReset,
  onSetConfirmRemove,
  onSetConfirmReset,
  onRestored,
  onDeleted,
  runMutation,
}: InstrSetFooterActionsProps) {
  const { L } = useI18n();
  return (
    <div className="lib-detail-acts">
      {s.builtin &&
        (confirmReset ? (
          <>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={busy}
              onClick={async () => {
                onSetConfirmReset(false);
                const res = await runMutation(
                  () => api.restoreLibraryBuiltinInstrSet(s.id),
                  L(`已恢复「${s.name}」为默认模板`, `Restored "${s.name}" to default template`),
                );
                if (res) onRestored();
              }}
            >
              {L("确认恢复默认模板", "Confirm restore template")}
            </button>
            <button type="button" className="btn ghost btn-sm" onClick={() => onSetConfirmReset(false)}>
              {L("取消", "Cancel")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={busy}
            onClick={() => {
              onSetConfirmRemove(false);
              onSetConfirmReset(true);
            }}
          >
            <RotateCcw size={12} />
            <span>{L("恢复默认模板", "Restore default template")}</span>
          </button>
        ))}
      {confirmRemove ? (
        <>
          <button
            type="button"
            className="btn danger-fill btn-sm"
            disabled={busy}
            onClick={() => {
              onDeleted();
              void runMutation(
                () => api.deleteLibraryInstrSet(s.id),
                L(`已删除指令集「${s.name}」`, `Deleted instruction set "${s.name}"`),
              );
            }}
          >
            {L(`确认删除「${s.name}」及其正文`, `Confirm delete "${s.name}" and its content`)}
          </button>
          <button type="button" className="btn ghost btn-sm" onClick={() => onSetConfirmRemove(false)}>
            {L("取消", "Cancel")}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn danger-ghost btn-sm"
          disabled={busy}
          onClick={() => {
            onSetConfirmReset(false);
            onSetConfirmRemove(true);
          }}
        >
          {L("删除指令集", "Delete set")}
        </button>
      )}
    </div>
  );
}

export interface InstrSetRowProps {
  set: LibraryInstrSet;
  draft: { name: string; text: string };
  isOpen: boolean;
  busy: boolean;
  builtinSummary?: string;
  enabledInstrTargets: LibraryTargetInfo[];
  confirmRemove: boolean;
  confirmReset: boolean;
  onToggleOpen: () => void;
  onChangeDraft: (next: { name: string; text: string }) => void;
  onSetConfirmRemove: (val: boolean) => void;
  onSetConfirmReset: (val: boolean) => void;
  onRestored: () => void;
  onDeleted: () => void;
  runMutation: RunLibraryMutation;
}

interface InstrSetDetailProps {
  set: LibraryInstrSet;
  draft: { name: string; text: string };
  busy: boolean;
  enabledInstrTargets: LibraryTargetInfo[];
  given: string[];
  coversAllEnabled: boolean;
  setAgents: string[];
  confirmRemove: boolean;
  confirmReset: boolean;
  onChangeDraft: (next: { name: string; text: string }) => void;
  onUpdateAgents: (next: string[], allSelected?: boolean) => void;
  onSetConfirmRemove: (val: boolean) => void;
  onSetConfirmReset: (val: boolean) => void;
  onRestored: () => void;
  onDeleted: () => void;
  runMutation: RunLibraryMutation;
}

function InstrSetDetail({
  set: s,
  draft,
  busy,
  enabledInstrTargets,
  given,
  coversAllEnabled,
  setAgents,
  confirmRemove,
  confirmReset,
  onChangeDraft,
  onUpdateAgents,
  onSetConfirmRemove,
  onSetConfirmReset,
  onRestored,
  onDeleted,
  runMutation,
}: InstrSetDetailProps) {
  const { L } = useI18n();
  return (
    <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
      <div className="lib-detail-top">
        {s.id !== "default" ? (
          <input
            className="lib-input lib-setname"
            value={draft.name}
            onChange={(e) => onChangeDraft({ ...draft, name: e.target.value })}
            placeholder={L("指令集名称", "Instruction set name")}
          />
        ) : (
          <span className="lib-lab">{L(`主指令集 · ${s.lines} 行`, `Main set · ${s.lines} lines`)}</span>
        )}
        {s.id !== "default" && <span className="lib-lab">{L(`${s.lines} 行`, `${s.lines} lines`)}</span>}
      </div>

      <textarea
        className="lib-textarea"
        value={draft.text}
        spellCheck={false}
        onChange={(e) => onChangeDraft({ ...draft, text: e.target.value })}
        placeholder={L("写所有 Agent 共同遵守的规则、代码风格、工作流或人物画像...", "Write shared rules, coding style, workflows, or persona for all agents...")}
      />

      {s.on && enabledInstrTargets.length > 0 && (
        <div className="lib-detail-row-head">
          <span className="lib-lab">
            {coversAllEnabled
              ? L("分发给下方全部已开启的 Agent", "Synced to all enabled agents below")
              : L(
                  `仅分发给已点亮的 Agent（${given.length}/${enabledInstrTargets.length}）`,
                  `Synced only to selected agents (${given.length}/${enabledInstrTargets.length})`,
                )}
          </span>
          <AgentHandChips
            targets={enabledInstrTargets}
            selected={given}
            instructions
            allAgents={!s.picked && setAgents.length === 0}
            disabled={busy}
            onChange={onUpdateAgents}
          />
        </div>
      )}

      {s.id !== "default" && (
        <InstrSetFooterActions
          set={s}
          busy={busy}
          confirmRemove={confirmRemove}
          confirmReset={confirmReset}
          onSetConfirmRemove={onSetConfirmRemove}
          onSetConfirmReset={onSetConfirmReset}
          onRestored={onRestored}
          onDeleted={onDeleted}
          runMutation={runMutation}
        />
      )}
    </div>
  );
}

export function InstrSetRow(props: InstrSetRowProps) {
  const {
    set: s,
    draft,
    isOpen,
    busy,
    builtinSummary,
    enabledInstrTargets,
    onToggleOpen,
    runMutation,
  } = props;
  const { L } = useI18n();
  const dirty = draft.text !== s.text || draft.name !== s.name;
  const summary = instrSetSummary(draft.text, s.builtin ? builtinSummary : undefined);
  const setAgents = s.agents ?? [];
  const enabledIds = new Set(enabledInstrTargets.map((t) => t.id));
  const given = setAgents.filter((id) => enabledIds.has(id));
  const coversAllEnabled =
    enabledInstrTargets.length > 0 &&
    ((!s.picked && given.length === 0) ||
      enabledInstrTargets.every((t) => given.includes(t.id)));
  const showInlineHand = s.on && enabledInstrTargets.length > 0 && !coversAllEnabled;

  const updateAgents = (next: string[], allSelected?: boolean) =>
    void runMutation(() =>
      api.updateLibraryInstrSet(s.id, {
        agents: allSelected ? [] : next,
        picked: !allSelected,
      }),
    );

  return (
    <div className="lib-group-item">
      <div
        className={`lib-row is-clickable is-stacked lib-set${isOpen ? " is-open" : ""}${s.on ? " is-on" : ""}`}
        onClick={onToggleOpen}
      >
        <div className="lib-row-main">
          <div className="lib-who">
            <div className="lib-name-line">
              <span className="lib-name">{s.name || L("默认全局指令", "Default Global Instructions")}</span>
            </div>
            <div className="lib-sub">{summary || L("空白", "Empty")}</div>
          </div>
          <div className="lib-row-end">
            {dirty && (
              <div className="lib-tags">
                <span className="lib-tag is-warn">{L("未保存", "Unsaved")}</span>
              </div>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={s.on}
              aria-label={L(`开关 ${s.name || "默认全局指令"}`, `Toggle ${s.name || "Default Global Instructions"}`)}
              className={`toggle-switch lib-switch${s.on ? " is-on" : ""}`}
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                void runMutation(() => api.updateLibraryInstrSet(s.id, { on: !s.on }));
              }}
            />
            <span className="lib-chev"><ChevronRight size={13} /></span>
          </div>
        </div>
        {showInlineHand && (
          <div className="lib-row-foot is-no-glyph">
            <AgentHandChips
              targets={enabledInstrTargets}
              selected={given}
              instructions
              allAgents={!s.picked && setAgents.length === 0}
              disabled={busy}
              onChange={updateAgents}
            />
          </div>
        )}
      </div>

      {isOpen && (
        <InstrSetDetail
          {...props}
          given={given}
          coversAllEnabled={coversAllEnabled}
          setAgents={setAgents}
          onUpdateAgents={updateAgents}
        />
      )}
    </div>
  );
}

export interface AddInstrSetControlProps {
  addingSet: boolean;
  setAddingSet: (val: boolean) => void;
  newSetName: string;
  setNewSetName: (val: string) => void;
  missingBuiltinTemplates: NonNullable<LibraryViewData["builtinInstrTemplates"]>;
  busy: boolean;
  onCreated: (id: string) => void;
  runMutation: RunLibraryMutation;
}

export function AddInstrSetControl({
  addingSet,
  setAddingSet,
  newSetName,
  setNewSetName,
  missingBuiltinTemplates,
  busy,
  onCreated,
  runMutation,
}: AddInstrSetControlProps) {
  const { L } = useI18n();
  const submitCreate = async () => {
    const name = newSetName.trim();
    if (!name || busy) return;
    const res = await runMutation(
      () => api.createLibraryInstrSet({ name, text: "", on: true }),
      L(`已创建指令集「${name}」`, `Created instruction set "${name}"`),
    );
    if (res) {
      const created = res.view.instrSets.find((x) => x.name === name);
      if (created) onCreated(created.id);
      setNewSetName("");
      setAddingSet(false);
    }
  };

  if (addingSet) {
    return (
      <div className="lib-row lib-setnew">
        <input
          className="lib-input lib-setname-grow"
          autoFocus
          value={newSetName}
          onChange={(e) => setNewSetName(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Escape") {
              setAddingSet(false);
              setNewSetName("");
            } else if (e.key === "Enter") {
              void submitCreate();
            }
          }}
          placeholder={L("输入名称，例如：代码风格、人物画像...", "Enter a name, e.g. Coding Style, Persona...")}
        />
        <button
          type="button"
          className="btn ghost btn-sm"
          onClick={() => { setAddingSet(false); setNewSetName(""); }}
        >
          {L("取消", "Cancel")}
        </button>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={busy || !newSetName.trim()}
          onClick={() => void submitCreate()}
        >
          {L("添加", "Add")}
        </button>
      </div>
    );
  }

  return (
    <div className="lib-setadd">
      <button type="button" className="lib-action-link" onClick={() => setAddingSet(true)}>
        <Plus size={13} />
        <span>{L("新建指令集", "New instruction set")}</span>
      </button>
      {missingBuiltinTemplates.length > 0 && (
        <div className="lib-setadd-presets">
          <span className="lib-setadd-presets-label">{L("内置模板：", "Built-in templates:")}</span>
          {missingBuiltinTemplates.map((tpl) => {
            const tplName = L(tpl.name, tpl.nameEn || tpl.name);
            const tplSummary = L(tpl.summary, tpl.summaryEn || tpl.summary);
            return (
              <button
                key={tpl.id}
                type="button"
                className="lib-action-link is-preset"
                disabled={busy}
                title={tplSummary}
                onClick={async () => {
                  const res = await runMutation(
                    () => api.restoreLibraryBuiltinInstrSet(tpl.id),
                    L(`已添加内置指令集「${tplName}」`, `Added built-in instruction set "${tplName}"`),
                  );
                  if (res) onCreated(tpl.id);
                }}
              >
                <RotateCcw size={12} />
                <span>{tplName}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
