/**
 * Read-only preflight and zero-plugin fallback for the optional plugin host.
 *
 * A damaged inventory snapshot (legacy JSON or its SQLite state database) used
 * to abort the whole API during startup. The plugin host is Tier 2: when its
 * persistence cannot be read, we never rewrite or delete the original files,
 * point the runtime at a fresh empty per-launch directory, and let the kernel
 * and every non-plugin route keep serving. No unverified plugin is executed.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { emptyHostBrokerSnapshot, parseHostBrokerSnapshot } from '../../domains/plugin/host-broker/snapshot.js';
import { migrateLegacyPluginInventorySnapshot } from '../../domains/plugin/host-inventory/legacy-agent-client-metadata.js';
import { PLUGIN_HOST_ENTRIES, pluginHostRoot } from '../../domains/plugin/host-inventory/plugin-host-layout.js';
import {
  emptyPluginInventorySnapshot,
  parsePluginInventorySnapshot,
} from '../../domains/plugin/host-inventory/snapshot.js';
import { cachedContract } from '../../domains/plugin/state-worker/records.js';
import type { SubsystemDescriptor, SubsystemSupervisor } from './subsystem-supervisor.js';

export interface PluginHostPersistencePaths {
  inventorySnapshotPath: string;
  brokerSnapshotPath: string;
  packagesRoot: string;
}

export interface PluginHostPreflightFailure {
  errorCode: string;
  message: string;
  recoveryHint: string;
  affectedPath: string;
}

export type PluginHostPreflightResult = { ok: true } | { ok: false; failure: PluginHostPreflightFailure };

export interface PluginHostBootPlan {
  mode: 'normal' | 'safe' | 'degraded';
  skipHostStartup: boolean;
  /** Set when the runtime must use the empty per-launch directory. */
  fallbackPaths?: PluginHostPersistencePaths;
  cleanup: () => void;
}

const INVENTORY_RECOVERY_HINT =
  '请先备份原库存文件，再修复或移走损坏的文件后重启桌面版；也可在上次启动失败弹窗选择“以安全模式启动（仅本次，保留数据）”。原始文件保持原样，未被删除或覆写。';
const BROKER_RECOVERY_HINT =
  '请先备份原插件运行状态文件，再修复或移走损坏的文件后重启桌面版；原始文件保持原样，未被删除或覆写。';

function failure(
  errorCode: string,
  message: string,
  recoveryHint: string,
  affectedPath: string,
): PluginHostPreflightFailure {
  return { errorCode, message, recoveryHint, affectedPath };
}

function errorCodeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return undefined;
}

function inspectInventoryJson(path: string): PluginHostPreflightFailure | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT') return undefined;
    return failure(
      'PLUGIN_INVENTORY_JSON_UNREADABLE',
      '插件库存文件不是有效的 JSON，已切换到零插件降级模式；原始数据未修改。',
      INVENTORY_RECOVERY_HINT,
      path,
    );
  }
  try {
    const migrated = migrateLegacyPluginInventorySnapshot(value ?? emptyPluginInventorySnapshot());
    parsePluginInventorySnapshot(migrated.value, cachedContract);
    return undefined;
  } catch (error) {
    const code = errorCodeOf(error) === 'CORRUPT_SNAPSHOT' ? 'CORRUPT_SNAPSHOT' : 'PLUGIN_INVENTORY_INVALID';
    return failure(
      code,
      `插件库存快照校验失败（${code}），已切换到零插件降级模式；原始数据未修改。`,
      INVENTORY_RECOVERY_HINT,
      path,
    );
  }
}

