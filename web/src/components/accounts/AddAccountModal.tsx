import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type APIProviderPreset,
  type APIProviderTarget,
  type APIProviderView,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type LoginFlowSnapshot,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { missingLoginCLI } from "../../lib/loginFlowView";
import { useDialogFocusTrap } from "../../lib/useDialogFocusTrap";
import { AddAPIProviderForm } from "./APIProviderWorkspace";
import { HarnessGlyph } from "../../ui/AgentAvatar";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import { OAuthLoginFlowPanel } from "./OAuthLoginFlowPanel";
import {
  defaultAddModeFor,
  type AddEntityKind,
  type AddModalRequest,
  type AddTabMode,
} from "./accountUtils";

export interface AddAccountModalProps {
  request: AddModalRequest;
  snap: AccountsSnapshot | null;
  adapterMap: Map<string, AdapterAccountCapability>;
  addableAdapters: AdapterAccountCapability[];
  providerPresets: APIProviderPreset[];
  providerTargets: APIProviderTarget[];
  onClose: () => void;
  onOpenCLITools: (id: string) => void;
  onApplySnap: (next: AccountsSnapshot) => void;
  onSelectAdapter: (adapterId: string) => void;
  onSelectProvider: (providerId: string) => void;
  onReloadAccounts: (preferAdapter?: string, forceRefresh?: boolean) => Promise<void>;
  onImportMagpie: () => Promise<{ imported: number; message?: string }>;
  onNotice: (msg: string) => void;
  onAccountsChanged?: () => void;
}

function resolveInitialMode(
  mode: AddTabMode | undefined,
  cap: AdapterAccountCapability | undefined,
): AddTabMode {
  if (mode === "oauth" && !cap?.canOAuthAdd) return defaultAddModeFor(cap);
  if (mode === "token" && !cap?.canTokenAdd) return defaultAddModeFor(cap);
  return mode ?? defaultAddModeFor(cap);
}

interface AddAccountFlowPollingParams {
  addFlow: LoginFlowSnapshot | null;
  setAddFlow: React.Dispatch<React.SetStateAction<LoginFlowSnapshot | null>>;
  addAdapter: string;
  activeFlowIdRef: React.RefObject<string>;
  flowSessionRef: React.RefObject<number>;
  mountedRef: React.RefObject<boolean>;
  adapterLabel: (id: string) => string;
  onReloadAccounts: (preferAdapter?: string, forceRefresh?: boolean) => Promise<void>;
  onNotice: (msg: string) => void;
  onAccountsChanged?: () => void;
  handleClose: () => void;
  setAddErr: (v: string) => void;
  setLastAddOutput: (v: string) => void;
  setShowAddOutput: (v: boolean) => void;
  userToggledAddOutputRef: React.RefObject<boolean>;
}

function useModalEscapeKey(onEscapeRef: React.RefObject<{ handleClose: () => void }>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onEscapeRef.current.handleClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onEscapeRef]);
}

