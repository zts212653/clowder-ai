import { ChevronDown, Download, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useI18n } from "../../lib/i18n";

export interface PluginAddPrefill {
  key: number;
  source: string;
  subpath: string;
  ref: string;
  showAdvanced: boolean;
}

export interface PluginAddPopoverProps {
  open: boolean;
  prefill: PluginAddPrefill | null;
  addBtnRef: RefObject<HTMLButtonElement | null>;
  view: "installed" | "discover";
  installing: boolean;
  onClose: () => void;
  onGoDiscover: () => void;
  onSubmit: (req: { source: string; subpath?: string; ref?: string }) => Promise<boolean>;
}

interface PluginAddFormProps {
  sourceInputRef: RefObject<HTMLInputElement | null>;
  sourceInput: string;
  setSourceInput: (v: string) => void;
  showAdvanced: boolean;
  setShowAdvanced: (fn: (v: boolean) => boolean) => void;
  subpathInput: string;
  setSubpathInput: (v: string) => void;
  refInput: string;
  setRefInput: (v: string) => void;
  view: "installed" | "discover";
  installing: boolean;
  onGoDiscover: () => void;
  onSubmit: (e: FormEvent) => void;
}

function PluginAddForm({
  sourceInputRef,
  sourceInput,
  setSourceInput,
  showAdvanced,
  setShowAdvanced,
  subpathInput,
  setSubpathInput,
  refInput,
  setRefInput,
  view,
  installing,
  onGoDiscover,
  onSubmit,
}: PluginAddFormProps) {
  const { L } = useI18n();
  return (
    <form className="plg-pop-form" onSubmit={onSubmit}>
      <div className="plg-pop-row">
        <input
          ref={sourceInputRef}
          type="text"
          className="plg-input"
          value={sourceInput}
          onChange={(e) => setSourceInput(e.target.value)}
          placeholder={L("如 zts212653/clowder-ai-plugins", "e.g., zts212653/clowder-ai-plugins")}
          disabled={installing}
        />
        <button
          type="submit"
          className="btn primary btn-sm"
          disabled={installing || !sourceInput.trim()}
        >
          <Download size={12} />
          <span>{installing ? L("安装中…", "Installing…") : L("安装", "Install")}</span>
        </button>
      </div>
      <div className="plg-pop-foot">
        <button
          type="button"
          className="plg-adv-toggle"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          <ChevronDown size={12} className={showAdvanced ? "is-open" : undefined} />
          <span>{L("指定子目录或分支", "Subpath or git ref")}</span>
        </button>
        {view !== "discover" && (
          <button type="button" className="plg-pop-link" onClick={onGoDiscover}>
            {L("去发现页浏览 →", "Browse Discover →")}
          </button>
        )}
      </div>
      {showAdvanced && (
        <div className="plg-adv-fields">
          <input
            type="text"
            className="plg-input is-sm"
            value={subpathInput}
            onChange={(e) => setSubpathInput(e.target.value)}
            placeholder={L("子目录（如 plugins/icode）", "Subpath (e.g., plugins/icode)")}
            disabled={installing}
          />
          <input
            type="text"
            className="plg-input is-sm"
            value={refInput}
            onChange={(e) => setRefInput(e.target.value)}
            placeholder={L("分支 / Tag / Commit", "Branch / Tag / Commit")}
            disabled={installing}
          />
        </div>
      )}
    </form>
  );
}

function usePluginAddPopoverLifecycle(
  open: boolean,
  addBtnRef: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => sourceInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || addBtnRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, addBtnRef]);

  return { popoverRef, sourceInputRef };
}

export function PluginAddPopover({
  open,
  prefill,
  addBtnRef,
  view,
  installing,
  onClose,
  onGoDiscover,
  onSubmit,
}: PluginAddPopoverProps) {
  const { L } = useI18n();
  const [sourceInput, setSourceInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [subpathInput, setSubpathInput] = useState("");
  const [refInput, setRefInput] = useState("");
  const appliedPrefillKeyRef = useRef(0);
  const { popoverRef, sourceInputRef } = usePluginAddPopoverLifecycle(open, addBtnRef, onClose);

  useEffect(() => {
    if (!prefill || prefill.key === appliedPrefillKeyRef.current) return;
    appliedPrefillKeyRef.current = prefill.key;
    setSourceInput(prefill.source);
    setSubpathInput(prefill.subpath);
    setRefInput(prefill.ref);
    setShowAdvanced(prefill.showAdvanced);
  }, [prefill]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const src = sourceInput.trim();
    if (!src || installing) return;
    const ok = await onSubmit({
      source: src,
      subpath: subpathInput.trim() || undefined,
      ref: refInput.trim() || undefined,
    });
    if (ok) {
      setSourceInput("");
      setSubpathInput("");
      setRefInput("");
      setShowAdvanced(false);
    }
  };

  return (
    <div ref={popoverRef} className="plg-add-popover" role="dialog" aria-label={L("添加插件", "Add plugin")}>
      <div className="plg-pop-head">
        <span>{L("从仓库或目录安装", "Install from repo or path")}</span>
        <button
          type="button"
          className="icon-btn plg-pop-close"
          aria-label={L("关闭添加浮层", "Close add popover")}
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>
      <div className="plg-pop-sub">
        {L(
          "支持 GitHub 短写、Git 仓库地址、压缩包 URL 或本机路径（合集仓自动展开）。",
          "Supports GitHub shorthand, Git URLs, archive URLs, or local paths (monorepos expand automatically).",
        )}
      </div>
      <PluginAddForm
        sourceInputRef={sourceInputRef}
        sourceInput={sourceInput}
        setSourceInput={setSourceInput}
        showAdvanced={showAdvanced}
        setShowAdvanced={setShowAdvanced}
        subpathInput={subpathInput}
        setSubpathInput={setSubpathInput}
        refInput={refInput}
        setRefInput={setRefInput}
        view={view}
        installing={installing}
        onGoDiscover={onGoDiscover}
        onSubmit={(e) => void handleSubmit(e)}
      />
    </div>
  );
}