function inspectInventorySqlite(sqlitePath: string, jsonPath: string): PluginHostPreflightFailure | undefined {
  let database: Database.Database | undefined;
  try {
    database = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    const check = database.pragma('quick_check', { simple: true });
    if (check !== 'ok') {
      return failure(
        'PLUGIN_INVENTORY_SQLITE_CORRUPT',
        '插件库存数据库文件损坏或未通过完整性校验，已切换到零插件降级模式；原始数据未修改。',
        INVENTORY_RECOVERY_HINT,
        sqlitePath,
      );
    }
    const version = database.pragma('user_version', { simple: true });
    if (version !== 1) {
      return failure(
        'PLUGIN_INVENTORY_UNSUPPORTED_FORMAT',
        '插件库存数据库格式不受支持（无法自动迁移），已切换到零插件降级模式；原始数据未修改。',
        INVENTORY_RECOVERY_HINT,
        sqlitePath,
      );
    }
    const imported = database.prepare("SELECT value FROM meta WHERE key='imported'").get() as
      | { value?: unknown }
      | undefined;
    // The worker still imports legacy JSON when this database has not recorded the import.
    if (imported?.value !== '1') return inspectInventoryJson(jsonPath);
    database.prepare('SELECT count(*) AS count FROM records').get();
    return undefined;
  } catch {
    return failure(
      'PLUGIN_INVENTORY_SQLITE_CORRUPT',
      '插件库存数据库文件损坏或无法读取，已切换到零插件降级模式；原始数据未修改。',
      INVENTORY_RECOVERY_HINT,
      sqlitePath,
    );
  } finally {
    try {
      database?.close();
    } catch {
      // A corrupt database may fail to close; the preflight still returns its verdict.
    }
  }
}

function inspectInventory(hostRoot: string): PluginHostPreflightFailure | undefined {
  const jsonPath = resolve(hostRoot, PLUGIN_HOST_ENTRIES.inventory);
  const sqlitePath = `${jsonPath}.state.sqlite`;
  try {
    if (existsSync(sqlitePath)) return inspectInventorySqlite(sqlitePath, jsonPath);
    if (existsSync(jsonPath)) return inspectInventoryJson(jsonPath);
    return undefined;
  } catch (error) {
    // Permission or filesystem errors on the inventory are not recoverable by parsing.
    return failure(
      'PLUGIN_INVENTORY_UNREADABLE',
      '插件库存文件无法读取（权限或文件系统异常），已切换到零插件降级模式；原始数据未修改。',
      INVENTORY_RECOVERY_HINT,
      jsonPath,
    );
  }
}

function inspectBrokerJson(path: string): PluginHostPreflightFailure | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return undefined;
    return failure(
      'PLUGIN_BROKER_JSON_UNREADABLE',
      '插件宿主运行状态文件不是有效的 JSON，已切换到零插件降级模式；原始数据未修改。',
      BROKER_RECOVERY_HINT,
      path,
    );
  }
  try {
    parseHostBrokerSnapshot(value ?? emptyHostBrokerSnapshot());
    return undefined;
  } catch (error) {
    const code = errorCodeOf(error) === 'CORRUPT_SNAPSHOT' ? 'CORRUPT_SNAPSHOT' : 'PLUGIN_BROKER_INVALID';
    return failure(
      code,
      `插件宿主运行状态校验失败（${code}），已切换到零插件降级模式；原始数据未修改。`,
      BROKER_RECOVERY_HINT,
      path,
    );
  }
}

function inspectBroker(hostRoot: string): PluginHostPreflightFailure | undefined {
  const jsonPath = resolve(hostRoot, PLUGIN_HOST_ENTRIES.broker);
  const sqlitePath = `${jsonPath}.state.sqlite`;
  try {
    if (existsSync(sqlitePath)) {
      let database: Database.Database | undefined;
      try {
        database = new Database(sqlitePath, { readonly: true, fileMustExist: true });
        const check = database.pragma('quick_check', { simple: true });
        if (check !== 'ok' || database.pragma('user_version', { simple: true }) !== 1) {
          return failure(
            'PLUGIN_BROKER_SQLITE_CORRUPT',
            '插件宿主运行状态数据库损坏或无法读取，已切换到零插件降级模式；原始数据未修改。',
            BROKER_RECOVERY_HINT,
            sqlitePath,
          );
        }
        return undefined;
      } finally {
        try {
          database?.close();
        } catch {
          // Closing is best effort; the verdict above is authoritative.
        }
      }
    }
    if (existsSync(jsonPath)) return inspectBrokerJson(jsonPath);
    return undefined;
  } catch {
    return failure(
      'PLUGIN_BROKER_UNREADABLE',
      '插件宿主运行状态文件无法读取（权限或文件系统异常），已切换到零插件降级模式；原始数据未修改。',
      BROKER_RECOVERY_HINT,
      jsonPath,
    );
  }
}