function useAddAccountFlowPolling({
  addFlow, setAddFlow, addAdapter, activeFlowIdRef, flowSessionRef, mountedRef,
  adapterLabel, onReloadAccounts, onNotice, onAccountsChanged, handleClose,
  setAddErr, setLastAddOutput, setShowAddOutput, userToggledAddOutputRef,
}: AddAccountFlowPollingParams) {
  const { L } = useI18n();
  const handledTerminalFlowIdRef = useRef("");
  const latestFlowRef = useRef<LoginFlowSnapshot | null>(addFlow);
  latestFlowRef.current = addFlow;
  const addAdapterRef = useRef(addAdapter);
  addAdapterRef.current = addAdapter;
  const callbacksRef = useRef({
    adapterLabel, onReloadAccounts, onNotice, onAccountsChanged, handleClose, L,
  });
  callbacksRef.current = {
    adapterLabel, onReloadAccounts, onNotice, onAccountsChanged, handleClose, L,
  };

  useModalEscapeKey(callbacksRef);

  const flowId = addFlow?.flowId ?? "";
  const flowStatus = addFlow?.status ?? "";
  const isFlowActive = flowStatus === "starting" || flowStatus === "waiting";

  useEffect(() => {
    if (!flowId || !isFlowActive) return;
    const timer = window.setInterval(() => {
      api
        .getHarnessLogin(flowId)
        .then((next) => {
          if (!mountedRef.current || activeFlowIdRef.current !== flowId) return;
          setAddFlow((prev) => (prev && prev.flowId === next.flowId ? next : prev));
        })
        .catch(() => {
          // transient poll miss
        });
    }, 650);
    return () => window.clearInterval(timer);
  }, [flowId, isFlowActive]);

  useEffect(() => {
    if (!flowId || isFlowActive) return;
    if (handledTerminalFlowIdRef.current === flowId) return;
    handledTerminalFlowIdRef.current = flowId;
    activeFlowIdRef.current = "";

    const flow = latestFlowRef.current;
    if (flowStatus === "succeeded") {
      const session = flowSessionRef.current;
      const adapter = addAdapterRef.current;
      const accountName = flow?.account;
      void callbacksRef.current.onReloadAccounts(adapter, true).then(() => {
        if (!mountedRef.current || flowSessionRef.current !== session) return;
        const cb = callbacksRef.current;
        cb.onNotice(
          cb.L(
            `已添加 ${cb.adapterLabel(adapter)} 账号${accountName ? `「${accountName}」` : ""}`,
            `Added ${cb.adapterLabel(adapter)} account${accountName ? ` "${accountName}"` : ""}`,
          ),
        );
        cb.onAccountsChanged?.();
        cb.handleClose();
      });
      return;
    }

    const out = flow?.output?.trim() || "";
    setLastAddOutput(out);
    if (out && !userToggledAddOutputRef.current) setShowAddOutput(true);
    setAddErr(
      flow?.error ||
        callbacksRef.current.L("授权登录未完成，请重新尝试", "Authorization did not complete. Please try again."),
    );
    setAddFlow(null);
  }, [flowId, flowStatus, isFlowActive, activeFlowIdRef, flowSessionRef, mountedRef, setAddErr, setAddFlow, setLastAddOutput, setShowAddOutput, userToggledAddOutputRef]);
}

function useAddAccountFlow({
  addAdapter, addCap, addAlias, addMethod, adapterLabel,
  onReloadAccounts, onNotice, onAccountsChanged, onClose,
  setAddErr, setAddBusy, setLastAddOutput, setShowAddOutput, userToggledAddOutputRef,
}: {
  addAdapter: string;
  addCap: AdapterAccountCapability | undefined;
  addAlias: string;
  addMethod: string;
  adapterLabel: (id: string) => string;
  onReloadAccounts: (preferAdapter?: string, forceRefresh?: boolean) => Promise<void>;
  onNotice: (msg: string) => void;
  onAccountsChanged?: () => void;
  onClose: () => void;
  setAddErr: (v: string) => void;
  setAddBusy: (v: boolean) => void;
  setLastAddOutput: (v: string) => void;
  setShowAddOutput: (v: boolean) => void;
  userToggledAddOutputRef: React.RefObject<boolean>;
}) {
  const [addFlow, setAddFlow] = useState<LoginFlowSnapshot | null>(null);
  const activeFlowIdRef = useRef("");
  const flowSessionRef = useRef(0);
  const mountedRef = useRef(true);

  const cancelAddFlow = useCallback(async () => {
    flowSessionRef.current += 1;
    const fid = activeFlowIdRef.current;
    if (!fid) return;
    activeFlowIdRef.current = "";
    try {
      await api.cancelHarnessLogin(fid);
    } catch {
      // ignore
    }
  }, []);

  const handleClose = useCallback(() => {
    void cancelAddFlow();
    onClose();
  }, [cancelAddFlow, onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cancelAddFlow();
    };
  }, [cancelAddFlow]);

  const startIsolatedLogin = async (methodOverride?: string) => {
    if (!addCap?.installed) return;
    await cancelAddFlow();
    const session = flowSessionRef.current;
    if (!mountedRef.current) return;
    setAddErr("");
    setAddBusy(true);
    setLastAddOutput("");
    setShowAddOutput(false);
    userToggledAddOutputRef.current = false;
    try {
      const m = methodOverride ?? addMethod;
      const flow = await api.startAddAccount(addAdapter, addAlias.trim(), m);
      if (!mountedRef.current || flowSessionRef.current !== session) {
        void api.cancelHarnessLogin(flow.flowId).catch(() => {});
        return;
      }
      activeFlowIdRef.current = flow.flowId;
      setAddFlow(flow);
    } catch (e) {
      if (mountedRef.current && flowSessionRef.current === session) {
        setAddErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current && flowSessionRef.current === session) {
        setAddBusy(false);
      }
    }
  };

  useAddAccountFlowPolling({
    addFlow, setAddFlow, addAdapter, activeFlowIdRef, flowSessionRef, mountedRef,
    adapterLabel, onReloadAccounts, onNotice, onAccountsChanged, handleClose,
    setAddErr, setLastAddOutput, setShowAddOutput, userToggledAddOutputRef,
  });

  return { addFlow, setAddFlow, cancelAddFlow, handleClose, startIsolatedLogin };
}

