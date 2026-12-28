import type { GitDiffScope, Project, Work, WorkCardRef, WorkKind } from "./api.ts";
import { basenameOfPath, canonicalizeFileRef, parseLocalFileRef } from "./fileRef.ts";
import { tr } from "./i18n.ts";
import { SCENE_WIDTH_SPEC, clampPaneWidth, type StorageLike } from "./paneWidth.ts";
import { snapshotTitle } from "./topicImages.ts";

export const WORKBENCH_STORAGE_KEY = "clowder-workbench-v1";
export const WORKBENCH_STORAGE_VERSION = 1;

export type ApprovalPin = { approvalId: string; ref: WorkCardRef };

export type PreviewTab =
  // Until the detail request succeeds, a plugin may only have supplied the id.
  // sanitizeTab persists only complete work metadata.
  | {
      id: string;
      kind: "work";
      workId: string;
      title: string;
      version?: number;
      slug?: string;
      kindTag?: WorkKind;
      approvalPin?: ApprovalPin;
      pinned?: boolean;
    }
  // Unpublished visuals are session-only. Never serialize their source.
  | { id: string; kind: "visual"; title: string; html?: string; file?: string; pinned?: boolean };

export type BrowserTab = {
  id: string;
  kind: "browser";
  url: string;
  title: string;
  pinned?: boolean;
  owner?: string;
  operator?: string;
  operation?: string;
  paused?: boolean;
};

export type TerminalTabStatus = "connecting" | "running" | "exited" | "error";

export type TerminalTab = {
  id: string;
  kind: "terminal";
  title: string;
  cwd: string;
  sessionId?: string;
  shell?: string;
  status?: TerminalTabStatus;
  pinned?: boolean;
};

export type WorkbenchTab =
  | BrowserTab
  | TerminalTab
  | PreviewTab
  | {
      id: string;
      kind: "file";
      title: string;
      fileRef: string;
      canonicalPath?: string;
      pinned?: boolean;
    }
  | {
      id: string;
      kind: "diff";
      title: string;
      repoPath: string;
      repoName: string;
      relPath: string;
      status: string;
      branch?: string;
      dirName?: string;
      diffScope?: GitDiffScope;
      pinned?: boolean;
    };

export type DocumentTab = Exclude<WorkbenchTab, PreviewTab | BrowserTab | TerminalTab>;

export type CenterTab = WorkbenchTab;

function attachmentDisplayTitle(fileRef: string, basename: string): string {
  const base = snapshotTitle(basename);
  if (/(?:^|[\\/])[^\\/]+\.attachments[\\/]/.test(fileRef)) {
    const idx = base.indexOf("__");
    if (idx > 0 && idx + 2 < base.length) {
      return base.slice(idx + 2);
    }
  }
  return base;
}

export function makeFileCenterTab(fileRef: string, projects: Project[]): DocumentTab {
  const parsed = parseLocalFileRef(fileRef);
  const canonical = canonicalizeFileRef(fileRef, projects);
  const title = attachmentDisplayTitle(parsed.displayPath || fileRef, parsed.basename || fileRef);
  return {
    id: `file:${canonical}`,
    kind: "file",
    title,
    fileRef,
    canonicalPath: canonical,
  };
}

export function makeDiffCenterTab(params: {
  repoPath: string;
  repoName: string;
  relPath: string;
  status: string;
  branch?: string;
  dirName?: string;
  diffScope?: GitDiffScope;
}): DocumentTab {
  const title = basenameOfPath(params.relPath) || params.relPath;
  return {
    id: `diff:${params.repoPath.replace(/[\\/]+$/, "")}::${params.relPath}`,
    kind: "diff",
    title,
    ...params,
  };
}

export function makeWorkCenterTab(
  work: Pick<Work, "id" | "title" | "slug" | "kind" | "latestVersion"> | string,
  version?: number,
  approvalPin?: ApprovalPin,
): Extract<PreviewTab, { kind: "work" }> {
  const workId = typeof work === "string" ? work : work.id;
  const tab = { id: `work:${workId}`, kind: "work" as const, workId, ...(approvalPin && { approvalPin }) };
  return typeof work === "string"
    ? { ...tab, title: tr("作品预览", "Work preview"), ...(version !== undefined ? { version } : {}) }
    : {
        ...tab,
        title: work.title,
        slug: work.slug,
        kindTag: work.kind,
        ...(version !== undefined ? { version } : {}),
      };
}

