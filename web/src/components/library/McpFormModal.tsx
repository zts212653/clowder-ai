import { X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "./LibraryAgentIcons";
import { SelectField } from "../../ui/SelectField";
import {
  getMcpTransportOptions,
  type RunLibraryMutation,
} from "./helpers";
import {
  buildMcpFormState,
  EMPTY_MCP_FORM,
  hasMultilineArgs,
  hasNonLosslessKV,
  resolveMcpServerPayload,
  type McpDirtyFields,
  type McpEditableField,
  type McpFormState,
} from "./mcpFormSerializer";

export type McpFormTarget =
  | { mode: "new" }
  | { mode: "edit"; server: LibraryMCPServer };

interface McpFormModalProps {
  target: McpFormTarget | null;
  data: LibraryViewData;
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  onClose: () => void;
  runMutation: RunLibraryMutation;
}

interface McpTransportFieldsProps {
  form: McpFormState;
  existing?: LibraryMCPServer;
  patchForm: (patch: Partial<McpFormState>, field: McpEditableField) => void;
}

function McpTransportFields({ form, existing, patchForm }: McpTransportFieldsProps) {
  const { L } = useI18n();
  const multilineArgs = hasMultilineArgs(existing?.args);
  const nonLosslessEnv = hasNonLosslessKV(existing?.env);
  const nonLosslessHeaders = hasNonLosslessKV(existing?.headers);
  const readOnlyHint = L(
    "此字段只读，可复制。保存其他修改时会保留原值。",
    "This field is read-only and copyable. Saving other changes preserves the original value.",
  );

  if (form.transport === "stdio") {
    return (
      <>
        <div className="lib-field is-full">
          <label>{L("命令（command）", "Command")}</label>
          <input
            className="lib-input is-mono-input"
            value={form.command}
            onChange={(e) => patchForm({ command: e.target.value }, "command")}
            placeholder={L("npx 或 /usr/local/bin/obscura", "npx or /usr/local/bin/obscura")}
          />
        </div>
        <div className="lib-field">
          <label>{L("参数（每行一个 arg）", "Arguments (one per line)")}</label>
          <textarea
            className="lib-textarea"
            style={{ minHeight: 84 }}
            value={form.argsText}
            readOnly={multilineArgs}
            onChange={(e) => {
              if (!multilineArgs) patchForm({ argsText: e.target.value }, "args");
            }}
            placeholder={"-y\nchrome-devtools-mcp@latest"}
          />
          {multilineArgs && (
            <div className="lib-banner is-warn" style={{ marginTop: 4 }}>
              <span>{readOnlyHint}</span>
            </div>
          )}
        </div>
        <div className="lib-field">
          <label>{L("环境变量（每行 KEY=VALUE）", "Environment (KEY=VALUE per line)")}</label>
          <textarea
            className="lib-textarea"
            style={{ minHeight: 84 }}
            value={form.envText}
            readOnly={nonLosslessEnv}
            onChange={(e) => {
              if (!nonLosslessEnv) patchForm({ envText: e.target.value }, "env");
            }}
            placeholder={"DO_NOT_TRACK=1\nAPI_KEY=${API_KEY}"}
          />
          {nonLosslessEnv && (
            <div className="lib-banner is-warn" style={{ marginTop: 4 }}>
              <span>{readOnlyHint}</span>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      <div className="lib-field is-full">
        <label>{L("服务器 URL", "Server URL")}</label>
        <input
          className="lib-input is-mono-input"
          value={form.url}
          onChange={(e) => patchForm({ url: e.target.value }, "url")}
          placeholder="https://example.com/mcp"
        />
      </div>
      <div className="lib-field is-full">
        <label>{L("请求头（每行 KEY=VALUE）", "Headers (KEY=VALUE per line)")}</label>
        <textarea
          className="lib-textarea"
          style={{ minHeight: 72 }}
          value={form.headersText}
          readOnly={nonLosslessHeaders}
          onChange={(e) => {
            if (!nonLosslessHeaders) patchForm({ headersText: e.target.value }, "headers");
          }}
          placeholder="Authorization=Bearer ${TOKEN}"
        />
        {nonLosslessHeaders && (
          <div className="lib-banner is-warn" style={{ marginTop: 4 }}>
            <span>{readOnlyHint}</span>
          </div>
        )}
      </div>
    </>
  );
}

function McpFormFields({
  form,
  existing,
  mcpTargets,
  patchForm,
}: {
  form: McpFormState;
  existing?: LibraryMCPServer;
  mcpTargets: LibraryTargetInfo[];
  patchForm: (patch: Partial<McpFormState>, field: McpEditableField) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="lib-form-grid">
      <div className="lib-field">
        <label>{L("名称", "Name")}</label>
        <input
          className="lib-input"
          value={form.name}
          disabled={Boolean(form.editingName)}
          onChange={(e) => patchForm({ name: e.target.value }, "name")}
          placeholder={L("例如：chrome-devtools", "e.g. chrome-devtools")}
        />
      </div>
      <div className="lib-field">
        <label>{L("传输方式", "Transport")}</label>
        <SelectField
          variant="field"
          ariaLabel={L("传输方式", "Transport")}
          value={form.transport}
          options={getMcpTransportOptions(L)}
          onChange={(transport) => patchForm({ transport }, "transport")}
        />
      </div>

      <McpTransportFields form={form} existing={existing} patchForm={patchForm} />

      <div className="lib-field is-full">
        <label>{L("备注（可选）", "Note (optional)")}</label>
        <input
          className="lib-input"
          value={form.note}
          onChange={(e) => patchForm({ note: e.target.value }, "note")}
          placeholder={L("说明这个 MCP 用来做什么...", "Describe what this MCP does...")}
        />
      </div>

      <div className="lib-field is-full">
        <label>{L("分发给哪些 Agent", "Assign to agents")}</label>
        <AgentHandChips
          variant="bar"
          targets={mcpTargets}
          selected={form.scope.agents}
          allAgents={form.scope.allAgents}
          onChange={(agents, all) => patchForm({ scope: { agents, allAgents: Boolean(all) } }, "scope")}
        />
      </div>
    </div>
  );
}

export function McpFormModal({
  target,
  data,
  mcpTargets,
  busy,
  onClose,
  runMutation,
}: McpFormModalProps) {
  const { L } = useI18n();
  const [form, setForm] = useState<McpFormState>(EMPTY_MCP_FORM);
  const [dirty, setDirty] = useState<McpDirtyFields>({});
  const [formError, setFormError] = useState("");
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  const [loadedServer, setLoadedServer] = useState<LibraryMCPServer | undefined>(undefined);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setForm(buildMcpFormState(target.mode, target.mode === "edit" ? target.server : undefined));
    setDirty({});
    setFormError("");
    setDetailLoadFailed(false);
    setLoadedServer(undefined);

    if (target.mode !== "edit") {
      setLoadingDetail(false);
      return;
    }

    setLoadingDetail(true);
    api
      .getLibraryMCP(target.server.name)
      .then((full) => {
        if (cancelled) return;
        setLoadedServer(full);
        setForm(buildMcpFormState("edit", full));
        setDirty({});
        setLoadingDetail(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadingDetail(false);
        setDetailLoadFailed(true);
        const detail = err instanceof Error ? err.message : String(err);
        setFormError(
          L(
            `无法读取 MCP 完整配置：${detail}`,
            `Failed to load full MCP configuration: ${detail}`,
          ),
        );
      });

    return () => {
      cancelled = true;
    };
  }, [target, L]);

  if (!target) return null;

  const patchForm = (patch: Partial<McpFormState>, field: McpEditableField) => {
    if (!detailLoadFailed) setFormError("");
    setDirty((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSaveMCP = async () => {
    if (loadingDetail || detailLoadFailed) return;
    setFormError("");
    const existing = loadedServer ?? data.mcp.find((m) => m.name === form.editingName);
    const resolved = resolveMcpServerPayload(form, existing, dirty);
    if (!resolved.ok) {
      setFormError(resolved.error);
      return;
    }
    const srv = resolved.payload;
    const res = await runMutation(
      () => api.upsertLibraryMCP(srv),
      L(`已保存 MCP「${srv.name}」并同步`, `Saved and synced MCP "${srv.name}"`),
      { onError: setFormError },
    );
    if (res) onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head lib-modal-head">
          <span className="modal-title">
            {form.editingName
              ? L(`编辑 MCP · ${form.editingName}`, `Edit MCP · ${form.editingName}`)
              : L("添加 MCP 服务器", "Add MCP Server")}
          </span>
          <button type="button" className="lib-icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        {!detailLoadFailed && (
          <div className="modal-body lib-modal-body">
            {loadingDetail ? (
              <div className="lib-banner" role="status">
                <span>{L("正在加载 MCP 完整配置…", "Loading full MCP configuration…")}</span>
              </div>
            ) : (
              <McpFormFields form={form} existing={loadedServer} mcpTargets={mcpTargets} patchForm={patchForm} />
            )}
          </div>
        )}
        {formError && (
          <div
            className="lib-banner is-err"
            role="alert"
            style={{ margin: detailLoadFailed ? "16px" : "0 16px 12px", flexShrink: 0 }}
          >
            <span>{formError}</span>
          </div>
        )}
        <div className="modal-foot lib-modal-foot is-split">
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={form.local}
              disabled={busy || loadingDetail || detailLoadFailed}
              onChange={(e) => patchForm({ local: e.target.checked }, "local")}
            />
            <span>{L("仅本机有效（local）", "Local only")}</span>
          </label>
          <div className="lib-modal-foot-acts">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={busy || loadingDetail || detailLoadFailed || !form.name.trim()}
              onClick={() => void handleSaveMCP()}
            >
              {L("保存并同步", "Save & sync")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
