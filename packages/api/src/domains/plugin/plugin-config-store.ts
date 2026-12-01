import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { configEventBus, createChangeSetId } from '../../config/config-event-bus.js';
import { writeFileAtomic } from '../../config/write-file-atomic.js';
import type { OperationState } from './operations/operation-state-machine.js';

/** Plugin config can hold secrets: owner read/write only. */
const PLUGIN_CONFIG_MODE = { mode: 0o600 };

const CONFIG_DIR = '.cat-cafe';
const PLUGIN_CONFIG_SUBDIR = 'plugin-config';

function resolvePluginConfigDir(projectRoot: string): string {
  return resolve(projectRoot, CONFIG_DIR, PLUGIN_CONFIG_SUBDIR);
}

function resolvePluginConfigPath(projectRoot: string, pluginId: string): string {
  return resolve(resolvePluginConfigDir(projectRoot), `${pluginId}.json`);
}

/** Exact-text CAS input; unlike readPluginConfig this never normalizes or suppresses malformed data. */
export function readPluginConfigText(projectRoot: string, pluginId: string): string | undefined {
  try {
    return readFileSync(resolvePluginConfigPath(projectRoot, pluginId), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Only consumed while the inventory writer queue is still held. Preserve all unknown file edits. */
export function restorePluginConfigText(
  projectRoot: string,
  pluginId: string,
  expected: string,
  previous: string | undefined,
): void {
  if (readPluginConfigText(projectRoot, pluginId) !== expected)
    throw new Error('Configuration changed before compensation; refresh before recovery');
  const path = resolvePluginConfigPath(projectRoot, pluginId);
  if (previous === undefined) renameSync(path, `${path}.retained-failed-${randomUUID()}`);
  else writeFileAtomic(path, previous, PLUGIN_CONFIG_MODE);
  configEventBus.emitChange({
    source: 'secrets',
    scope: 'file',
    changedKeys: [],
    changeSetId: createChangeSetId(),
    timestamp: Date.now(),
  });
}

type StoredDocument = Record<string, unknown>;

const OPERATIONS_KEY = '_operations';

function readRawConfig(projectRoot: string, pluginId: string): StoredDocument {
  const configPath = resolvePluginConfigPath(projectRoot, pluginId);
  if (!existsSync(configPath)) return {};
  try {
    const raw = readFileSync(configPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const result: StoredDocument = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') result[k] = v;
      else if (v === null) result[k] = null;
      else if (k === OPERATIONS_KEY && typeof v === 'object' && v !== null && !Array.isArray(v)) {
        result[k] = structuredClone(v);
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function readPluginConfig(projectRoot: string, pluginId: string): Record<string, string> {
  const raw = readRawConfig(projectRoot, pluginId);
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}

/** Preserves explicit clear tombstones for compatibility reads; operation metadata stays private. */
export function readPluginConfigEntries(projectRoot: string, pluginId: string): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(readRawConfig(projectRoot, pluginId))) {
    if (typeof value === 'string' || value === null) result[key] = value;
  }
  return result;
}

function operationState(value: unknown): OperationState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.currentAction !== 'string' || raw.currentAction.length === 0) return undefined;
  if (raw.updatedAt !== undefined && (!Number.isSafeInteger(raw.updatedAt) || (raw.updatedAt as number) < 0)) {
    return undefined;
  }
  return {
    currentAction: raw.currentAction,
    ...(raw.updatedAt === undefined ? {} : { updatedAt: raw.updatedAt as number }),
  };
}

export function readPluginOperationState(
  projectRoot: string,
  pluginId: string,
  operationKey: string,
): OperationState | undefined {
  const raw = readRawConfig(projectRoot, pluginId)[OPERATIONS_KEY];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return operationState((raw as Record<string, unknown>)[operationKey]);
}

export function writePluginOperationState(
  projectRoot: string,
  pluginId: string,
  operationKey: string,
  state: OperationState | undefined,
): void {
  const document = readRawConfig(projectRoot, pluginId);
  const previous = document[OPERATIONS_KEY];
  const operations =
    typeof previous === 'object' && previous !== null && !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {};
  if (state === undefined) delete operations[operationKey];
  else operations[operationKey] = operationState(state);
  if (Object.keys(operations).length === 0) delete document[OPERATIONS_KEY];
  else document[OPERATIONS_KEY] = operations;

  const dir = resolvePluginConfigDir(projectRoot);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(
    resolvePluginConfigPath(projectRoot, pluginId),
    `${JSON.stringify(document, null, 2)}\n`,
    PLUGIN_CONFIG_MODE,
  );
}

export function writePluginConfig(
  projectRoot: string,
  pluginId: string,
  updates: { name: string; value: string | null }[],
): { changedKeys: string[] } {
  const dir = resolvePluginConfigDir(projectRoot);
  mkdirSync(dir, { recursive: true });

  const existing = readRawConfig(projectRoot, pluginId);
  const changedKeys: string[] = [];

  for (const { name, value } of updates) {
    const oldVal = existing[name] ?? '';
    const newVal = value ?? '';
    if (oldVal !== newVal) changedKeys.push(name);

    if (value == null || value === '') {
      existing[name] = null;
    } else {
      existing[name] = value;
    }
  }

  const configPath = resolvePluginConfigPath(projectRoot, pluginId);
  writeFileAtomic(configPath, `${JSON.stringify(existing, null, 2)}\n`, PLUGIN_CONFIG_MODE);

  if (changedKeys.length > 0) {
    configEventBus.emitChange({
      source: 'secrets',
      scope: 'key',
      changedKeys,
      changeSetId: createChangeSetId(),
      timestamp: Date.now(),
    });
  }

  return { changedKeys };
}