export interface TopicWorkbench {
  tabs: WorkbenchTab[];
  /** Currently active tab in the right workbench, or undefined when browsing 文件/作品/更改. */
  activeTabId?: string;
  sceneOpen: boolean;
  /** True when opening a tab auto-expanded a closed right workbench (closing the last tab collapses it). */
  sceneOpenedByTab?: boolean;
  /** Reader width ratio (panel width / viewport width) when viewing an open tab. */
  sceneWidthRatio?: number;
  /** Browse width ratio (panel width / viewport width) when viewing 文件/作品/更改. */
  browseWidthRatio?: number;
}

export interface WorkbenchStorage extends StorageLike {
  removeItem?(key: string): void;
}

export const EMPTY_TOPIC_WORKBENCH: TopicWorkbench = {
  tabs: [],
  sceneOpen: false,
};

function getDefaultStorage(): WorkbenchStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeTab(raw: unknown): WorkbenchTab | null {
  if (!isRecord(raw)) return null;
  const { id, kind, title } = raw;
  if (!isNonEmptyString(id) || !isNonEmptyString(title)) return null;
  const pinned = raw.pinned === true ? { pinned: true } : {};
  if (kind === "work") {
    const { workId, version, slug, kindTag } = raw;
    const hasApprovalPin = "approvalPin" in raw;
    const resolvedVersion =
      version === undefined
        ? undefined
        : typeof version === "number" && Number.isSafeInteger(version) && version >= 1
          ? version
          : null;
    if (
      !isNonEmptyString(workId) ||
      id !== `work:${workId}` ||
      (!isNonEmptyString(slug) && !(hasApprovalPin && (slug === undefined || slug === ""))) ||
      resolvedVersion === null ||
      (resolvedVersion === undefined && hasApprovalPin) ||
      (kindTag !== "doc" && kindTag !== "html" && kindTag !== "image" && kindTag !== "media")
    ) {
      return null;
    }
    const tab = {
      id, kind, workId, title, ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}), slug, kindTag, ...pinned,
    } as const;
    if (!hasApprovalPin) return tab;
    if (resolvedVersion === undefined) return null;
    const pin = raw.approvalPin;
    if (!isRecord(pin) || !isNonEmptyString(pin.approvalId) || !isRecord(pin.ref)) return null;
    const ref = pin.ref;
    if (ref.workId !== workId || ref.version !== resolvedVersion || ref.kind !== kindTag ||
        !isNonEmptyString(ref.title) || (ref.agentName != null && typeof ref.agentName !== "string") ||
        (ref.slug != null && typeof ref.slug !== "string") ||
        (ref.fileName != null && typeof ref.fileName !== "string")) return null;
    return { ...tab, approvalPin: { approvalId: pin.approvalId, ref: {
      workId, version: resolvedVersion, kind: kindTag, title: ref.title, slug: ref.slug ?? "", fileName: ref.fileName ?? "",
      ...(typeof ref.agentName === "string" && { agentName: ref.agentName }),
    } } };
  }
  if (kind === "file") {
    if (!isNonEmptyString(raw.fileRef)) return null;
    return {
      id,
      kind,
      title,
      fileRef: raw.fileRef,
      ...(isNonEmptyString(raw.canonicalPath) ? { canonicalPath: raw.canonicalPath } : {}),
      ...pinned,
    };
  }
  if (kind === "terminal") {
    if (typeof raw.cwd !== "string") return null;
    return {
      id,
      kind,
      title,
      cwd: raw.cwd,
      ...(isNonEmptyString(raw.sessionId) ? { sessionId: raw.sessionId } : {}),
      ...(isNonEmptyString(raw.shell) ? { shell: raw.shell } : {}),
      ...pinned,
    };
  }
  if (kind === "diff") {
    if (
      !isNonEmptyString(raw.repoPath) ||
      !isNonEmptyString(raw.repoName) ||
      !isNonEmptyString(raw.relPath) ||
      !isNonEmptyString(raw.status)
    ) {
      return null;
    }
    const diffScope = raw.diffScope === "branch" || raw.diffScope === "working" ? raw.diffScope : undefined;
    return {
      id,
      kind,
      title,
      repoPath: raw.repoPath,
      repoName: raw.repoName,
      relPath: raw.relPath,
      status: raw.status,
      ...(isNonEmptyString(raw.branch) ? { branch: raw.branch } : {}),
      ...(isNonEmptyString(raw.dirName) ? { dirName: raw.dirName } : {}),
      ...(diffScope ? { diffScope } : {}),
      ...pinned,
    };
  }
  return null;
}

