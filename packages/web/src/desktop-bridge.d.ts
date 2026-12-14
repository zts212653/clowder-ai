type DesktopUpdatePromptAction = 'download' | 'install' | 'later' | 'skip' | 'open-release' | 'dismiss';

interface DesktopUpdateAvailablePromptPayload {
  kind: 'available';
  version: string;
  currentVersion: string;
  platform: 'windows' | 'macos';
  assetName: string;
  releaseUrl: string;
  releaseNotes: string;
}

interface DesktopUpdateReadyPromptPayload {
  kind: 'ready-to-install';
  version: string;
  platform: 'windows' | 'macos';
  assetName: string;
}

interface DesktopUpdateUpToDatePromptPayload {
  kind: 'up-to-date';
  version: string;
}

interface DesktopUpdateCheckFailedPromptPayload {
  kind: 'check-failed';
  version: string;
  releaseUrl: string;
}

type DesktopUpdatePromptPayload =
  | DesktopUpdateAvailablePromptPayload
  | DesktopUpdateReadyPromptPayload
  | DesktopUpdateUpToDatePromptPayload
  | DesktopUpdateCheckFailedPromptPayload;

interface DesktopUpdateProgressPayload {
  phase: 'downloading';
  version: string;
  assetName: string;
  progress: number;
}

interface DesktopUpdateSettings {
  autoCheck: boolean;
}

type DesktopInterfaceReloadStatus = 'ready' | 'attachment' | 'draft' | 'busy' | 'document' | 'file';

/** The plugin's compact status line; `progress` is 0..1 when a download is measurable. */
interface DesktopUpdateStatusValue {
  text: string;
  action?: 'download' | 'restart' | 'retry';
  progress?: number;
}

type DesktopClientUpdateAction = 'download' | 'restart' | 'retry' | 'open-folder' | 'ready';

interface DesktopUpgradeResult {
  status: string;
  version: string;
  message?: string;
}

/** The one-shot resume snapshot written before an update restart. */
interface DesktopRestartResumeSnapshot {
  version: 1;
  savedAt: number;
  threadId: string;
  /** Optional: absent in snapshots written before owner scoping; otherwise a non-empty bounded string. */
  ownerUserId?: string;
  route?: { pathname: string; search: string; hash: string };
  reading?: { messageId: string; block?: string } | null;
  draft?: {
    text?: string;
    contexts?: readonly unknown[];
    reply?: { id: string; content?: string; senderCatId?: string | null } | null;
  } | null;
  workbench?: { open: boolean; active: string | null; tabs: string[] } | null;
  queue?: { pending: number; running: number } | null;
}

interface DesktopBridge {
  onPrepareInterfaceReload?: (prepare: () => Promise<DesktopInterfaceReloadStatus>) => () => void;
  onStatus(callback: (message: string) => void): () => void;
  onUpdatePrompt(callback: (prompt: DesktopUpdatePromptPayload) => void): () => void;
  onUpdateProgress(callback: (progress: DesktopUpdateProgressPayload | null) => void): () => void;
  getUpdateSettings(): Promise<DesktopUpdateSettings>;
  setUpdateAutoCheck(enabled: boolean): Promise<DesktopUpdateSettings>;
  updatePromptReady(): Promise<DesktopUpdatePromptPayload | null>;
  checkForUpdates(): Promise<void>;
  sendUpdatePromptAction(action: DesktopUpdatePromptAction, version: string): void;
  consumeRestartResume?(): Promise<DesktopRestartResumeSnapshot | null>;
  getLastUpgradeResult?(): Promise<DesktopUpgradeResult | null>;
  onClientUpdateStatus?(callback: (value: DesktopUpdateStatusValue | null) => void): () => void;
  clientUpdateAction?(action: DesktopClientUpdateAction, snapshot?: DesktopRestartResumeSnapshot): Promise<void>;
}

interface Window {
  desktopBridge?: DesktopBridge;
}
