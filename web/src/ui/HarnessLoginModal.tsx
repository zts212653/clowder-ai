import { WorkingIndicator } from "./WorkingIndicator";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type DetectedHarness,
  type LoginFlowSnapshot,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  hasInteractiveMenuCue,
  loginAutoOpenKey,
  LOGIN_OUTPUT_STALL_MS,
  shouldAutoExpandLoginOutput,
  terminalLoginCommandForAdapter,
} from "../lib/loginFlowView";
import { openExternalLink } from "../lib/openRouter";
import { useDialogFocusTrap } from "../lib/useDialogFocusTrap";
import { HarnessGlyph, getHarnessInfo } from "./AgentAvatar";
import "./HarnessLoginModal.css";

export interface HarnessLoginRequest {
  adapter: string;
  topicId?: string;
  agentId?: string;
  agentName?: string;
  reason?: string;
}

interface HarnessLoginModalProps {
  request: HarnessLoginRequest;
  onClose: () => void;
  onLoginSucceeded?: (adapter: string) => void;
  onRetryAgent?: (topicId: string, agentId: string) => Promise<void> | void;
}

type CopyKey = "" | "url" | "code" | "cmd";

interface HarnessLoginWatchersParams {
  adapter: string;
  flow: LoginFlowSnapshot | null;
  setFlow: React.Dispatch<React.SetStateAction<LoginFlowSnapshot | null>>;
  outputStalled: boolean;
  setOutputStalled: React.Dispatch<React.SetStateAction<boolean>>;
  setAutoOpenState: React.Dispatch<React.SetStateAction<"idle" | "opened" | "failed">>;
  setShowOutput: React.Dispatch<React.SetStateAction<boolean>>;
  activeFlowIdRef: React.RefObject<string>;
  autoOpenedFlowKeyRef: React.RefObject<string>;
  notifiedSuccessRef: React.RefObject<boolean>;
  userToggledOutputRef: React.RefObject<boolean>;
  onLoginSucceeded?: (adapter: string) => void;
}

function useHarnessLoginFlowWatchers({
  adapter, flow, setFlow, outputStalled, setOutputStalled, setAutoOpenState, setShowOutput,
  activeFlowIdRef, autoOpenedFlowKeyRef, notifiedSuccessRef, userToggledOutputRef, onLoginSucceeded,
}: HarnessLoginWatchersParams) {
  useEffect(() => {
    if (!flow) return;
    if (flow.status !== "starting" && flow.status !== "waiting") {
      if (flow.status === "succeeded" && !notifiedSuccessRef.current) {
        notifiedSuccessRef.current = true;
        activeFlowIdRef.current = "";
        onLoginSucceeded?.(adapter);
      } else if (flow.status !== "succeeded") {
        activeFlowIdRef.current = "";
      }
      return;
    }
    const timer = window.setInterval(() => {
      api
        .getHarnessLogin(flow.flowId)
        .then((next) => setFlow((prev) => (prev && prev.flowId === next.flowId ? next : prev)))
        .catch(() => {});
    }, 650);
    return () => window.clearInterval(timer);
  }, [flow, onLoginSucceeded, adapter, activeFlowIdRef, notifiedSuccessRef, setFlow]);

  useEffect(() => {
    if (!flow) return;
    const key = loginAutoOpenKey(flow, autoOpenedFlowKeyRef.current);
    if (!key) return;
    autoOpenedFlowKeyRef.current = key;
    let cancelled = false;
    void openExternalLink(flow.authUrl!, { silent: true }).then((ok) => {
      if (!cancelled) setAutoOpenState(ok ? "opened" : "failed");
    });
    return () => { cancelled = true; };
  }, [flow, autoOpenedFlowKeyRef, setAutoOpenState]);

  const isRunning = flow?.status === "starting" || flow?.status === "waiting";
  const needsStallWatch = Boolean(
    isRunning && flow?.output?.trim() && !flow?.authUrl && !flow?.userCode && !flow?.browserLaunched,
  );
  useEffect(() => {
    if (!needsStallWatch) { setOutputStalled(false); return; }
    const timer = window.setTimeout(() => setOutputStalled(true), LOGIN_OUTPUT_STALL_MS);
    return () => window.clearTimeout(timer);
  }, [needsStallWatch, flow?.flowId, setOutputStalled]);

  useEffect(() => {
    if (!userToggledOutputRef.current && shouldAutoExpandLoginOutput(flow, outputStalled)) {
      setShowOutput(true);
    }
  }, [flow, outputStalled, userToggledOutputRef, setShowOutput]);

  return isRunning;
}