function AddAccountModalHeader({
  addEntityKind, keyTargetProvider, addAdapter, addCap, onClose,
}: {
  addEntityKind: AddEntityKind;
  keyTargetProvider: APIProviderView | null;
  addAdapter: string;
  addCap: AdapterAccountCapability | undefined;
  onClose: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-submodal-head">
      <span className="acct-submodal-title">
        {addEntityKind === "provider" ? (
          keyTargetProvider ? (
            <>
              <ProviderGlyph preset={keyTargetProvider.preset} size={16} />
              <span>{L(`为「${keyTargetProvider.name}」添加 Key`, `Add key for "${keyTargetProvider.name}"`)}</span>
            </>
          ) : (
            <span>{L("添加账号或密钥", "Add account or key")}</span>
          )
        ) : (
          <>
            <HarnessGlyph adapter={addAdapter} size={16} />
            <span>{L(`添加 ${addCap?.label || addAdapter} 账号`, `Add ${addCap?.label || addAdapter} account`)}</span>
          </>
        )}
      </span>
      <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={onClose}>
        <X size={15} />
      </button>
    </div>
  );
}

interface AddAccountPlatformModeContentProps {
  addMode: AddTabMode;
  addAdapter: string;
  addCap: AdapterAccountCapability | undefined;
  addMethod: string;
  installTarget?: string | null;
  addFlow: LoginFlowSnapshot | null;
  addErr: string;
  lastAddOutput: string;
  showAddOutput: boolean;
  addToken: string;
  snap: AccountsSnapshot | null;
  onSelectMethod: (m: string) => void;
  onSetFlow: (next: LoginFlowSnapshot | null) => void;
  onSetErr: (msg: string) => void;
  onToggleOutput: () => void;
  onAutoExpandOutput: () => void;
  onChangeToken: (v: string) => void;
}

function MagpieImportSection({ snap }: { snap: AccountsSnapshot | null }) {
  const { L } = useI18n();
  return (
    <div className="acct-flow-box">
      <div className="acct-flow-desc">
        {L(
          <>
            从本机 <code>~/.config/magpie/logins.json</code> 导入所有受支持 CLI 的账号；
            已存在的同账号会自动跳过。
          </>,
          <>
            Import accounts for all supported CLIs from <code>~/.config/magpie/logins.json</code>; existing
            accounts are skipped automatically.
          </>,
        )}
        {snap?.magpieAvailable ? (
          <div style={{ marginTop: 4 }}>
            {L(
              <>当前检测到 <strong>{snap.magpieImportCount}</strong> 个可导入的新账号。</>,
              <>Found <strong>{snap.magpieImportCount}</strong> new account(s) ready to import.</>,
            )}
          </div>
        ) : (
          <div style={{ marginTop: 4 }}>
            {L("未检测到本机 Magpie 登录文件。", "No local Magpie login file detected.")}
          </div>
        )}
      </div>
    </div>
  );
}

