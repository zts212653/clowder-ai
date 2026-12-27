import { Check, ChevronDown, ChevronRight, Copy, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AdapterAccountCapability, type LoginFlowSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  hasInteractiveMenuCue,
  loginAutoOpenKey,
  LOGIN_OUTPUT_STALL_MS,
  shouldAutoExpandLoginOutput,
  terminalLoginCommandForAdapter,
} from "../../lib/loginFlowView";
import { openExternalLink } from "../../lib/openRouter";
import { WorkingIndicator } from "../../ui/WorkingIndicator";

export interface OAuthLoginFlowPanelProps {
  addAdapter: string;
  addCap: AdapterAccountCapability;
  addMethod: string;
  installTarget?: string | null;
  addFlow: LoginFlowSnapshot | null;
  addErr: string;
  lastAddOutput: string;
  showAddOutput: boolean;
  onSelectMethod: (method: string) => void;
  onSetFlow: (next: LoginFlowSnapshot | null) => void;
  onSetErr: (msg: string) => void;
  onToggleOutput: () => void;
  onAutoExpandOutput: () => void;
}

type OAuthCopyKey = "" | "url" | "code" | "cmd";

function useOAuthFlowEffects(addFlow: LoginFlowSnapshot | null, onAutoExpandOutput: () => void) {
  const [autoOpenState, setAutoOpenState] = useState<"idle" | "opened" | "failed">("idle");
  const [copiedKey, setCopiedKey] = useState<OAuthCopyKey>("");
  const [callbackInput, setCallbackInput] = useState("");
  const [addOutputStalled, setAddOutputStalled] = useState(false);

  const autoOpenedFlowKeyRef = useRef("");
  const prevFlowIdRef = useRef<string>(addFlow?.flowId ?? "");

  useEffect(() => {
    const nextId = addFlow?.flowId ?? "";
    if (prevFlowIdRef.current !== nextId) {
      prevFlowIdRef.current = nextId;
      setAutoOpenState("idle");
      autoOpenedFlowKeyRef.current = "";
      setCallbackInput("");
      setAddOutputStalled(false);
    }
  }, [addFlow?.flowId]);

  useEffect(() => {
    if (!addFlow) return;
    const key = loginAutoOpenKey(addFlow, autoOpenedFlowKeyRef.current);
    if (!key) return;
    autoOpenedFlowKeyRef.current = key;
    let cancelled = false;
    void openExternalLink(addFlow.authUrl!, { silent: true }).then((ok) => {
      if (!cancelled) setAutoOpenState(ok ? "opened" : "failed");
    });
    return () => { cancelled = true; };
  }, [addFlow]);

  const needsAddStallWatch = Boolean(
    addFlow &&
      (addFlow.status === "starting" || addFlow.status === "waiting") &&
      addFlow.output?.trim() &&
      !addFlow.authUrl &&
      !addFlow.userCode &&
      !addFlow.browserLaunched,
  );

  useEffect(() => {
    if (!needsAddStallWatch) { setAddOutputStalled(false); return; }
    const timer = window.setTimeout(() => setAddOutputStalled(true), LOGIN_OUTPUT_STALL_MS);
    return () => window.clearTimeout(timer);
  }, [needsAddStallWatch, addFlow?.flowId]);

  useEffect(() => {
    if (addFlow && shouldAutoExpandLoginOutput(addFlow, addOutputStalled)) {
      onAutoExpandOutput();
    }
  }, [addFlow, addOutputStalled, onAutoExpandOutput]);

  const handleOpenAuthURL = useCallback(async (url: string) => {
    const ok = await openExternalLink(url);
    if (ok) setAutoOpenState("opened");
  }, []);

  const handleCopy = useCallback(async (text: string, key: "url" | "code" | "cmd") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((c) => (c === key ? "" : c)), 1800);
    } catch {
      // ignore
    }
  }, []);

  return {
    autoOpenState, copiedKey, callbackInput, setCallbackInput,
    addOutputStalled, handleOpenAuthURL, handleCopy,
  };
}

