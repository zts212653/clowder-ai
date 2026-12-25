import { Check, Copy, ExternalLink, FolderOpen, X } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { api, type BrowserOpenResult, type BrowserStatus } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  detectClientBrowserHint,
  isMacPlatform,
  resolveBrowserConnState,
  tildePath,
  type BrowserUninstallState,
  type LibraryNotice,
} from "./helpers";

export type { BrowserUninstallState };

interface BrowserMcpModalsProps {
  browserGuideOpen: boolean;
  setBrowserGuideOpen: Dispatch<SetStateAction<boolean>>;
  browserStatus: BrowserStatus | null;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  browserOpenResult: BrowserOpenResult | null;
  setBrowserOpenResult: Dispatch<SetStateAction<BrowserOpenResult | null>>;
  selectedBrowserId: string;
  setSelectedBrowserId: Dispatch<SetStateAction<string>>;
  guideCopiedKey: "url" | "dir" | null;
  copyGuideText: (text: string, key: "url" | "dir") => Promise<void>;
  browserUninstallModal: BrowserUninstallState | null;
  setBrowserUninstallModal: Dispatch<SetStateAction<BrowserUninstallState | null>>;
  handleConfirmUninstallBrowser: () => Promise<void>;
  setNotice: (notice: LibraryNotice | null) => void;
  busy: boolean;
}

interface BrowserGuideStepOpenProps {
  connected: boolean;
  openedDirectly: boolean;
  copiedAutomatically: boolean;
  targetName: string;
  targetUrl: string;
  fileMgrName: string;
  shortcutOpenUrl: string;
  guideCopiedKey: "url" | "dir" | null;
  copyGuideText: (text: string, key: "url" | "dir") => Promise<void>;
  onOpenTargetBrowserAndFolder: () => void;
  onRevealFolderOnly: () => void;
}

function BrowserGuideStepOpenBody({
  openedDirectly,
  copiedAutomatically,
  targetName,
  targetUrl,
  fileMgrName,
  shortcutOpenUrl,
  guideCopiedKey,
  copyGuideText,
}: Pick<
  BrowserGuideStepOpenProps,
  | "openedDirectly"
  | "copiedAutomatically"
  | "targetName"
  | "targetUrl"
  | "fileMgrName"
  | "shortcutOpenUrl"
  | "guideCopiedKey"
  | "copyGuideText"
>) {
  const { L } = useI18n();
  if (openedDirectly) {
    return (
      <div className="lib-aside">
        {L(
          <>
            已在 {targetName} 打开{" "}
            <span className="lib-mono">{targetUrl}</span> 并弹出{fileMgrName}。
            开启右上角「开发者模式」，将{" "}
            <span className="lib-mono">Clowder Browser Extension</span>{" "}
            文件夹直接拖进浏览器窗口即可。
          </>,
          <>
            Opened <span className="lib-mono">{targetUrl}</span> in {targetName} and revealed {fileMgrName}.
            Enable Developer Mode in the top right, then drag the{" "}
            <span className="lib-mono">Clowder Browser Extension</span> folder into the browser window.
          </>,
        )}
      </div>
    );
  }
  return (
    <>
      <div className="lib-guide-url-bar">
        <span className="lib-mono lib-guide-url-text">{targetUrl}</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void copyGuideText(targetUrl, "url")}
        >
          {guideCopiedKey === "url" || copiedAutomatically ? (
            <>
              <Check size={12} />
              <span>{guideCopiedKey === "url" ? L("已复制", "Copied") : L("已自动复制", "Auto-copied")}</span>
            </>
          ) : (
            <>
              <Copy size={12} />
              <span>{L("复制地址", "Copy URL")}</span>
            </>
          )}
        </button>
      </div>
      <div className="lib-aside">
        {L(
          <>
            点下方按钮打开文件夹并切到 {targetName}，地址栏粘贴回车（
            <span className="lib-mono">{shortcutOpenUrl}</span>
            ），开启右上角「开发者模式」，再把{" "}
            <span className="lib-mono">Clowder Browser Extension</span>{" "}
            文件夹拖进去即可。
          </>,
          <>
            Click below to open the folder and switch to {targetName}. Paste in the address bar (
            <span className="lib-mono">{shortcutOpenUrl}</span>
            ), enable Developer Mode in the top right, then drag the{" "}
            <span className="lib-mono">Clowder Browser Extension</span> folder into the page.
          </>,
        )}
      </div>
    </>
  );
}