function AddAccountPlatformModeContent({
  addMode, addAdapter, addCap, addMethod, installTarget, addFlow, addErr,
  lastAddOutput, showAddOutput, addToken, snap,
  onSelectMethod, onSetFlow, onSetErr, onToggleOutput, onAutoExpandOutput, onChangeToken,
}: AddAccountPlatformModeContentProps) {
  const { L } = useI18n();
  const isMultilineToken =
    addCap?.tokenLabel?.toLowerCase().includes("json") || addCap?.tokenPlaceholder?.trim().startsWith("{");

  if (addMode === "oauth" && addCap?.canOAuthAdd) {
    return (
      <OAuthLoginFlowPanel
        addAdapter={addAdapter} addCap={addCap} addMethod={addMethod} installTarget={installTarget}
        addFlow={addFlow} addErr={addErr} lastAddOutput={lastAddOutput} showAddOutput={showAddOutput}
        onSelectMethod={onSelectMethod} onSetFlow={onSetFlow} onSetErr={onSetErr}
        onToggleOutput={onToggleOutput} onAutoExpandOutput={onAutoExpandOutput}
      />
    );
  }
  if (addMode === "token" && addCap?.canTokenAdd) {
    return (
      <div className="acct-flow-box">
        <div className="acct-flow-desc">
          {addCap.tokenHint || L(`粘贴 ${addCap.label} 凭证内容。`, `Paste ${addCap.label} credentials.`)}
        </div>
        {isMultilineToken ? (
          <textarea
            className="acct-textarea" rows={3} value={addToken}
            onChange={(e) => onChangeToken(e.target.value)}
            placeholder={addCap.tokenPlaceholder || "{...}"}
          />
        ) : (
          <input
            type="password" className="acct-text-input" value={addToken}
            onChange={(e) => onChangeToken(e.target.value)}
            placeholder={addCap.tokenPlaceholder || L("输入令牌或 API Key", "Enter token or API Key")}
          />
        )}
      </div>
    );
  }
  if (addMode === "import") return <MagpieImportSection snap={snap} />;
  return null;
}