function sanitizeTabs(raw: unknown): WorkbenchTab[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tabs: WorkbenchTab[] = [];
  for (const entry of raw) {
    const tab = sanitizeTab(entry);
    if (!tab || seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push(tab);
  }
  return tabs;
}

function sanitizeActiveTabId(
  tabs: WorkbenchTab[],
  rawActiveTabId: unknown,
  rawLegacyPreviewId: unknown,
): string | undefined {
  if (
    typeof rawActiveTabId === "string" &&
    rawActiveTabId !== "chat" &&
    tabs.some((tab) => tab.id === rawActiveTabId)
  ) {
    return rawActiveTabId;
  }
  if (
    typeof rawLegacyPreviewId === "string" &&
    tabs.some((tab) => tab.id === rawLegacyPreviewId)
  ) {
    return rawLegacyPreviewId;
  }
  return undefined;
}

function sanitizeWidthRatio(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
    return undefined;
  }
  return raw;
}

export function sanitizeTopicWorkbench(raw: unknown): TopicWorkbench {
  const record = isRecord(raw) ? raw : {};
  const tabs = sanitizeTabs(record.tabs);
  const activeTabId = sanitizeActiveTabId(tabs, record.activeTabId, record.activePreviewId);
  const sceneWidthRatio = sanitizeWidthRatio(record.sceneWidthRatio);
  const browseWidthRatio = sanitizeWidthRatio(record.browseWidthRatio);
  const rawOpenedByTab = record.sceneOpenedByTab === true;
  // If the panel was only auto-opened for transient visuals dropped on reload, restore it closed.
  const sceneOpen = record.sceneOpen === true && !(rawOpenedByTab && tabs.length === 0);
  const sceneOpenedByTab = sceneOpen && activeTabId !== undefined && rawOpenedByTab;
  return {
    tabs,
    ...(activeTabId !== undefined ? { activeTabId } : {}),
    sceneOpen,
    ...(sceneOpenedByTab ? { sceneOpenedByTab: true } : {}),
    ...(sceneWidthRatio !== undefined ? { sceneWidthRatio } : {}),
    ...(browseWidthRatio !== undefined ? { browseWidthRatio } : {}),
  };
}

