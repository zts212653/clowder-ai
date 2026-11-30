import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readServiceConfigFile, resolveServiceConfigPath } from '../../../runtime/services/service-config-core.mjs';
import { type EmbeddingDeploymentFile, readEmbeddingDeploymentFile } from '../../config/embedding-deployment.js';
import type { ServiceConfig } from './service-manifest.js';

function resolveConfigPath(): string {
  return resolveServiceConfigPath(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..'));
}

type ServiceConfigMap = Record<string, ServiceConfig>;

/**
 * Legacy service IDs that were merged into a current service (#863).
 * On first load, any persisted config under the old key is migrated to the
 * new key so that existing users don't lose their enabled/model state.
 *
 * `defaultModel` is the old service's implicit default — when the persisted
 * config has no selectedModel, the migration fills it so the start script
 * (which has no fallback default) doesn't exit with "MODEL required".
 */
const LEGACY_SERVICE_ALIASES: Record<string, { newId: string; defaultModel: string }> = {
  'qwen3-asr': {
    newId: 'whisper-stt',
    defaultModel: 'mlx-community/Qwen3-ASR-1.7B-8bit',
  },
};

function migrateServiceConfig(data: ServiceConfigMap): boolean {
  let changed = false;
  for (const [oldId, { newId, defaultModel }] of Object.entries(LEGACY_SERVICE_ALIASES)) {
    if (data[oldId] != null) {
      if (data[newId] == null) {
        // Force reinstall — old venv path (asr-venv) doesn't match new
        // service (whisper-venv). Must set installed: false explicitly;
        // stripping the key makes the reconciler infer installed=true
        // from enabled=true, skipping the necessary venv rebuild (#863).
        const migrated: ServiceConfig = {
          ...data[oldId],
          installed: false,
        };

        // Backfill model default — old service allowed starting without
        // an explicit model selection; the new start script requires one.
        if (!migrated.selectedModel) {
          migrated.selectedModel = defaultModel;
        }
        data[newId] = migrated;
      }
      delete data[oldId];
      changed = true;
    }
  }
  return changed;
}

let cachePath: string | null = null;
let cache: ServiceConfigMap | null = null;

function load(): ServiceConfigMap {
  const configPath = resolveConfigPath();
  if (cachePath === configPath && cache) return cache;
  cachePath = configPath;
  if (!existsSync(configPath)) {
    cache = {};
    return cache;
  }
  try {
    const data = readServiceConfigFile(configPath) as ServiceConfigMap;
    if (migrateServiceConfig(data)) {
      save(data);
    }
    cache = data;
    return cache;
  } catch {
    cache = {};
    return cache;
  }
}

function save(data: ServiceConfigMap): void {
  const configPath = resolveConfigPath();
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`);
  cachePath = configPath;
  cache = data;
}

/**
 * F333 切片 T5-A: overlay the active generation recipe model onto the persisted
 * embedding config. Exported so the overlay can be exercised with deployment fixtures
 * (the shipped deployment has an active g0 with `recipe: null`).
 */
export function overlayEmbeddingGenerationModel(
  persisted: ServiceConfig | undefined,
  deployment: EmbeddingDeploymentFile,
): ServiceConfig | undefined {
  const entry = deployment.generations[deployment.activeId];
  if (!entry) throw new Error('Invalid embedding deployment');
  const recipe = entry.recipe;
  if (!recipe) return persisted;
  return { ...persisted, selectedModel: recipe.modelId } as ServiceConfig;
}

export function getServiceConfig(id: string): ServiceConfig | undefined {
  const all = load();
  if (id === 'embedding-model') return overlayEmbeddingGenerationModel(all[id], readEmbeddingDeploymentFile());
  return all[id];
}

export function setServiceConfig(id: string, patch: Partial<ServiceConfig>): ServiceConfig {
  const all = load();
  const current = all[id] ?? { enabled: false, installStatus: 'none' };
  const updated = { ...current, ...patch };
  all[id] = updated;
  save(all);
  return updated;
}