function OAuthFlowLiveStatus({
  addCap, addFlow, autoOpenState, addOutputStalled, copiedKey,
  callbackInput, onChangeCallback, onSendCallback, onOpenAuthURL, onCopy,
}: {
  addCap: AdapterAccountCapability;
  addFlow: LoginFlowSnapshot;
  autoOpenState: "idle" | "opened" | "failed";
  addOutputStalled: boolean;
  copiedKey: OAuthCopyKey;
  callbackInput: string;
  onChangeCallback: (v: string) => void;
  onSendCallback: () => void;
  onOpenAuthURL: (url: string) => void;
  onCopy: (text: string, key: "url" | "code" | "cmd") => void;
}) {
  const { L } = useI18n();
  const statusText = addFlow.authUrl
    ? addFlow.browserLaunched || autoOpenState === "opened"
      ? L("已在系统浏览器打开授权页，完成后自动保存", "Opened sign-in in your browser; saved automatically once authorized")
      : L("请打开浏览器完成官方授权，完成后自动保存", "Open the sign-in page in your browser; saved automatically once authorized")
    : addFlow.browserLaunched
      ? L(`已在系统浏览器打开 ${addCap.label} 登录页，完成后自动保存`, `Opened ${addCap.label} sign-in in your browser; saved automatically once authorized`)
      : addOutputStalled || hasInteractiveMenuCue(addFlow.output)
        ? L(`已收到 ${addCap.label} 输出但未识别到授权链接，请查看下方日志确认状态`, `Received output from ${addCap.label} without a sign-in link. Check the output below.`)
        : L("正在启动官方 CLI 获取授权链接...", "Starting official CLI to get authorization link...");

  return (
    <div className="acct-flow-live">
      <div className="acct-flow-status">
        {(addFlow.status === "starting" || addFlow.status === "waiting") && (
          <WorkingIndicator tone="inherit" size={13} />
        )}
        <span>{statusText}</span>
      </div>

      {addFlow.userCode && (
        <div className="acct-code-row">
          <span className="acct-user-code">{addFlow.userCode}</span>
          <button type="button" className="btn btn-sm" onClick={() => onCopy(addFlow.userCode!, "code")}>
            {copiedKey === "code" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "code" ? L("已复制", "Copied") : L("复制设备码", "Copy device code")}</span>
          </button>
        </div>
      )}

      {addFlow.authUrl && (
        <div className="acct-url-actions">
          <button type="button" className="btn primary btn-sm" onClick={() => onOpenAuthURL(addFlow.authUrl!)}>
            <ExternalLink size={12} />
            <span>
              {addFlow.browserLaunched || autoOpenState === "opened"
                ? L("重新打开授权页", "Reopen sign-in page")
                : L("打开授权页", "Open sign-in page")}
            </span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            title={L("复制链接到其他浏览器或无痕窗口", "Copy link for another browser or incognito window")}
            onClick={() => onCopy(addFlow.authUrl!, "url")}
          >
            {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "url" ? L("已复制", "Copied") : L("复制链接", "Copy link")}</span>
          </button>
        </div>
      )}

      {addFlow.acceptsInput && (
        <div className="acct-cb-row">
          <input
            className="acct-text-input"
            value={callbackInput}
            onChange={(e) => onChangeCallback(e.target.value)}
            placeholder={L("若需手动粘贴回调 URL 或授权码，贴在此处回车", "Paste callback URL or code here and press Enter")}
            onKeyDown={(e) => { if (e.key === "Enter") onSendCallback(); }}
          />
          <button type="button" className="btn btn-sm" onClick={onSendCallback}>
            {L("提交", "Submit")}
          </button>
        </div>
      )}
    </div>
  );
}

