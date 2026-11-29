import { create } from 'zustand';
import { saveSidebarSnapshot } from '@/utils/offline-store';
import { recordSidebarClientApply } from '@/utils/sidebar-projection-observability';

export type SidebarPresenceStatus = 'idle' | 'working' | 'done' | 'error';
export type SidebarSystemKind = 'connector_hub' | 'eval_domain' | 'cat_bedroom' | 'memory_ops' | 'collective_channel';

export interface SidebarPresence {
  readonly status: SidebarPresenceStatus;
  readonly cats?: readonly string[];
  readonly activeSince?: number;
}

/** F297 C0-C10: the complete and deliberately narrow Sidebar read model. */
export interface SidebarSnapshotRow {
  readonly id: string;
  readonly title: string | null;
  readonly participants: readonly string[];
  readonly pinned: boolean;
  readonly favorited: boolean;
  readonly labels: readonly string[];
  readonly preferredCats: readonly string[];
  readonly projectPath: string;
  readonly lastActiveAt: number;
  readonly systemKind: SidebarSystemKind | null;
  readonly isHubThread: boolean;
  readonly unreadCount: number;
  readonly hasUserMention: boolean;
  readonly presence: SidebarPresence;
}

export type SidebarCommandField = 'title' | 'pinned' | 'favorited' | 'labels' | 'preferredCats' | 'attention';

export interface SidebarCommandValueMap {
  title: string;
  pinned: boolean;
  favorited: boolean;
  labels: readonly string[];
  preferredCats: readonly string[];
  attention: { readonly unreadCount: number; readonly hasUserMention: boolean };
}

export interface PendingSidebarCommand<F extends SidebarCommandField = SidebarCommandField> {
  readonly id: string;
  readonly threadId: string;
  readonly field: F;
  readonly value: SidebarCommandValueMap[F];
  readonly confirmed?: boolean;
}

export interface SidebarTabCounts {
  readonly pinned: number;
  readonly recent: number;
  readonly project: number;
  readonly system: number;
  readonly favorites: number;
}

export interface SidebarSnapshotMeta {
  readonly totalCount: number;
  readonly returnedCount: number;
  readonly hasMore: boolean;
  readonly nextOffset: number;
  readonly tabCounts: SidebarTabCounts;
  readonly uncategorizedCount: number;
  readonly projectPaths: readonly string[];
}

export interface SidebarProjectionState {
  rows: readonly SidebarSnapshotRow[];
  sidebarMeta: SidebarSnapshotMeta | null;
  appliedGeneration: number;
  hasCanonicalSnapshot: boolean;
  pendingThreadCommands: Readonly<Record<string, PendingSidebarCommand>>;
  refreshing: boolean;
  loadingMore: boolean;
  applySidebarSnapshot: (
    snapshot: readonly SidebarSnapshotRow[],
    requestGeneration: number,
    options?: {
      source?: 'server' | 'cache';
      mode?: 'replace' | 'append';
      meta?: SidebarSnapshotMeta | null;
    },
  ) => boolean;
  beginSidebarCommand: <F extends SidebarCommandField>(
    threadId: string,
    field: F,
    value: SidebarCommandValueMap[F],
    confirmed?: boolean,
  ) => string;
  confirmSidebarCommand: (commandId: string) => void;
  failSidebarCommand: (commandId: string) => void;
  clearSidebarCommand: (threadId: string, field: SidebarCommandField) => void;
  setRefreshing: (refreshing: boolean) => void;
  setLoadingMore: (loadingMore: boolean) => void;
}

let commandSequence = 0;

function commandKey(threadId: string, field: SidebarCommandField): string {
  return `${threadId}\u0000${field}`;
}