function BrowserGuideStepOpen(props: BrowserGuideStepOpenProps) {
  const {
    connected,
    openedDirectly,
    targetName,
    fileMgrName,
    onOpenTargetBrowserAndFolder,
    onRevealFolderOnly,
  } = props;
  const { L } = useI18n();
  return (
    <div className={`lib-guide-step${connected ? " is-done" : ""}`}>
      <span className={`lib-step-badge${connected ? " is-done" : ""}`}>
        {connected ? <Check size={12} /> : "2"}
      </span>
      <div className="lib-guide-step-body">
        <div className="lib-guide-step-title">
          {openedDirectly
            ? L(`在 ${targetName} 扩展页拖入文件夹`, `Drag the folder onto ${targetName}'s extensions page`)
            : L(`在 ${targetName} 打开扩展页并拖入文件夹`, `Open ${targetName}'s extensions page and drag the folder in`)}
        </div>
        <BrowserGuideStepOpenBody {...props} />
        <div className="lib-detail-acts" style={{ marginTop: 8 }}>
          <button
            type="button"
            className={`btn btn-sm${openedDirectly ? "" : " primary"}`}
            onClick={onOpenTargetBrowserAndFolder}
          >
            <ExternalLink size={12} />
            <span>
              {openedDirectly
                ? L(`再次打开 ${targetName} 与${fileMgrName}`, `Reopen ${targetName} & ${fileMgrName}`)
                : L(`切到 ${targetName} 并打开${fileMgrName}`, `Switch to ${targetName} & open ${fileMgrName}`)}
            </span>
          </button>
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={onRevealFolderOnly}
          >
            <FolderOpen size={12} />
            <span>{L("仅打开文件夹", "Open folder only")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface BrowserGuideModalProps {
  browserStatus: BrowserStatus | null;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  browserOpenResult: BrowserOpenResult | null;
  setBrowserOpenResult: Dispatch<SetStateAction<BrowserOpenResult | null>>;
  selectedBrowserId: string;
  setSelectedBrowserId: Dispatch<SetStateAction<string>>;
  guideCopiedKey: "url" | "dir" | null;
  copyGuideText: (text: string, key: "url" | "dir") => Promise<void>;
  setNotice: (notice: LibraryNotice | null) => void;
  onClose: () => void;
}

interface BrowserGuideTargetPickerProps {
  detected: NonNullable<BrowserStatus["detectedBrowsers"]>;
  activeBrowserId?: string;
  browserOpenResult: BrowserOpenResult | null;
  setSelectedBrowserId: Dispatch<SetStateAction<string>>;
  setBrowserOpenResult: Dispatch<SetStateAction<BrowserOpenResult | null>>;
}

function BrowserGuideTargetPicker({
  detected,
  activeBrowserId,
  browserOpenResult,
  setSelectedBrowserId,
  setBrowserOpenResult,
}: BrowserGuideTargetPickerProps) {
  const { L } = useI18n();
  if (detected.length === 0) return null;
  return (
    <div className="lib-guide-browsers">
      <span className="lib-guide-browsers-label">{L("目标浏览器", "Target browser")}</span>
      <div className="lib-guide-browsers-list">
        {detected.map((b) => (
          <button
            key={b.id}
            type="button"
            className={`lib-guide-browser-btn${activeBrowserId === b.id ? " is-active" : ""}`}
            onClick={() => {
              setSelectedBrowserId(b.id);
              if (browserOpenResult?.browserId !== b.id) setBrowserOpenResult(null);
            }}
          >
            {b.running && <span className="lib-guide-running-dot" />}
            <span>{b.name}</span>
            {b.running && <span className="lib-guide-browser-meta">{L("运行中", "Running")}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function BrowserGuideStepExtract({
  extensionDir,
  guideCopiedKey,
  copyGuideText,
}: {
  extensionDir?: string;
  guideCopiedKey: "url" | "dir" | null;
  copyGuideText: (text: string, key: "url" | "dir") => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div className="lib-guide-step is-done">
      <span className="lib-step-badge is-done"><Check size={12} /></span>
      <div className="lib-guide-step-body">
        <div className="lib-guide-step-title">{L("已释放扩展并写入各 Agent 的 MCP 配置", "Extension extracted and MCP config synced to agents")}</div>
        <div className="lib-guide-inline-row">
          <span className="lib-aside">
            {L("目录：", "Directory: ")}
            <span className="lib-mono">{tildePath(extensionDir)}</span>
          </span>
          {extensionDir && (
            <button
              type="button"
              className="lib-guide-copy-link"
              onClick={() => void copyGuideText(extensionDir, "dir")}
            >
              {guideCopiedKey === "dir" ? (
                <><Check size={11} /><span>{L("已复制路径", "Path copied")}</span></>
              ) : (
                <><Copy size={11} /><span>{L("复制路径", "Copy path")}</span></>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function BrowserGuideStepStatus({ browserStatus }: { browserStatus: BrowserStatus | null }) {
  const { L } = useI18n();
  const { extensionConnected, extensionNames } = resolveBrowserConnState(browserStatus);
  const extText = extensionNames.join(" / ") || "Chrome / Edge";
  return (
    <div className={`lib-guide-step${extensionConnected ? " is-done" : ""}`}>
      <span className={`lib-step-badge${extensionConnected ? " is-done" : ""}`}>
        {extensionConnected ? <Check size={12} /> : "3"}
      </span>
      <div className="lib-guide-step-body">
        <div className="lib-guide-step-title">
          {extensionConnected
            ? L(
                `已连接 ${extText}，可以开始使用了`,
                `Connected to ${extText} — ready to use`,
              )
            : L("正在自动检测浏览器扩展连接…", "Waiting for browser extension connection…")}
        </div>
        <div className="lib-aside">
          {extensionConnected
            ? L("Agent 打开的页面会自动归入 Clowder 标签组并在空闲或退出时自动关闭。", "Tabs opened by agents stay in a Clowder tab group and close automatically when idle or done.")
            : L("拖入完成后无需刷新，这里会自动亮绿灯。", "Once dropped in, this indicator turns green automatically.")}
        </div>
      </div>
    </div>
  );
}

function resolveBrowserGuideTarget(
  browserStatus: BrowserStatus | null,
  browserOpenResult: BrowserOpenResult | null,
  selectedBrowserId: string,
  defaultBrowserLabel: string,
) {
  const detected = browserStatus?.detectedBrowsers ?? [];
  const activeBrowser = detected.find((b) => b.id === selectedBrowserId) ?? detected[0] ?? null;
  const targetId = activeBrowser?.id || browserOpenResult?.browserId || "";
  const targetName = activeBrowser?.name || browserOpenResult?.browserName || defaultBrowserLabel;
  const targetUrl =
    activeBrowser?.extensionsUrl || browserOpenResult?.extensionsUrl || "chrome://extensions";
  const matchedOpenRes =
    browserOpenResult &&
    (!targetId || !browserOpenResult.browserId || browserOpenResult.browserId === targetId)
      ? browserOpenResult
      : null;
  return { detected, activeBrowser, targetId, targetName, targetUrl, matchedOpenRes };
}

async function openBrowserTargetAndFolder(
  targetId: string,
  targetUrl: string,
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>,
  setBrowserOpenResult: Dispatch<SetStateAction<BrowserOpenResult | null>>,
  setNotice: (notice: LibraryNotice | null) => void,
) {
  try {
    await navigator.clipboard.writeText(targetUrl);
  } catch {
    // Backend also copies via pbcopy / clip when needed
  }
  try {
    const res = await api.openBrowserChrome({
      revealFolder: true,
      activateOnFallback: true,
      browserId: targetId || undefined,
      browserHint: detectClientBrowserHint(),
    });
    setBrowserStatus(res.status);
    setBrowserOpenResult(res.openResult ?? null);
  } catch (e) {
    setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
  }
}

async function revealBrowserFolderOnly(
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>,
  setNotice: (notice: LibraryNotice | null) => void,
) {
  try {
    const res = await api.openBrowserChrome({ openBrowser: false, revealFolder: true });
    setBrowserStatus(res.status);
  } catch (e) {
    setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
  }
}

function BrowserGuideModal({
  browserStatus,
  setBrowserStatus,
  browserOpenResult,
  setBrowserOpenResult,
  selectedBrowserId,
  setSelectedBrowserId,
  guideCopiedKey,
  copyGuideText,
  setNotice,
  onClose,
}: BrowserGuideModalProps) {
  const { L } = useI18n();
  const isMac = isMacPlatform();
  const fileMgrName = isMac ? L("访达", "Finder") : L("文件夹", "Folder");
  const shortcutOpenUrl = isMac ? L("⌘L → ⌘V → 回车", "⌘L → ⌘V → Enter") : L("Ctrl+L → Ctrl+V → 回车", "Ctrl+L → Ctrl+V → Enter");
  const { detected, activeBrowser, targetId, targetName, targetUrl, matchedOpenRes } =
    resolveBrowserGuideTarget(browserStatus, browserOpenResult, selectedBrowserId, L("浏览器", "Browser"));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="lib-modal" style={{ width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head lib-modal-head">
          <span className="modal-title">{L("安装 Clowder Browser 扩展", "Install Clowder Browser Extension")}</span>
          <button type="button" className="lib-icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body lib-modal-body lib-guide-steps">
          <BrowserGuideTargetPicker
            detected={detected}
            activeBrowserId={activeBrowser?.id}
            browserOpenResult={browserOpenResult}
            setSelectedBrowserId={setSelectedBrowserId}
            setBrowserOpenResult={setBrowserOpenResult}
          />
          <BrowserGuideStepExtract
            extensionDir={browserStatus?.extensionDir}
            guideCopiedKey={guideCopiedKey}
            copyGuideText={copyGuideText}
          />
          <BrowserGuideStepOpen
            connected={Boolean(browserStatus?.connected)}
            openedDirectly={Boolean(matchedOpenRes?.openedExtensionsPage)}
            copiedAutomatically={Boolean(matchedOpenRes?.copiedUrl)}
            targetName={targetName}
            targetUrl={targetUrl}
            fileMgrName={fileMgrName}
            shortcutOpenUrl={shortcutOpenUrl}
            guideCopiedKey={guideCopiedKey}
            copyGuideText={copyGuideText}
            onOpenTargetBrowserAndFolder={() =>
              void openBrowserTargetAndFolder(targetId, targetUrl, setBrowserStatus, setBrowserOpenResult, setNotice)
            }
            onRevealFolderOnly={() => void revealBrowserFolderOnly(setBrowserStatus, setNotice)}
          />
          <BrowserGuideStepStatus browserStatus={browserStatus} />
        </div>
        <div className="modal-foot lib-modal-foot">
          <button
            type="button"
            className={`btn btn-sm${browserStatus?.connected ? " primary" : ""}`}
            onClick={onClose}
          >
            {browserStatus?.connected ? L("完成", "Done") : L("稍后再装", "Install later")}
          </button>
        </div>
      </div>
    </div>
  );
}

interface BrowserUninstallModalProps {
  modal: BrowserUninstallState;
  setModal: Dispatch<SetStateAction<BrowserUninstallState | null>>;
  extensionDir?: string;
  busy: boolean;
  onConfirm: () => Promise<void>;
}

function BrowserUninstallModal({
  modal,
  setModal,
  extensionDir,
  busy,
  onConfirm,
}: BrowserUninstallModalProps) {
  const { L } = useI18n();
  return (
    <div className="modal-backdrop" onClick={() => setModal(null)}>
      <div
        className="lib-modal"
        style={{ width: "min(460px, 100%)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head lib-modal-head">
          <span className="modal-title">{L("卸载 Clowder Browser", "Uninstall Clowder Browser")}</span>
          <button type="button" className="lib-icon-btn" onClick={() => setModal(null)}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="lib-summary-box">
            <div>{L("• 关闭所有由 Agent 打开的托管标签页", "• Close all managed tabs opened by agents")}</div>
            <div>{L("• 从资源库及所有本机 Agent 配置中安全撤回 clowder-browser", "• Safely remove clowder-browser from Library and all local agent configs")}</div>
          </div>
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={modal.removeFolder}
              onChange={(e) =>
                setModal((prev) => (prev ? { ...prev, removeFolder: e.target.checked } : null))
              }
            />
            <span>
              {L(
                <>同时删除本地扩展目录（<span className="lib-mono">{tildePath(extensionDir)}</span>）</>,
                <>Also delete local extension folder (<span className="lib-mono">{tildePath(extensionDir)}</span>)</>,
              )}
            </span>
          </label>
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={modal.openChrome}
              onChange={(e) =>
                setModal((prev) => (prev ? { ...prev, openChrome: e.target.checked } : null))
              }
            />
            <span>{L("在 Chrome 中定位该扩展详情页，方便点「移除」彻底清理", "Open the extension page in Chrome so you can click Remove")}</span>
          </label>
        </div>
        <div className="modal-foot lib-modal-foot">
          <button type="button" className="btn ghost btn-sm" onClick={() => setModal(null)}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn danger-fill btn-sm"
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            {L("确认卸载", "Confirm uninstall")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function BrowserMcpModals({
  browserGuideOpen,
  setBrowserGuideOpen,
  browserStatus,
  setBrowserStatus,
  browserOpenResult,
  setBrowserOpenResult,
  selectedBrowserId,
  setSelectedBrowserId,
  guideCopiedKey,
  copyGuideText,
  browserUninstallModal,
  setBrowserUninstallModal,
  handleConfirmUninstallBrowser,
  setNotice,
  busy,
}: BrowserMcpModalsProps) {
  return (
    <>
      {browserGuideOpen && (
        <BrowserGuideModal
          browserStatus={browserStatus}
          setBrowserStatus={setBrowserStatus}
          browserOpenResult={browserOpenResult}
          setBrowserOpenResult={setBrowserOpenResult}
          selectedBrowserId={selectedBrowserId}
          setSelectedBrowserId={setSelectedBrowserId}
          guideCopiedKey={guideCopiedKey}
          copyGuideText={copyGuideText}
          setNotice={setNotice}
          onClose={() => setBrowserGuideOpen(false)}
        />
      )}

      {browserUninstallModal && (
        <BrowserUninstallModal
          modal={browserUninstallModal}
          setModal={setBrowserUninstallModal}
          extensionDir={browserStatus?.extensionDir}
          busy={busy}
          onConfirm={handleConfirmUninstallBrowser}
        />
      )}
    </>
  );
}
