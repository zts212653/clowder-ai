import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, type Project, type Topic } from "../../lib/api";
import { recoverFocusAfterDisable } from "../../lib/dialogFocus";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import { useDialogFocusTrap } from "../../lib/useDialogFocusTrap";
import { LocalFolderPicker, shortenHomePath } from "../../ui/FolderPickerPopover";
import { SelectField } from "../../ui/SelectField";
import "./TopicProjectDialog.css";

export function restoreTopicProjectFocus(sidebar: HTMLElement, topicId: string, trigger?: HTMLElement | null) {
  const doc = sidebar.ownerDocument;
  if (doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) return;
  const focus = (el?: HTMLElement | null) => {
    if (!el?.isConnected) return false;
    el.focus({ preventScroll: true });
    return doc.activeElement === el;
  };
  if (focus(trigger)) return;
  for (const row of sidebar.querySelectorAll<HTMLElement>('.topic-row[tabindex="0"]:not(.is-archived)')) {
    if (row.dataset.topicId === topicId && focus(row)) return;
  }
  if (!focus(sidebar.querySelector<HTMLElement>(".topic-row.is-selected"))) {
    focus(sidebar.querySelector<HTMLElement>(".sb-new-topic-btn"));
  }
}

interface DialogProps {
  topic: Topic;
  projects: Project[];
  hasFamily: boolean;
  onClose: (saved?: Project) => void;
}

export function TopicProjectDialog({ onSave, onRegisterProjectPath, ...props }: DialogProps & {
  onSave: (topic: Topic, projectId: string) => Promise<Project | undefined>;
  onRegisterProjectPath: (path: string) => Promise<Project>;
}) {
  const { L } = useI18n();
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(dialog, { restoreFocus: false });
  const [selected, setSelected] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  useLayoutEffect(() => {
    if (!saving && dialog.current) recoverFocusAfterDisable(dialog.current);
  }, [saving, props.topic.status, props.projects]);
  const register = async (path: string) => {
    if (!dialog.current) return;
    setSaving(true);
    setFailure("");
    try {
      const project = await onRegisterProjectPath(path);
      if (project.id === props.topic.projects[0]?.id) {
        setFailure(L("这已经是主项目，请选择其他目录。", "This is already the primary project. Choose another folder."));
      } else setSelected(project.id);
    } catch {
      setFailure(L("项目登记失败，请重新选择目录。", "Could not register the project. Choose a folder again."));
    } finally {
      setSaving(false);
    }
  };
  const save = async () => {
    setFailure("");
    setSaving(true);
    try {
      const saved = await onSave(props.topic, selected);
      if (!dialog.current) return;
      if (saved) props.onClose(saved);
      else setFailure(L("主项目未按选择生效，请核对后重选。", "The selected project was not set as primary. Check and choose again."));
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setFailure(status === 404 ? L("话题或项目已不存在，请重新选择。", "Topic or project no longer exists. Choose again.")
        : status === 409 ? L("保存冲突，请核对项目后重试。", "Save conflict. Check the project and retry.")
        : L("项目关联失败，请重试。", "Could not link the project. Please try again."));
    } finally {
      setSaving(false);
    }
  };
  return createPortal(<TopicProjectForm {...props} dialogRef={dialog} selected={selected} saving={saving} failure={failure}
    onRegister={register} onSelect={(id) => { setSelected(id); setFailure(""); }} onConfirm={save} />, document.body);
}

export function TopicProjectForm({
  topic, projects, hasFamily, onClose, dialogRef, selected, saving, failure, onRegister, onSelect, onConfirm,
}: DialogProps & {
  dialogRef: RefObject<HTMLDivElement | null>;
  selected: string;
  saving: boolean;
  failure?: string;
  onRegister: (path: string) => Promise<void>;
  onSelect: (id: string) => void;
  onConfirm: () => void;
}) {
  const { L } = useI18n();
  // Restricted relay clients (mobile) can list projects, but cannot register folders or change a topic's projects.
  if (relayClient.isRestrictedRemoteMode()) return null;
  const primary = topic.projects[0];
  const label = primary ? L("更换主项目", "Change primary project") : L("关联项目", "Link project");
  const options = projects.filter((p) => p.id !== primary?.id).map((p) => ({
    value: p.id, label: `${p.name} · ${shortenHomePath(p.path)}`, keywords: p.path,
    sub: topic.projects.some((ref) => ref.id === p.id) ? L("参考", "Ref") : undefined,
  }));
  const target = projects.find((p) => p.id === selected && p.id !== primary?.id);
  const busy = topic.status === "working";

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (!saving && e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="modal sb-topic-project" role="dialog" aria-modal="true" aria-label={label}
        onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing && !saving) { e.stopPropagation(); onClose(); } }}>
        <header><h3>{label}</h3><strong>{getTopicDisplayTitle(topic.title, L)}</strong></header>
        {options.length > 0 ? <div>
          {/* Close the portaled list when work starts. The chosen project lives in the dialog. */}
          <SelectField key={busy ? "busy" : "idle"} value={selected} options={options} ariaLabel={L("目标项目", "Target project")}
            placeholder={L("选择项目", "Choose project")}
            variant="field" fullWidth searchable disabled={saving || busy} onChange={onSelect} />
          {target && <code>{target.path}</code>}
        </div> : <div>
          {L("暂无其他项目。选择本地目录即可登记为项目，确认后才会关联话题。", "No other projects. Choosing a folder registers it. Confirm to link this topic.")}
          {!saving && !busy && <LocalFolderPicker onSelectPath={onRegister} />}
        </div>}
        {options.length > 0 && <div>
          {L("后续对话将默认在新项目目录中运行。文件保留在原处。", "Future turns use the new project folder by default. Files stay in place.")}
          {primary && <div>{L(`「${primary.name}」将保留为参考项目。`, `“${primary.name}” will remain linked for reference.`)}</div>}
        </div>}
        {options.length > 0 && (topic.groupName || hasFamily) && <div className="sb-project-impact">
          {topic.groupName && <div>{L(`话题将移出「${topic.groupName}」分组。`, `This topic will leave the “${topic.groupName}” group.`)}</div>}
          {hasFamily && <div>{L("父子关系保留。按项目查看时，跨项目的父子话题会分开显示。", "Parent and child topics stay linked. In project view, different projects show them separately.")}</div>}
        </div>}
        {busy && <div role="status">{L("请等话题空闲后再操作", "Wait until the topic is idle.")}</div>}
        {failure && <div role="alert">{failure}</div>}
        <footer>
          <button type="button" className="btn ghost" disabled={saving} onClick={() => onClose()}>{L("取消", "Cancel")}</button>
          <button type="button" className="btn primary" disabled={saving || busy || !target} onClick={onConfirm}>
            {saving ? L("保存中…", "Saving…") : label}
          </button>
        </footer>
      </div>
    </div>
  );
}