function equalStringArrays(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function copySnapshotRow(row: SidebarSnapshotRow): SidebarSnapshotRow {
  return {
    ...row,
    participants: [...row.participants],
    labels: [...row.labels],
    preferredCats: [...row.preferredCats],
    presence: { ...row.presence, ...(row.presence.cats ? { cats: [...row.presence.cats] } : {}) },
  };
}

function rowObservesCommand(row: SidebarSnapshotRow, command: PendingSidebarCommand): boolean {
  switch (command.field) {
    case 'title':
      return row.title === command.value;
    case 'pinned':
      return row.pinned === command.value;
    case 'favorited':
      return row.favorited === command.value;
    case 'labels':
      return equalStringArrays(row.labels, command.value as readonly string[]);
    case 'preferredCats':
      return equalStringArrays(row.preferredCats, command.value as readonly string[]);
    case 'attention': {
      const value = command.value as SidebarCommandValueMap['attention'];
      return row.unreadCount === value.unreadCount && row.hasUserMention === value.hasUserMention;
    }
  }
}

function retireObservedCommands(
  rows: readonly SidebarSnapshotRow[],
  pending: Readonly<Record<string, PendingSidebarCommand>>,
): Readonly<Record<string, PendingSidebarCommand>> {
  const rowById = new Map(rows.map((row) => [row.id, row]));
  let changed = false;
  const next: Record<string, PendingSidebarCommand> = {};
  for (const [key, command] of Object.entries(pending)) {
    const row = rowById.get(command.threadId);
    if (row && rowObservesCommand(row, command)) {
      changed = true;
      continue;
    }
    next[key] = command;
  }
  return changed ? next : pending;
}

function mergeAppendedSnapshotRows(
  existing: readonly SidebarSnapshotRow[],
  incoming: readonly SidebarSnapshotRow[],
): SidebarSnapshotRow[] {
  const indexById = new Map<string, number>();
  const merged = existing.map((row, index) => {
    indexById.set(row.id, index);
    return row;
  });
  for (const row of incoming) {
    const copied = copySnapshotRow(row);
    const existingIndex = indexById.get(copied.id);
    if (existingIndex !== undefined) {
      merged[existingIndex] = copied;
    } else {
      indexById.set(copied.id, merged.length);
      merged.push(copied);
    }
  }
  return merged;
}

export const useSidebarProjectionStore = create<SidebarProjectionState>((set, get) => ({
  rows: [],
  sidebarMeta: null,
  appliedGeneration: 0,
  hasCanonicalSnapshot: false,
  pendingThreadCommands: {},
  refreshing: false,
  loadingMore: false,

  applySidebarSnapshot: (snapshot, requestGeneration, options = {}) => {
    const applyStartedAt = performance.now();
    const source = options.source ?? 'server';
    const mode = options.mode ?? 'replace';
    const state = get();
    if (source === 'cache') {
      if (state.hasCanonicalSnapshot) return false;
    } else if (mode === 'append') {
      if (requestGeneration < state.appliedGeneration) return false;
    } else if (requestGeneration <= state.appliedGeneration) {
      return false;
    }

    const rows = mode === 'append' ? mergeAppendedSnapshotRows(state.rows, snapshot) : snapshot.map(copySnapshotRow);
    const nextMeta =
      options.meta !== undefined
        ? options.meta
        : mode === 'append'
          ? state.sidebarMeta
          : source === 'server'
            ? null
            : state.sidebarMeta;

    set({
      rows,
      sidebarMeta: nextMeta,
      ...(source === 'server'
        ? { appliedGeneration: Math.max(state.appliedGeneration, requestGeneration), hasCanonicalSnapshot: true }
        : undefined),
      pendingThreadCommands:
        source === 'server' ? retireObservedCommands(rows, state.pendingThreadCommands) : state.pendingThreadCommands,
    });

    if (source === 'server') {
      recordSidebarClientApply(rows.length, Math.round((performance.now() - applyStartedAt) * 1_000) / 1_000);
      void saveSidebarSnapshot(rows).catch(() => {});
    }
    return true;
  },

  beginSidebarCommand: (threadId, field, value, confirmed) => {
    commandSequence += 1;
    const id = `sidebar-command-${commandSequence}`;
    const key = commandKey(threadId, field);
    set((state) => ({
      pendingThreadCommands: {
        ...state.pendingThreadCommands,
        [key]: { id, threadId, field, value, ...(confirmed ? { confirmed } : {}) } as PendingSidebarCommand,
      },
    }));
    return id;
  },

  confirmSidebarCommand: (commandId) => {
    set((state) => {
      const match = Object.entries(state.pendingThreadCommands).find(([, command]) => command.id === commandId);
      if (!match) return state;
      const [key, command] = match;
      return { pendingThreadCommands: { ...state.pendingThreadCommands, [key]: { ...command, confirmed: true } } };
    });
  },

  failSidebarCommand: (commandId) => {
    set((state) => {
      const match = Object.entries(state.pendingThreadCommands).find(([, command]) => command.id === commandId);
      if (!match) return state;
      const [key] = match;
      const next = { ...state.pendingThreadCommands };
      delete next[key];
      return { pendingThreadCommands: next };
    });
  },

  clearSidebarCommand: (threadId, field) => {
    const key = commandKey(threadId, field);
    set((state) => {
      if (!state.pendingThreadCommands[key]) return state;
      const next = { ...state.pendingThreadCommands };
      delete next[key];
      return { pendingThreadCommands: next };
    });
  },

  setRefreshing: (refreshing) => set({ refreshing }),
  setLoadingMore: (loadingMore) => set({ loadingMore }),
}));

export function projectSidebarRows(
  state: Pick<SidebarProjectionState, 'rows' | 'pendingThreadCommands'>,
): SidebarSnapshotRow[] {
  if (Object.keys(state.pendingThreadCommands).length === 0) return [...state.rows];
  const commandsByThread = new Map<string, PendingSidebarCommand[]>();
  for (const command of Object.values(state.pendingThreadCommands)) {
    const commands = commandsByThread.get(command.threadId) ?? [];
    commands.push(command);
    commandsByThread.set(command.threadId, commands);
  }

  return state.rows.map((row) => {
    const commands = commandsByThread.get(row.id);
    if (!commands) return row;
    let projected = row;
    for (const command of commands) {
      switch (command.field) {
        case 'title':
          projected = { ...projected, title: command.value as string };
          break;
        case 'pinned':
          projected = { ...projected, pinned: command.value as boolean };
          break;
        case 'favorited':
          projected = { ...projected, favorited: command.value as boolean };
          break;
        case 'labels':
          projected = { ...projected, labels: command.value as readonly string[] };
          break;
        case 'preferredCats':
          projected = { ...projected, preferredCats: command.value as readonly string[] };
          break;
        case 'attention': {
          const value = command.value as SidebarCommandValueMap['attention'];
          const hidesTerminalPresence =
            (projected.presence.status === 'done' || projected.presence.status === 'error') &&
            value.unreadCount === 0 &&
            !value.hasUserMention;
          projected = {
            ...projected,
            unreadCount: value.unreadCount,
            hasUserMention: value.hasUserMention,
            presence: hidesTerminalPresence ? { status: 'idle' } : projected.presence,
          };
          break;
        }
      }
    }
    return projected;
  });
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function parseActiveSince(status: SidebarPresenceStatus, value: unknown): { activeSince: number } | undefined {
  if (status !== 'working' || typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return { activeSince: value };
}

export function parseSidebarSnapshotMeta(value: unknown): SidebarSnapshotMeta | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const rawCounts =
    raw.tabCounts && typeof raw.tabCounts === 'object' ? (raw.tabCounts as Record<string, unknown>) : null;
  if (!rawCounts) return null;
  return {
    totalCount: Math.max(0, Math.floor(finiteNumber(raw.totalCount))),
    returnedCount: Math.max(0, Math.floor(finiteNumber(raw.returnedCount))),
    hasMore: raw.hasMore === true,
    nextOffset: Math.max(0, Math.floor(finiteNumber(raw.nextOffset))),
    tabCounts: {
      pinned: Math.max(0, Math.floor(finiteNumber(rawCounts.pinned))),
      recent: Math.max(0, Math.floor(finiteNumber(rawCounts.recent))),
      project: Math.max(0, Math.floor(finiteNumber(rawCounts.project))),
      system: Math.max(0, Math.floor(finiteNumber(rawCounts.system))),
      favorites: Math.max(0, Math.floor(finiteNumber(rawCounts.favorites))),
    },
    uncategorizedCount: Math.max(0, Math.floor(finiteNumber(raw.uncategorizedCount))),
    projectPaths: strings(raw.projectPaths),
  };
}

/** Strip the wider Thread response down to the C0-C10 boundary before storage. */
export function parseSidebarSnapshotRows(value: unknown): SidebarSnapshotRow[] {
  if (!Array.isArray(value)) return [];
  const rows: SidebarSnapshotRow[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== 'string') continue;
    const rawPresence =
      raw.presence && typeof raw.presence === 'object' ? (raw.presence as Record<string, unknown>) : {};
    const status = ['idle', 'working', 'done', 'error'].includes(String(rawPresence.status))
      ? (rawPresence.status as SidebarPresenceStatus)
      : 'idle';
    const systemKind = ['connector_hub', 'eval_domain', 'cat_bedroom', 'memory_ops', 'collective_channel'].includes(
      String(raw.systemKind),
    )
      ? (raw.systemKind as SidebarSystemKind)
      : null;
    rows.push({
      id: raw.id,
      title: typeof raw.title === 'string' ? raw.title : null,
      participants: strings(raw.participants),
      pinned: raw.pinned === true,
      favorited: raw.favorited === true,
      labels: strings(raw.labels),
      preferredCats: strings(raw.preferredCats),
      projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : 'default',
      lastActiveAt: finiteNumber(raw.lastActiveAt),
      systemKind,
      isHubThread: raw.isHubThread === true || systemKind === 'connector_hub',
      unreadCount: Math.max(0, Math.floor(finiteNumber(raw.unreadCount))),
      hasUserMention: raw.hasUserMention === true,
      presence: {
        status,
        ...(strings(rawPresence.cats).length > 0 ? { cats: strings(rawPresence.cats) } : {}),
        ...parseActiveSince(status, rawPresence.activeSince),
      },
    });
  }
  return rows;
}