/** Pure read-only inspection of plugin-host persistence. Never creates or rewrites files. */
export function inspectPluginHostPersistence(projectRoot: string): PluginHostPreflightResult {
  const hostRoot = pluginHostRoot(projectRoot);
  const inventory = inspectInventory(hostRoot);
  if (inventory) return { ok: false, failure: inventory };
  const broker = inspectBroker(hostRoot);
  if (broker) return { ok: false, failure: broker };
  return { ok: true };
}

function createFallbackPaths(): { root: string; paths: PluginHostPersistencePaths } {
  const root = mkdtempSync(join(tmpdir(), 'clowder-plugin-safe-'));
  mkdirSync(root, { recursive: true });
  return {
    root,
    paths: {
      inventorySnapshotPath: join(root, 'inventory.json'),
      brokerSnapshotPath: join(root, 'broker.json'),
      packagesRoot: join(root, 'packages'),
    },
  };
}

/**
 * Decide the plugin-host boot mode before the runtime composition is built.
 * Safe mode and detected corruption both bind the runtime to an empty
 * per-launch directory, so the original files are never opened for writing.
 */
export function preparePluginHostBoot(options: {
  projectRoot: string;
  supervisor: SubsystemSupervisor;
}): PluginHostBootPlan {
  const { projectRoot, supervisor } = options;
  const inventoryPath = resolve(pluginHostRoot(projectRoot), PLUGIN_HOST_ENTRIES.inventory);
  if (supervisor.isSafeMode) {
    const fallback = createFallbackPaths();
    supervisor.markSkipped('plugin-host', 2, {
      errorCode: 'SAFE_MODE_PLUGIN_HOST_SKIPPED',
      message: '安全模式：已跳过插件宿主启动，当前为零插件安全态。',
      recoveryHint: '退出安全模式并重启桌面版后恢复插件；原始插件数据未改动。',
      affectedPath: inventoryPath,
    });
    return {
      mode: 'safe',
      skipHostStartup: true,
      fallbackPaths: fallback.paths,
      cleanup: () => removeFallback(fallback.root),
    };
  }

  const preflight = inspectPluginHostPersistence(projectRoot);
  if (!preflight.ok) {
    const fallback = createFallbackPaths();
    const { failure: reason } = preflight;
    supervisor.markDegraded('plugin-host', 2, {
      errorCode: reason.errorCode,
      message: reason.message,
      recoveryHint: reason.recoveryHint,
      affectedPath: reason.affectedPath,
    });
    return {
      mode: 'degraded',
      skipHostStartup: true,
      fallbackPaths: fallback.paths,
      cleanup: () => removeFallback(fallback.root),
    };
  }

  supervisor.register({ id: 'plugin-host', tier: 2 });
  return { mode: 'normal', skipHostStartup: false, cleanup: () => {} };
}

function removeFallback(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // OS temp cleanup is best effort; the fallback never contains user data.
  }
}

/** Descriptor reused by the entrypoint when the plugin-host recovery step is isolated. */
export const PLUGIN_HOST_DESCRIPTOR: SubsystemDescriptor = {
  id: 'plugin-host',
  tier: 2,
  recoveryHint: '请检查插件库存文件的完整性并重启桌面版；如问题持续，可使用安全模式进入界面。',
};

/** Convenience for the entrypoint: the original inventory path for diagnostics. */
export function pluginInventoryPath(projectRoot: string): string {
  return join(pluginHostRoot(projectRoot), PLUGIN_HOST_ENTRIES.inventory);
}