function OAuthFallbackDiagnostics({
  addAdapter, addCap, addMethod, addFlow, addErr, lastAddOutput, showAddOutput, copiedKey, onCopy, onToggleOutput,
}: {
  addAdapter: string;
  addCap: AdapterAccountCapability;
  addMethod: string;
  addFlow: LoginFlowSnapshot | null;
  addErr: string;
  lastAddOutput: string;
  showAddOutput: boolean;
  copiedKey: OAuthCopyKey;
  onCopy: (text: string, key: "url" | "code" | "cmd") => void;
  onToggleOutput: () => void;
}) {
  const { L } = useI18n();
  const outputText = (addFlow?.output || lastAddOutput).trim();
  const fallbackCmd = terminalLoginCommandForAdapter(addAdapter, undefined, addCap.loginMethods, addMethod);
  return (
    <>
      {addErr && <div className="acct-submodal-err">{addErr}</div>}

      {addErr && !addFlow && (
        <div className="login-fallback-cmd">
          <span className="login-fallback-label">
            {addAdapter === "devin"
              ? L("终端登录会替换当前生效账号", "Terminal sign-in replaces the active account")
              : L("终端登录命令", "Terminal command")}
          </span>
          <div className="login-fallback-row">
            <code className="login-fallback-code">{fallbackCmd}</code>
            <button
              type="button"
              className="login-inline-btn"
              onClick={() => onCopy(fallbackCmd, "cmd")}
            >
              {copiedKey === "cmd" ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedKey === "cmd" ? L("已复制", "Copied") : L("复制命令", "Copy")}</span>
            </button>
          </div>
        </div>
      )}

      {Boolean(outputText) && (
        <div className="login-log-wrap">
          <button type="button" className="login-log-toggle" onClick={onToggleOutput}>
            {showAddOutput ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{L("查看 CLI 输出", "View CLI output")}</span>
          </button>
          {showAddOutput && <pre className="login-log-pre">{outputText}</pre>}
        </div>
      )}
    </>
  );
}

export function OAuthLoginFlowPanel({
  addAdapter, addCap, addMethod, installTarget, addFlow, addErr,
  lastAddOutput, showAddOutput, onSelectMethod, onSetFlow, onSetErr,
  onToggleOutput, onAutoExpandOutput,
}: OAuthLoginFlowPanelProps) {
  const { L } = useI18n();
  const fx = useOAuthFlowEffects(addFlow, onAutoExpandOutput);

  const handleSendCallback = async () => {
    if (!addFlow || !fx.callbackInput.trim()) return;
    try {
      const next = await api.sendHarnessLoginInput(addFlow.flowId, fx.callbackInput.trim());
      onSetFlow(next);
      fx.setCallbackInput("");
    } catch (e) {
      onSetErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <div className="acct-flow-box">
        {!installTarget && (addCap.loginMethods?.length ?? 0) > 1 && !addFlow && (
          <div className="acct-method-row">
            {addCap.loginMethods!.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`acct-method-chip${addMethod === m.id ? " is-active" : ""}`}
                onClick={() => onSelectMethod(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>
        )}

        {installTarget ? (
          <div className="acct-flow-desc">
            {L(
              `未检测到 ${addCap.label} CLI，安装后即可使用官方登录。`,
              `Install the ${addCap.label} CLI to use official sign-in.`,
            )}
          </div>
        ) : !addFlow ? (
          <div className="acct-flow-desc">
            {L(
              <>
                将在系统浏览器完成 <code>{addCap.label}</code> 官方授权，完成后自动入库，
                <strong>不影响当前正在使用的账号</strong>。
              </>,
              <>
                Opens official <code>{addCap.label}</code> sign-in in your browser. Saved automatically while{" "}
                <strong>your active account stays intact</strong>.
              </>,
            )}
          </div>
        ) : (
          <OAuthFlowLiveStatus
            addCap={addCap} addFlow={addFlow} autoOpenState={fx.autoOpenState}
            addOutputStalled={fx.addOutputStalled} copiedKey={fx.copiedKey}
            callbackInput={fx.callbackInput} onChangeCallback={fx.setCallbackInput}
            onSendCallback={() => void handleSendCallback()}
            onOpenAuthURL={(u) => void fx.handleOpenAuthURL(u)}
            onCopy={(txt, k) => void fx.handleCopy(txt, k)}
          />
        )}
      </div>

      <OAuthFallbackDiagnostics
        addAdapter={addAdapter} addCap={addCap} addMethod={addMethod} addFlow={addFlow} addErr={addErr}
        lastAddOutput={lastAddOutput} showAddOutput={showAddOutput} copiedKey={fx.copiedKey}
        onCopy={(txt, k) => void fx.handleCopy(txt, k)} onToggleOutput={onToggleOutput}
      />
    </>
  );
}