function useHarnessLoginFlow(
  adapter: string,
  onLoginSucceeded?: (adapter: string) => void,
) {
  const [harness, setHarness] = useState<DetectedHarness | null>(null);
  const [loadingHarness, setLoadingHarness] = useState(true);
  const [selectedMethod, setSelectedMethod] = useState<string>("");
  const [flow, setFlow] = useState<LoginFlowSnapshot | null>(null);
  const [startErr, setStartErr] = useState("");
  const [showOutput, setShowOutput] = useState(false);
  const [outputStalled, setOutputStalled] = useState(false);
  const [autoOpenState, setAutoOpenState] = useState<"idle" | "opened" | "failed">("idle");

  const activeFlowIdRef = useRef<string>("");
  const autoOpenedFlowKeyRef = useRef<string>("");
  const notifiedSuccessRef = useRef<boolean>(false);
  const userToggledOutputRef = useRef<boolean>(false);

  const cancelActiveFlow = useCallback(async () => {
    const fid = activeFlowIdRef.current;
    if (!fid) return;
    activeFlowIdRef.current = "";
    try {
      await api.cancelHarnessLogin(fid);
    } catch {
      // ignore already-finished flow
    }
  }, []);

  const launchFlow = useCallback(
    async (adapterId: string, methodId?: string) => {
      await cancelActiveFlow();
      setStartErr("");
      setShowOutput(false);
      setOutputStalled(false);
      setAutoOpenState("idle");
      autoOpenedFlowKeyRef.current = "";
      notifiedSuccessRef.current = false;
      userToggledOutputRef.current = false;
      try {
        const snap = await api.startHarnessLogin(adapterId, methodId || undefined);
        activeFlowIdRef.current = snap.flowId;
        setFlow(snap);
        setSelectedMethod(snap.method);
      } catch (e) {
        setFlow(null);
        setStartErr(e instanceof Error ? e.message : String(e));
      }
    },
    [cancelActiveFlow],
  );

  useEffect(() => {
    let cancelled = false;
    setLoadingHarness(true);
    setFlow(null);
    setStartErr("");
    notifiedSuccessRef.current = false;
    api
      .listHarnesses(false)
      .then((list) => {
        if (cancelled) return;
        const found = list.find((h) => h.id === adapter) ?? null;
        setHarness(found);
        setLoadingHarness(false);
        if (found?.installed && found.canLogin) {
          const defaultMethod = found.loginMethods?.[0]?.id ?? "";
          setSelectedMethod(defaultMethod);
          void launchFlow(adapter, defaultMethod);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setLoadingHarness(false);
        setStartErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
      void cancelActiveFlow();
    };
  }, [adapter, launchFlow, cancelActiveFlow]);

  const isRunning = useHarnessLoginFlowWatchers({
    adapter, flow, setFlow, outputStalled, setOutputStalled, setAutoOpenState, setShowOutput,
    activeFlowIdRef, autoOpenedFlowKeyRef, notifiedSuccessRef, userToggledOutputRef, onLoginSucceeded,
  });

  return {
    harness, loadingHarness, selectedMethod, setSelectedMethod, flow, setFlow,
    startErr, showOutput, setShowOutput, outputStalled, autoOpenState, setAutoOpenState,
    userToggledOutputRef, cancelActiveFlow, launchFlow, isRunning,
  };
}

interface HarnessLoginRunningSectionProps {
  label: string;
  flow: LoginFlowSnapshot | null;
  isRunning: boolean;
  autoOpenState: "idle" | "opened" | "failed";
  outputStalled: boolean;
  copiedKey: CopyKey;
  callbackInput: string;
  setCallbackInput: (v: string) => void;
  sendingInput: boolean;
  inputErr: string;
  onOpenAuthURL: (url: string) => void;
  onCopy: (key: "url" | "code" | "cmd", text: string) => void;
  onSubmitCallback: (e: React.FormEvent) => void;
}

function HarnessLoginRunningSection({
  label, flow, isRunning, autoOpenState, outputStalled, copiedKey,
  callbackInput, setCallbackInput, sendingInput, inputErr,
  onOpenAuthURL, onCopy, onSubmitCallback,
}: HarnessLoginRunningSectionProps) {
  const { L } = useI18n();
  const statusText = flow?.authUrl
    ? flow.browserLaunched || autoOpenState === "opened"
      ? L("已在系统浏览器打开授权页，完成后会自动更新", "Opened sign-in in your browser; this updates automatically once authorized")
      : flow.method === "device"
        ? L("请在浏览器打开授权页并核对设备码，完成后会自动生效", "Open the sign-in page in your browser and confirm the device code. This will update automatically.")
        : L("请打开浏览器完成授权，成功后此处会自动更新", "Open the sign-in page in your browser. This dialog will update automatically.")
    : flow?.browserLaunched
      ? L(`已在系统浏览器打开 ${label} 登录页，请在浏览器完成授权，成功后此处会自动更新`, `Opened ${label} sign-in in your browser. Complete authorization there — this dialog will update automatically.`)
      : outputStalled || hasInteractiveMenuCue(flow?.output)
        ? L(`已收到 ${label} 输出但未识别到登录链接，请查看下方日志确认状态`, `Received output from ${label} without a sign-in link. Check the output below.`)
        : L(`正在向 ${label} 请求登录链接...`, `Requesting sign-in link from ${label}…`);

  return (
    <>
      <div className="login-status-row">
        <WorkingIndicator tone="inherit" size={15} />
        <span>{statusText}</span>
      </div>

      {flow?.userCode && (
        <div className="login-code-card">
          <div className="login-code-label">{L("设备验证码", "Device code")}</div>
          <div className="login-code-row">
            <code className="login-code-value">{flow.userCode}</code>
            <button type="button" className="login-inline-btn" onClick={() => onCopy("code", flow.userCode!)}>
              {copiedKey === "code" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedKey === "code" ? L("已复制", "Copied") : L("复制", "Copy")}</span>
            </button>
          </div>
        </div>
      )}

      {flow?.authUrl && (
        <div className="login-url-actions">
          <button type="button" className="btn primary login-open-btn" onClick={() => onOpenAuthURL(flow.authUrl!)}>
            <ExternalLink size={14} />
            <span>
              {flow.browserLaunched || autoOpenState === "opened"
                ? L("重新打开授权页", "Reopen sign-in page")
                : L("打开授权页", "Open sign-in page")}
            </span>
          </button>
          <button
            type="button"
            className="btn login-copy-btn"
            title={L("复制链接到其他浏览器或无痕窗口", "Copy link for another browser or incognito window")}
            onClick={() => onCopy("url", flow.authUrl!)}
          >
            {copiedKey === "url" ? <Check size={13} /> : <Copy size={13} />}
            <span>{copiedKey === "url" ? L("已复制", "Copied") : L("复制链接", "Copy link")}</span>
          </button>
        </div>
      )}

      {flow?.acceptsInput && isRunning && (
        <form className="login-callback-form" onSubmit={onSubmitCallback}>
          <label className="login-callback-label">
            {L(
              "远程浏览器无法回调本机？将跳转后的完整回调地址粘贴到这里：",
              "Can't reach localhost from a remote browser? Paste the full redirect callback URL here:",
            )}
          </label>
          <div className="login-callback-row">
            <input
              type="text"
              className="login-callback-input"
              placeholder="http://127.0.0.1:.../callback?code=..."
              value={callbackInput}
              onChange={(e) => setCallbackInput(e.target.value)}
            />
            <button type="submit" className="btn ghost" disabled={!callbackInput.trim() || sendingInput}>
              {sendingInput ? L("提交中...", "Submitting…") : L("提交", "Submit")}
            </button>
          </div>
          {inputErr && <div className="login-input-err">{inputErr}</div>}
        </form>
      )}
    </>
  );
}

function HarnessLoginFooter({
  request, label, harness, isSucceeded, isFailed, isRunning, retrying,
  onClose, onCancelClose, onRetry, onTryAgain, onRetryAgent,
}: {
  request: HarnessLoginRequest;
  label: string;
  harness: DetectedHarness | null;
  isSucceeded: boolean;
  isFailed: boolean;
  isRunning: boolean;
  retrying: boolean;
  onClose: () => void;
  onCancelClose: () => void;
  onRetry: () => void;
  onTryAgain: () => void;
  onRetryAgent?: HarnessLoginModalProps["onRetryAgent"];
}) {
  const { L } = useI18n();
  return (
    <div className="login-modal-foot">
      {isSucceeded ? (
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {L("关闭", "Close")}
          </button>
          {request.topicId && request.agentId && onRetryAgent && (
            <button type="button" className="btn primary" disabled={retrying} onClick={onRetry}>
              <RotateCcw size={13} />
              <span>
                {retrying
                  ? L("正在重试...", "Retrying…")
                  : L(`重新让 ${request.agentName || label} 回复`, `Retry ${request.agentName || label}`)}
              </span>
            </button>
          )}
        </>
      ) : isFailed && harness?.canLogin ? (
        <>
          <button type="button" className="btn ghost" onClick={onCancelClose}>
            {L("取消", "Cancel")}
          </button>
          <button type="button" className="btn primary" onClick={onTryAgain}>
            <RefreshCw size={13} />
            <span>{L("重新尝试", "Try again")}</span>
          </button>
        </>
      ) : (
        <button type="button" className="btn ghost" onClick={onCancelClose}>
          {isRunning ? L("取消登录", "Cancel sign-in") : L("关闭", "Close")}
        </button>
      )}
    </div>
  );
}

interface HarnessLoginBodyProps {
  label: string;
  harness: DetectedHarness | null;
  loadingHarness: boolean;
  flow: LoginFlowSnapshot | null;
  startErr: string;
  fallbackCmd: string;
  isSucceeded: boolean;
  isFailed: boolean;
  isRunning: boolean;
  autoOpenState: "idle" | "opened" | "failed";
  outputStalled: boolean;
  showOutput: boolean;
  copiedKey: CopyKey;
  callbackInput: string;
  setCallbackInput: (v: string) => void;
  sendingInput: boolean;
  inputErr: string;
  onOpenAuthURL: (url: string) => void;
  onCopy: (key: "url" | "code" | "cmd", text: string) => void;
  onSubmitCallback: (e: React.FormEvent) => void;
  onToggleOutput: () => void;
}

function HarnessLoginBody({
  label, harness, loadingHarness, flow, startErr, fallbackCmd,
  isSucceeded, isFailed, isRunning, autoOpenState, outputStalled, showOutput,
  copiedKey, callbackInput, setCallbackInput, sendingInput, inputErr,
  onOpenAuthURL, onCopy, onSubmitCallback, onToggleOutput,
}: HarnessLoginBodyProps) {
  const { L } = useI18n();
  return (
    <div className="login-modal-body">
      {loadingHarness ? (
        <div className="login-status-row">
          <WorkingIndicator tone="inherit" size={15} />
          <span>{L(`正在检查本机 ${label} CLI...`, `Checking local ${label} CLI…`)}</span>
        </div>
      ) : harness && !harness.installed ? (
        <div className="login-manual-box">
          <Terminal size={15} />
          <span>
            {L(
              `未在本机检测到 \`${harness.binary}\`，请先安装后再登录。`,
              `\`${harness.binary}\` was not found on this machine. Install it first before signing in.`,
            )}
          </span>
        </div>
      ) : harness && !harness.canLogin ? (
        <div className="login-manual-box">
          <Terminal size={15} />
          <span>
            {harness.loginManualHint || L(`请在终端完成 ${label} 登录。`, `Please sign in to ${label} in your terminal.`)}
          </span>
        </div>
      ) : isSucceeded ? (
        <div className="login-success-box">
          <CheckCircle2 size={20} className="login-success-icon" />
          <div className="login-success-text">
            <div className="login-success-title">{L(`${label} 登录成功`, `Signed in to ${label}`)}</div>
            <div className="login-success-sub">
              {flow?.account
                ? L(`当前账号：${flow.account}`, `Account: ${flow.account}`)
                : L("登录态与可用模型列表已同步刷新。", "Session and available models have been refreshed.")}
            </div>
          </div>
        </div>
      ) : isFailed ? (
        <>
          <div className="login-error-box">
            <div className="login-error-title">{L("登录未完成", "Sign-in incomplete")}</div>
            <div className="login-error-detail">
              {startErr || flow?.error || L("登录进程异常退出", "Sign-in process exited unexpectedly")}
            </div>
          </div>
          <div className="login-fallback-cmd">
            <span className="login-fallback-label">{L("终端登录命令", "Terminal command")}</span>
            <div className="login-fallback-row">
              <code className="login-fallback-code">{fallbackCmd}</code>
              <button type="button" className="login-inline-btn" onClick={() => onCopy("cmd", fallbackCmd)}>
                {copiedKey === "cmd" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedKey === "cmd" ? L("已复制", "Copied") : L("复制命令", "Copy")}</span>
              </button>
            </div>
          </div>
        </>
      ) : (
        <HarnessLoginRunningSection
          label={label} flow={flow} isRunning={isRunning} autoOpenState={autoOpenState}
          outputStalled={outputStalled} copiedKey={copiedKey} callbackInput={callbackInput}
          setCallbackInput={setCallbackInput} sendingInput={sendingInput} inputErr={inputErr}
          onOpenAuthURL={onOpenAuthURL} onCopy={onCopy} onSubmitCallback={onSubmitCallback}
        />
      )}

      {flow?.output && (
        <div className="login-log-wrap">
          <button type="button" className="login-log-toggle" onClick={onToggleOutput}>
            {showOutput ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{L("查看 CLI 输出", "View CLI output")}</span>
          </button>
          {showOutput && <pre className="login-log-pre">{flow.output}</pre>}
        </div>
      )}
    </div>
  );
}

function HarnessLoginHeader({
  request, label, methods, selectedMethod, isSucceeded, onClose, onSelectMethod,
}: {
  request: HarnessLoginRequest;
  label: string;
  methods: NonNullable<LoginFlowSnapshot["methods"]>;
  selectedMethod: string;
  isSucceeded: boolean;
  onClose: () => void;
  onSelectMethod: (methodId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="login-modal-head">
        <div className="login-modal-title-wrap">
          <span className="login-modal-glyph">
            <HarnessGlyph adapter={request.adapter} size={18} />
          </span>
          <div>
            <div className="login-modal-title">{L(`登录 ${label}`, `Sign in to ${label}`)}</div>
            <div className="login-modal-sub">
              {request.reason || L(`完成本机 ${label} CLI 授权后即可继续使用`, `Authorize your local ${label} CLI to continue`)}
            </div>
          </div>
        </div>
        <button type="button" className="icon-btn" title={L("关闭", "Close")} onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      {methods.length > 1 && !isSucceeded && (
        <div className="login-method-tabs" role="tablist" aria-label={L("登录方式", "Sign-in method")}>
          {methods.map((m) => (
            <button
              key={m.id} type="button" role="tab" aria-selected={selectedMethod === m.id}
              className={`login-method-tab${selectedMethod === m.id ? " is-active" : ""}`}
              onClick={() => onSelectMethod(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function useHarnessLoginActions({
  request, flow, setFlow, setAutoOpenState, cancelActiveFlow, launchFlow, onClose, onRetryAgent,
}: {
  request: HarnessLoginRequest;
  flow: LoginFlowSnapshot | null;
  setFlow: React.Dispatch<React.SetStateAction<LoginFlowSnapshot | null>>;
  setAutoOpenState: React.Dispatch<React.SetStateAction<"idle" | "opened" | "failed">>;
  cancelActiveFlow: () => Promise<void>;
  launchFlow: (adapterId: string, methodId?: string) => Promise<void>;
  onClose: () => void;
  onRetryAgent?: HarnessLoginModalProps["onRetryAgent"];
}) {
  const [callbackInput, setCallbackInput] = useState("");
  const [sendingInput, setSendingInput] = useState(false);
  const [inputErr, setInputErr] = useState("");
  const [copiedKey, setCopiedKey] = useState<CopyKey>("");
  const [retrying, setRetrying] = useState(false);

  const launchWithReset = useCallback(
    (adapterId: string, methodId?: string) => {
      setInputErr("");
      setCallbackInput("");
      return launchFlow(adapterId, methodId);
    },
    [launchFlow],
  );

  const handleClose = async () => {
    await cancelActiveFlow();
    onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        void handleClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const handleOpenAuthURL = async (url: string) => {
    const ok = await openExternalLink(url);
    if (ok) setAutoOpenState("opened");
  };

  const handleCopy = async (key: "url" | "code" | "cmd", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSubmitCallback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!flow || !callbackInput.trim() || sendingInput) return;
    setSendingInput(true);
    setInputErr("");
    try {
      const next = await api.sendHarnessLoginInput(flow.flowId, callbackInput.trim());
      setFlow(next);
      setCallbackInput("");
    } catch (err) {
      setInputErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingInput(false);
    }
  };

  const handleRetry = async () => {
    if (!request.topicId || !request.agentId || !onRetryAgent || retrying) return;
    setRetrying(true);
    try {
      await onRetryAgent(request.topicId, request.agentId);
      onClose();
    } finally {
      setRetrying(false);
    }
  };

  return {
    callbackInput, setCallbackInput, sendingInput, inputErr, copiedKey, retrying,
    launchWithReset, handleClose, handleOpenAuthURL, handleCopy, handleSubmitCallback, handleRetry,
  };
}

export function HarnessLoginModal({
  request,
  onClose,
  onLoginSucceeded,
  onRetryAgent,
}: HarnessLoginModalProps) {
  const { L } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(dialogRef);
  const lf = useHarnessLoginFlow(request.adapter, onLoginSucceeded);
  const { harness, loadingHarness, selectedMethod, setSelectedMethod, flow, setFlow, startErr } = lf;
  const info = getHarnessInfo(request.adapter);
  const label = harness?.label || info.label || request.adapter;

  const actions = useHarnessLoginActions({
    request, flow, setFlow, setAutoOpenState: lf.setAutoOpenState,
    cancelActiveFlow: lf.cancelActiveFlow, launchFlow: lf.launchFlow, onClose, onRetryAgent,
  });

  const methods = useMemo(
    () => flow?.methods ?? harness?.loginMethods ?? [],
    [flow?.methods, harness?.loginMethods],
  );
  const isSucceeded = flow?.status === "succeeded";
  const isFailed = flow?.status === "failed" || Boolean(startErr);
  const fallbackCmd = terminalLoginCommandForAdapter(request.adapter, harness?.binary, methods, selectedMethod);

  return (
    <div
      ref={dialogRef}
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={L(`登录 ${label}`, `Sign in to ${label}`)}
      tabIndex={-1}
      onClick={() => void actions.handleClose()}
    >
      <div className="login-modal-card" onClick={(e) => e.stopPropagation()}>
        <HarnessLoginHeader
          request={request} label={label} methods={methods}
          selectedMethod={selectedMethod} isSucceeded={isSucceeded}
          onClose={() => void actions.handleClose()}
          onSelectMethod={(methodId) => {
            if (selectedMethod !== methodId) {
              setSelectedMethod(methodId);
              void actions.launchWithReset(request.adapter, methodId);
            }
          }}
        />

        <HarnessLoginBody
          label={label} harness={harness} loadingHarness={loadingHarness} flow={flow}
          startErr={startErr} fallbackCmd={fallbackCmd} isSucceeded={isSucceeded}
          isFailed={isFailed} isRunning={lf.isRunning} autoOpenState={lf.autoOpenState}
          outputStalled={lf.outputStalled} showOutput={lf.showOutput} copiedKey={actions.copiedKey}
          callbackInput={actions.callbackInput} setCallbackInput={actions.setCallbackInput}
          sendingInput={actions.sendingInput} inputErr={actions.inputErr}
          onOpenAuthURL={(u) => void actions.handleOpenAuthURL(u)}
          onCopy={(k, txt) => void actions.handleCopy(k, txt)}
          onSubmitCallback={(e) => void actions.handleSubmitCallback(e)}
          onToggleOutput={() => { lf.userToggledOutputRef.current = true; lf.setShowOutput((v) => !v); }}
        />

        <HarnessLoginFooter
          request={request} label={label} harness={harness} isSucceeded={isSucceeded}
          isFailed={isFailed} isRunning={lf.isRunning} retrying={actions.retrying}
          onClose={onClose} onCancelClose={() => void actions.handleClose()}
          onRetry={() => void actions.handleRetry()}
          onTryAgain={() => void actions.launchWithReset(request.adapter, selectedMethod)}
          onRetryAgent={onRetryAgent}
        />
      </div>
    </div>
  );
}
