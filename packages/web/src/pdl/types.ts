export interface ChatUiState {
  lang?: 'zh' | 'en';
  draft?: Record<string, string>;
  workspace?: Record<string, unknown>;
  sendScope?: string;
  sendMode?: string;
  target: string;
  navHidden: boolean;
  viewCat: string | null;
  reply: string | null;
  pop: {
    kind: string;
    page?: string;
    preferredExpanded?: boolean;
    mode?: string;
    typed?: boolean;
    input?: string;
    up?: boolean;
    span?: number;
    fit?: boolean;
    q?: string;
    start?: number;
    end?: number;
    i?: number;
    mid?: string;
    text?: string;
    selection?: MessageQuoteSelection;
    source?: import('@cat-cafe/shared').CliOutputQuoteSource;
    selectionStart?: number;
    selectionEnd?: number;
  } | null;
  find: { q: string; scope: string; sort: string; active: boolean };
  group: string;
  projOpen?: Record<string, boolean>;
  tag: string | null;
  speaking: string | null;
  memberCard?: string | null;
  review?: unknown;
  contentModification?: unknown;
  multi: boolean;
  picked: Record<string, { text: boolean; blocks: Record<string, boolean> }>;
  execOpen: Record<string, boolean>;
  recordExpanded?: boolean;
  editing?: Record<string, boolean>;
  asking?: Record<string, boolean>;
  whisper: boolean;
  whisperTo: string[];
  renaming: boolean;
  queueOpen: boolean;
  clock: number; // the half-minute clock: text that changes with time (the replying line) reads it
  pendingMid?: string;
  pendingBlock?: string;
  lb?: {
    mid: string;
    block: string;
    i: number;
    target?: { kind: 'draftAttachment'; i: number };
    selection?: { x: number; y: number; width?: number; height?: number; at?: number } | null;
    words?: string;
  } | null;
  f: Record<string, unknown>;
  homeTitle?: string;
  homePin?: boolean;
  runtime?: { drafts: Record<string, { values: Record<string, unknown> }> };
  modal?: {
    kind: string;
    id?: string;
    to?: string;
    cats: string[];
    messageIds: string[];
    selectionItems?: MessageBundleSelectionItem[];
    busy?: boolean;
    error?: string;
  } | null;
}

export interface SidebarSnapshot extends SidebarSource {
  threads: import('./chat-models').ChatData['threads'];
  /** Rendering state before the first canonical list has been received. */
  load: string;
  threadId: string;
  executions: import('./chat-models').ChatData['executions'];
  projectPins: string[];
  projectNames: [string, string][];
  timeZone?: string;
}
export interface SidebarDiff {
  added: string[];
  changed: string[];
  removed: string[];
  orderChanged: boolean;
  fields: string[];
}

export interface ChatDiff {
  collections: Record<string, { added: string[]; changed: string[]; removed: string[]; orderChanged: boolean }>;
  fields: string[];
}

/** Select a resolved file synchronously before its reader is committed. */
export type FileSelection = (location: { w: string; p: string }) => boolean;
export interface ChatPort {
  threadId: string;
  themeReadScope?: {
    ensure: () => Promise<void>;
    snapshot: () => import('@/utils/api-session-identity').ApiSessionIdentity;
    subscribe: (listener: () => void) => () => void;
  };
  exportMids?: readonly string[] | null;
  exportReady: Promise<void>;
  state: ChatUiState;
  data: Record<string, unknown>;
  sidebarData: SidebarSnapshot;
  needed: (diff: { added: string[]; removed: string[] }) => void;
  action: (
    name: string,
    args: Record<string, string>,
    element?: HTMLElement,
    isCurrent?: () => boolean,
    selectFile?: FileSelection,
  ) => unknown;
  richRender: (kind: string, source: string, inline?: boolean) => Promise<string>;
  terminal: typeof import('./platform').terminal;
  workspaceXlsxPreviews?: (slots: HTMLElement[]) => void;
  get: (
    path: string,
    params?: Record<string, string>,
    options?: {
      afterCurrentGet?: boolean;
      signal?: AbortSignal;
      notifyFailure?: boolean;
      sessionIdentity?: import('@/utils/api-session-identity').ApiSessionIdentity;
    },
  ) => Promise<unknown>;
  post: (path: string, params: Record<string, string>, body: unknown) => Promise<unknown>;
  file: (path: string) => string;
  attach: (files: File[]) => void;
  navResize: {
    min: number;
    max: () => number;
    width: () => number;
    preview: (width: number) => void;
    commit: (width: number) => void;
    reset: () => void;
  };
}

declare global {
  interface Window {
    clowderChat: {
      start: (
        port: ChatPort,
        projections: typeof import('./chat-models').chatModels,
        readDefaultTheme?: () => Promise<unknown>,
      ) => Promise<void>;
      readonly messageJumpPending: boolean;
      readonly messageJumpTarget: string | null;
      update: (port?: ChatPort) => void;
      pushSidebar: (data: SidebarSnapshot) => SidebarDiff;
      pushProject: (data: Record<string, unknown>) => Record<string, SidebarDiff>;
      pushChat: (data: Record<string, unknown>) => ChatDiff;
      confirm: (kind: string, args: Record<string, unknown>) => Promise<boolean>;
      emit: (event: string, data: unknown) => unknown;
    };
  }
}

import type { MessageBundleSelectionItem } from '@cat-cafe/shared';
import type { MessageQuoteSelection } from './message-selection';
import type { SidebarSource } from './useSidebarBindings';