export function readWorkbenchStore(
  storage: WorkbenchStorage | null = getDefaultStorage(),
): Record<string, TopicWorkbench> {
  if (!storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(WORKBENCH_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== WORKBENCH_STORAGE_VERSION ||
    !isRecord(parsed.topics)
  ) {
    return {};
  }
  const out: Record<string, TopicWorkbench> = {};
  for (const [topicId, entry] of Object.entries(parsed.topics)) {
    if (!topicId || !isRecord(entry)) continue;
    out[topicId] = sanitizeTopicWorkbench(entry);
  }
  return out;
}

export function readTopicWorkbench(
  topicId: string,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): TopicWorkbench {
  if (!topicId) return EMPTY_TOPIC_WORKBENCH;
  return readWorkbenchStore(storage)[topicId] ?? EMPTY_TOPIC_WORKBENCH;
}

export function writeTopicWorkbench(
  topicId: string,
  state: TopicWorkbench,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): void {
  if (!topicId || !storage) return;
  const topics = readWorkbenchStore(storage);
  topics[topicId] = sanitizeTopicWorkbench(state);
  try {
    storage.setItem(
      WORKBENCH_STORAGE_KEY,
      JSON.stringify({ version: WORKBENCH_STORAGE_VERSION, topics }),
    );
  } catch {
    // ignore storage quota or private-mode errors
  }
}

export function removeTopicWorkbench(
  topicId: string,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): void {
  if (!topicId || !storage) return;
  const topics = readWorkbenchStore(storage);
  if (!(topicId in topics)) return;
  delete topics[topicId];
  try {
    if (Object.keys(topics).length === 0 && typeof storage.removeItem === "function") {
      storage.removeItem(WORKBENCH_STORAGE_KEY);
    } else {
      storage.setItem(
        WORKBENCH_STORAGE_KEY,
        JSON.stringify({ version: WORKBENCH_STORAGE_VERSION, topics }),
      );
    }
  } catch {
    // ignore storage errors
  }
}

export function isTabPinned(tab: object): boolean {
  return (tab as { pinned?: unknown }).pinned === true;
}

function withTabPinned(tab: WorkbenchTab, pinned: boolean): WorkbenchTab {
  if (pinned) return { ...tab, pinned: true };
  const next = { ...tab };
  delete next.pinned;
  return next;
}

function withSceneOpenedByTab(
  state: TopicWorkbench,
  openedByTab: boolean,
): TopicWorkbench {
  if (openedByTab) return { ...state, sceneOpenedByTab: true };
  if (!state.sceneOpenedByTab) return state;
  const next = { ...state };
  delete next.sceneOpenedByTab;
  return next;
}

export function upsertTab(state: TopicWorkbench, nextTab: WorkbenchTab): TopicWorkbench {
  const openedByTab = !state.sceneOpen || state.sceneOpenedByTab === true;
  const idx = state.tabs.findIndex((tab) => tab.id === nextTab.id);
  if (idx >= 0) {
    const existing = state.tabs[idx];
    if (isTabPinned(existing)) {
      // Work tabs still refresh resolved metadata / selected version while preserving pin state.
      if (nextTab.kind === "work") {
        const tabs = state.tabs.map((tab, i) => (i === idx ? withTabPinned(nextTab, true) : tab));
        return withSceneOpenedByTab({ ...state, tabs, activeTabId: nextTab.id, sceneOpen: true }, openedByTab);
      }
      // Pinned file/diff/visual tabs resist metadata overwrite; simply focus and open workbench.
      if (state.activeTabId === existing.id && state.sceneOpen) return state;
      return withSceneOpenedByTab({ ...state, activeTabId: existing.id, sceneOpen: true }, openedByTab);
    }
    const tabs = state.tabs.map((tab, i) => (i === idx ? nextTab : tab));
    return withSceneOpenedByTab({ ...state, tabs, activeTabId: nextTab.id, sceneOpen: true }, openedByTab);
  }
  return withSceneOpenedByTab(
    { ...state, tabs: [...state.tabs, nextTab], activeTabId: nextTab.id, sceneOpen: true },
    openedByTab,
  );
}

export function selectTab(state: TopicWorkbench, tabId?: string): TopicWorkbench {
  if (!tabId || tabId === "chat") {
    if (state.activeTabId === undefined && !state.sceneOpenedByTab) return state;
    const next = { ...state };
    delete next.activeTabId;
    delete next.sceneOpenedByTab;
    return next;
  }
  const target = state.tabs.find((tab) => tab.id === tabId);
  if (!target) return state;
  if (state.activeTabId === target.id && state.sceneOpen) return state;
  const openedByTab = !state.sceneOpen || state.sceneOpenedByTab === true;
  return withSceneOpenedByTab({ ...state, activeTabId: target.id, sceneOpen: true }, openedByTab);
}

export type CloseScope = "current" | "others" | "right" | "all";

export function getBatchCloseCounts(state: Pick<TopicWorkbench, "tabs">, anchorId: string) {
  const counts = { current: 0, others: 0, right: 0, all: 0, pinned: 0 };
  const anchor = state.tabs.findIndex(t => t.id === anchorId);
  state.tabs.forEach((tab, i) => {
    if (isTabPinned(tab)) { counts.pinned++; return; }
    counts.all++;
    if (anchor < 0) return;
    if (i === anchor) counts.current++;
    else counts.others++;
    if (i > anchor) counts.right++;
  });
  return counts;
}

export function resolveBatchClose(state: TopicWorkbench, anchorId: string, scope: CloseScope) {
  const anchor = state.tabs.findIndex(t => t.id === anchorId);
  const closed = state.tabs.filter((tab, i) => {
    if (isTabPinned(tab)) return false;
    if (scope === "all") return true;
    if (anchor < 0) return false;
    if (scope === "current") return i === anchor;
    return scope === "others" ? i !== anchor : i > anchor;
  });
  return { closed, next: applyClosedTabs(state, closed, anchorId, scope) };
}

export function applyClosedTabs(state: TopicWorkbench, closed: WorkbenchTab[], anchorId: string, scope: CloseScope) {
  const targets = new Map(closed.map(tab => [tab.id, tab]));
  const tabs = state.tabs.filter(tab => {
    const target = targets.get(tab.id);
    if (!target || isTabPinned(tab) || target.kind !== tab.kind) return true;
    return tab.kind === "terminal" && target.kind === "terminal" && tab.sessionId !== target.sessionId;
  });
  if (tabs.length === state.tabs.length) return state;
  if (!state.activeTabId || tabs.some(t => t.id === state.activeTabId)) return { ...state, tabs };
  if (tabs.length) {
    const preferAnchor = (scope === "others" || scope === "right") && tabs.some(t => t.id === anchorId);
    const active = state.tabs.findIndex(t => t.id === state.activeTabId);
    const remaining = new Set(tabs.map(t => t.id));
    const right = state.tabs.find((t, i) => i > active && remaining.has(t.id));
    return { ...state, tabs, activeTabId: preferAnchor ? anchorId : (right ?? tabs[tabs.length - 1]).id };
  }
  const next = { ...state, tabs, sceneOpen: state.sceneOpenedByTab ? false : state.sceneOpen };
  delete next.activeTabId;
  delete next.sceneOpenedByTab;
  return next;
}

export function closeTab(state: TopicWorkbench, tabId: string): TopicWorkbench {
  return resolveBatchClose(state, tabId, "current").next;
}


export function toggleTabPinned(state: TopicWorkbench, tabId: string): TopicWorkbench {
  const idx = state.tabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) return state;
  const tabs = state.tabs.map((tab, i) =>
    i === idx ? withTabPinned(tab, !isTabPinned(tab)) : tab,
  );
  return { ...state, tabs };
}