function AddAccountModalFooter({
  addEntityKind, keyTargetProvider, installTarget, addMode, addFlow, addBusy, addErr, magpieAvailable,
  onClose, onOpenCLITools, onStartOAuth, onSaveToken, onImportMagpie,
}: {
  addEntityKind: AddEntityKind;
  keyTargetProvider: APIProviderView | null;
  installTarget?: string | null;
  addMode: AddTabMode;
  addFlow: LoginFlowSnapshot | null;
  addBusy: boolean;
  addErr: string;
  magpieAvailable: boolean;
  onClose: () => void;
  onOpenCLITools: (id: string) => void;
  onStartOAuth: () => void;
  onSaveToken: () => void;
  onImportMagpie: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-submodal-foot">
      <button type="button" className="btn ghost" onClick={onClose}>
        {L("取消", "Cancel")}
      </button>
      {addEntityKind === "provider" ? (
        <button type="submit" form="acct-add-provider-form" className="btn primary" disabled={addBusy}>
          {addBusy
            ? L("保存中...", "Saving...")
            : keyTargetProvider
              ? L("保存密钥", "Save key")
              : L("保存并同步", "Save & sync")}
        </button>
      ) : (
        <>
          {installTarget ? (
            <button type="button" className="btn primary" onClick={() => onOpenCLITools(installTarget)}>
              {L("前往 CLI 工具安装", "Install in CLI Tools")}
            </button>
          ) : (
            addMode === "oauth" && !addFlow && (
              <button type="button" className="btn primary" disabled={addBusy} onClick={onStartOAuth}>
                {addBusy
                  ? L("启动中...", "Starting...")
                  : addErr
                    ? L("重新尝试", "Try again")
                    : L("打开浏览器登录", "Open browser sign-in")}
              </button>
            )
          )}
          {addMode === "token" && (
            <button type="button" className="btn primary" disabled={addBusy} onClick={onSaveToken}>
              {addBusy ? L("保存中...", "Saving...") : L("保存账号", "Save account")}
            </button>
          )}
          {addMode === "import" && (
            <button type="button" className="btn primary" disabled={addBusy || !magpieAvailable} onClick={onImportMagpie}>
              {addBusy ? L("导入中...", "Importing...") : L("确认导入", "Confirm import")}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function AddAccountPlatformBody({
  addAdapterLocked, addableAdapters, addAdapter, addCap, addMode, addAlias, addMethod,
  installTarget, addFlow, addErr, lastAddOutput, showAddOutput, addToken, snap,
  onSelectAdapter, onSwitchMode, onChangeAlias, onSelectMethod, onSetFlow, onSetErr,
  onToggleOutput, onAutoExpandOutput, onChangeToken,
}: {
  addAdapterLocked: boolean;
  addableAdapters: AdapterAccountCapability[];
  addAdapter: string;
  addCap: AdapterAccountCapability | undefined;
  addMode: AddTabMode;
  addAlias: string;
  addMethod: string;
  installTarget?: string | null;
  addFlow: LoginFlowSnapshot | null;
  addErr: string;
  lastAddOutput: string;
  showAddOutput: boolean;
  addToken: string;
  snap: AccountsSnapshot | null;
  onSelectAdapter: (id: string) => void;
  onSwitchMode: (mode: AddTabMode) => void;
  onChangeAlias: (v: string) => void;
  onSelectMethod: (m: string) => void;
  onSetFlow: (next: LoginFlowSnapshot | null) => void;
  onSetErr: (msg: string) => void;
  onToggleOutput: () => void;
  onAutoExpandOutput: () => void;
  onChangeToken: (v: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {!addAdapterLocked && (
        <div>
          <div className="acct-field-label">{L("选择 CLI", "Choose CLI")}</div>
          <div className="acct-cli-grid">
            {addableAdapters.map((adp) => (
              <button
                key={adp.id} type="button"
                className={`acct-cli-chip${addAdapter === adp.id ? " is-active" : ""}${!adp.installed ? " is-uninstalled" : ""}`}
                title={adp.installed ? adp.label : L(`${adp.label}（本机未检测到 CLI）`, `${adp.label} (CLI not detected locally)`)}
                onClick={() => onSelectAdapter(adp.id)}
              >
                <HarnessGlyph adapter={adp.id} size={13} />
                <span>{adp.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="seg seg-full">
        {addCap?.canOAuthAdd && (
          <button type="button" className={`seg-btn${addMode === "oauth" ? " is-active" : ""}`} onClick={() => onSwitchMode("oauth")}>
            {L("官方登录", "Official Sign-In")}
          </button>
        )}
        {addCap?.canTokenAdd && (
          <button type="button" className={`seg-btn${addMode === "token" ? " is-active" : ""}`} onClick={() => onSwitchMode("token")}>
            {addCap.tokenLabel || L("令牌 / 配置", "Token / Config")}
          </button>
        )}
        {addCap?.source !== "plugin" && (
          <button type="button" className={`seg-btn${addMode === "import" ? " is-active" : ""}`} onClick={() => onSwitchMode("import")}>
            {L("Magpie 导入", "Magpie Import")}
          </button>
        )}
      </div>

      {addMode !== "import" && (
        <div>
          <label className="acct-field-label" htmlFor="acct-new-alias">
            {L("账号备注（可选，可随时修改）", "Account label (optional, editable anytime)")}
          </label>
          <input
            id="acct-new-alias" className="acct-text-input" value={addAlias}
            onChange={(e) => onChangeAlias(e.target.value)}
            placeholder={L("如：公司号、私人主号、备用 Pro", "e.g., Work, Personal, Backup Pro")}
          />
        </div>
      )}

      <AddAccountPlatformModeContent
        addMode={addMode} addAdapter={addAdapter} addCap={addCap} addMethod={addMethod}
        installTarget={installTarget} addFlow={addFlow} addErr={addErr}
        lastAddOutput={lastAddOutput} showAddOutput={showAddOutput} addToken={addToken} snap={snap}
        onSelectMethod={onSelectMethod} onSetFlow={onSetFlow} onSetErr={onSetErr}
        onToggleOutput={onToggleOutput} onAutoExpandOutput={onAutoExpandOutput} onChangeToken={onChangeToken}
      />

      {addMode !== "oauth" && addErr && <div className="acct-submodal-err">{addErr}</div>}
    </>
  );
}

function AddAccountEntitySwitch({
  addEntityKind,
  onSelectAccount,
  onSelectProvider,
}: {
  addEntityKind: AddEntityKind;
  onSelectAccount: () => void;
  onSelectProvider: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="seg seg-full">
      <button type="button" className={`seg-btn${addEntityKind === "account" ? " is-active" : ""}`} onClick={onSelectAccount}>
        {L("平台账号", "Platform account")}
      </button>
      <button type="button" className={`seg-btn${addEntityKind === "provider" ? " is-active" : ""}`} onClick={onSelectProvider}>
        {L("API 服务商 / 密钥", "API Provider / Key")}
      </button>
    </div>
  );
}

function useAddAccountSubmitActions({
  addAdapter, addCap, addToken, addAlias, adapterLabel,
  onApplySnap, onSelectAdapter, onImportMagpie, onNotice, onAccountsChanged,
  handleClose, setAddBusy, setAddErr,
}: {
  addAdapter: string;
  addCap: AdapterAccountCapability | undefined;
  addToken: string;
  addAlias: string;
  adapterLabel: (id: string) => string;
  onApplySnap: (next: AccountsSnapshot) => void;
  onSelectAdapter: (adapterId: string) => void;
  onImportMagpie: () => Promise<{ imported: number; message?: string }>;
  onNotice: (msg: string) => void;
  onAccountsChanged?: () => void;
  handleClose: () => void;
  setAddBusy: (v: boolean) => void;
  setAddErr: (v: string) => void;
}) {
  const { L } = useI18n();
  const handleSaveTokenAccount = async () => {
    if (!addToken.trim()) {
      setAddErr(L(`请先输入 ${addCap?.tokenLabel || "凭证"} 内容`, `Please enter ${addCap?.tokenLabel || "credentials"}`));
      return;
    }
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await api.addTokenAccount(addAdapter, addToken.trim(), addAlias.trim());
      onApplySnap(res.snapshot);
      onSelectAdapter(res.account.adapter);
      onNotice(L(`已添加 ${adapterLabel(addAdapter)} 账号「${res.account.alias}」`, `Added ${adapterLabel(addAdapter)} account "${res.account.alias}"`));
      onAccountsChanged?.();
      handleClose();
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  const handleModalImportMagpie = async () => {
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await onImportMagpie();
      if (res.imported > 0) handleClose();
      else if (res.message) setAddErr(res.message);
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  return { handleSaveTokenAccount, handleModalImportMagpie };
}

function useAddAccountModalController(props: AddAccountModalProps) {
  const {
    request, adapterMap, addableAdapters, onClose, onApplySnap, onSelectAdapter,
    onReloadAccounts, onImportMagpie, onNotice, onAccountsChanged,
  } = props;
  const initialCap = adapterMap.get(request.adapterId) ?? addableAdapters[0];
  const [addEntityKind, setAddEntityKind] = useState<AddEntityKind>(request.entityKind);
  const [addAdapter, setAddAdapter] = useState<string>(request.adapterId);
  const [addMode, setAddMode] = useState<AddTabMode>(() => resolveInitialMode(request.mode, initialCap));
  const [addAlias, setAddAlias] = useState(request.presetAlias);
  const [addMethod, setAddMethod] = useState<string>(initialCap?.loginMethods?.[0]?.id ?? "");
  const [addToken, setAddToken] = useState("");
  const [addErr, setAddErr] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [lastAddOutput, setLastAddOutput] = useState("");
  const [showAddOutput, setShowAddOutput] = useState(false);
  const userToggledAddOutputRef = useRef(false);

  const addCap = adapterMap.get(addAdapter) ?? addableAdapters[0];
  const adapterLabel = useCallback((id: string) => adapterMap.get(id)?.label || id, [adapterMap]);
  const { addFlow, setAddFlow, cancelAddFlow, handleClose, startIsolatedLogin } = useAddAccountFlow({
    addAdapter, addCap, addAlias, addMethod, adapterLabel, onReloadAccounts,
    onNotice, onAccountsChanged, onClose, setAddErr, setAddBusy,
    setLastAddOutput, setShowAddOutput, userToggledAddOutputRef,
  });

  const selectAddAdapter = (adapterId: string, preferredMode?: AddTabMode) => {
    void cancelAddFlow();
    const cap = adapterMap.get(adapterId);
    setAddAdapter(adapterId); setAddFlow(null); setAddErr(""); setAddToken("");
    setLastAddOutput(""); setShowAddOutput(false); userToggledAddOutputRef.current = false;
    setAddMethod(cap?.loginMethods?.[0]?.id ?? "");
    setAddMode(resolveInitialMode(preferredMode, cap));
  };

  const { handleSaveTokenAccount, handleModalImportMagpie } = useAddAccountSubmitActions({
    addAdapter, addCap, addToken, addAlias, adapterLabel, onApplySnap, onSelectAdapter,
    onImportMagpie, onNotice, onAccountsChanged, handleClose, setAddBusy, setAddErr,
  });

  const handleAutoExpandOutput = useCallback(() => {
    if (!userToggledAddOutputRef.current) setShowAddOutput(true);
  }, []);

  return {
    addEntityKind, setAddEntityKind, addAdapter, addCap, addMode, setAddMode,
    addAlias, setAddAlias, addMethod, setAddMethod, addToken, setAddToken,
    addErr, setAddErr, addBusy, setAddBusy, lastAddOutput, showAddOutput, setShowAddOutput,
    userToggledAddOutputRef, addFlow, setAddFlow, cancelAddFlow, handleClose,
    startIsolatedLogin, selectAddAdapter, handleSaveTokenAccount, handleModalImportMagpie,
    handleAutoExpandOutput,
  };
}

export function AddAccountModal(props: AddAccountModalProps) {
  const {
    request, snap, addableAdapters, providerPresets, providerTargets,
    onOpenCLITools, onApplySnap, onSelectProvider, onNotice, onAccountsChanged,
  } = props;
  const { L } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(dialogRef);
  const c = useAddAccountModalController(props);
  const installTarget = missingLoginCLI(c.addMode, c.addCap);
  const keyTargetProvider: APIProviderView | null = request.keyTargetProvider;
  const addAdapterLocked = request.lockAdapter && !keyTargetProvider;

  return (
    <div className="acct-submodal-scrim" onClick={(e) => { if (e.target === e.currentTarget) c.handleClose(); }}>
      <div ref={dialogRef} className="acct-submodal" role="dialog" aria-modal="true" aria-label={L("添加账号或密钥", "Add account or key")} tabIndex={-1}>
        <AddAccountModalHeader
          addEntityKind={c.addEntityKind} keyTargetProvider={keyTargetProvider}
          addAdapter={c.addAdapter} addCap={c.addCap} onClose={c.handleClose}
        />

        <div className="acct-submodal-body">
          {!keyTargetProvider && !addAdapterLocked && (
            <AddAccountEntitySwitch
              addEntityKind={c.addEntityKind}
              onSelectAccount={() => { c.setAddEntityKind("account"); c.setAddErr(""); }}
              onSelectProvider={() => { void c.cancelAddFlow(); c.setAddFlow(null); c.setAddEntityKind("provider"); c.setAddErr(""); }}
            />
          )}

          {c.addEntityKind === "provider" ? (
            <>
              {c.addErr && <div className="acct-submodal-err">{c.addErr}</div>}
              <AddAPIProviderForm
                onOpenCLITools={(id) => { c.handleClose(); onOpenCLITools(id); }}
                initialPreset={request.initialPreset} presets={providerPresets} targets={providerTargets}
                existingProvider={keyTargetProvider} busy={c.addBusy} onBusyChange={c.setAddBusy} onError={c.setAddErr}
                onSaved={(prov, nextSnap, msg) => {
                  onApplySnap(nextSnap); onSelectProvider(prov.id); onNotice(msg); onAccountsChanged?.(); c.handleClose();
                }}
              />
            </>
          ) : (
            <AddAccountPlatformBody
              addAdapterLocked={addAdapterLocked} addableAdapters={addableAdapters} addAdapter={c.addAdapter}
              addCap={c.addCap} addMode={c.addMode} addAlias={c.addAlias} addMethod={c.addMethod}
              installTarget={installTarget} addFlow={c.addFlow} addErr={c.addErr}
              lastAddOutput={c.lastAddOutput} showAddOutput={c.showAddOutput} addToken={c.addToken} snap={snap}
              onSelectAdapter={(id) => c.selectAddAdapter(id)}
              onSwitchMode={(mode) => {
                if (mode !== "oauth") { void c.cancelAddFlow(); c.setAddFlow(null); }
                c.setAddMode(mode); c.setAddErr("");
              }}
              onChangeAlias={c.setAddAlias} onSelectMethod={c.setAddMethod} onSetFlow={c.setAddFlow} onSetErr={c.setAddErr}
              onToggleOutput={() => { c.userToggledAddOutputRef.current = true; c.setShowAddOutput((v) => !v); }}
              onAutoExpandOutput={c.handleAutoExpandOutput} onChangeToken={c.setAddToken}
            />
          )}
        </div>

        <AddAccountModalFooter
          addEntityKind={c.addEntityKind} keyTargetProvider={keyTargetProvider} installTarget={installTarget}
          addMode={c.addMode} addFlow={c.addFlow} addBusy={c.addBusy} addErr={c.addErr}
          magpieAvailable={Boolean(snap?.magpieAvailable)}
          onClose={c.handleClose} onOpenCLITools={onOpenCLITools}
          onStartOAuth={() => void c.startIsolatedLogin()}
          onSaveToken={() => void c.handleSaveTokenAccount()}
          onImportMagpie={() => void c.handleModalImportMagpie()}
        />
      </div>
    </div>
  );
}