export function setSceneOpen(state: TopicWorkbench, open: boolean): TopicWorkbench {
  if (state.sceneOpen === open && !state.sceneOpenedByTab) return state;
  const next = { ...state, sceneOpen: open };
  delete next.sceneOpenedByTab;
  return next;
}

export function setSceneWidthRatio(state: TopicWorkbench, rawRatio: number): TopicWorkbench {
  const ratio = sanitizeWidthRatio(rawRatio);
  if (ratio === undefined || state.sceneWidthRatio === ratio) return state;
  return { ...state, sceneWidthRatio: ratio };
}

export function setBrowseWidthRatio(state: TopicWorkbench, rawRatio: number): TopicWorkbench {
  const ratio = sanitizeWidthRatio(rawRatio);
  if (ratio === undefined || state.browseWidthRatio === ratio) return state;
  return { ...state, browseWidthRatio: ratio };
}

export function sceneWidthRatioFromWidth(width: number, viewportWidth: number): number {
  const vp = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const safeWidth = clampPaneWidth(width, SCENE_WIDTH_SPEC);
  return Math.min(1, Math.max(0, safeWidth / vp));
}

export function sceneWidthFromRatio(
  ratio: number,
  viewportWidth: number,
  effectiveMaxWidth: number,
): number {
  const vp = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const validRatio = sanitizeWidthRatio(ratio);
  const raw = validRatio !== undefined ? vp * validRatio : SCENE_WIDTH_SPEC.defaultWidth;
  return clampPaneWidth(raw, SCENE_WIDTH_SPEC, effectiveMaxWidth);
}

export function returnToApproval(state: TopicWorkbench, overlay: boolean, tabId?: string) {
  if (overlay) return setSceneOpen(state, false);
  if (!tabId) return state;
  return state.tabs.find(tab => tab.id === tabId)?.pinned
    ? setSceneOpen(state, false)
    : closeTab(state, tabId);
}
