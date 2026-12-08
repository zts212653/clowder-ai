import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizeModelSlug } from '@cat-cafe/shared';
import { z } from 'zod';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { readAgentAssetPaths } from '../../../../plugin/declared/agent-adapter/agent-launch-gatekeeper.js';

const log = createModuleLogger('codex-model-catalog');
const catalogAsset = [{ id: 'catalog', path: 'assets/exec-model-catalog.json' }] as const;
const catalogSchema = z.object({ models: z.array(z.object({ slug: z.string() }).passthrough()) });

/** The signed adapter owns the catalog contents. Bind an explicit invocation window when needed. */
export async function buildCodexModelCatalogArgs(
  model: string | null | undefined,
  options: {
    packageRoot?: string;
    nativeContextWindowTokens?: number | null;
  },
): Promise<string[]> {
  const slug = normalizeModelSlug(model);
  if (!slug || !options.packageRoot) return [];
  try {
    const { catalog } = await readAgentAssetPaths(catalogAsset, options.packageRoot);
    const catalogText = await readFile(catalog, 'utf8');
    const { models } = catalogSchema.parse(JSON.parse(catalogText));
    if (!models.some((entry) => entry.slug === slug)) return [];
    const window = options.nativeContextWindowTokens;
    const catalogWithWindow =
      typeof window === 'number' && Number.isFinite(window) && window > 0
        ? { models: models.map((entry) => ({ ...entry, context_window: window, max_context_window: window })) }
        : undefined;
    const content = catalogWithWindow ? `${JSON.stringify(catalogWithWindow, null, 2)}\n` : catalogText;
    const path = resolveCodexModelCatalogPath(content);
    materializeCodexModelCatalog(content, path);
    return ['--config', `model_catalog_json=${path}`];
  } catch (err) {
    log.warn({ model: slug, err }, 'Codex model catalog unavailable; CLI uses its own metadata');
    return [];
  }
}

/** Content-addressed path: identical content reuses one file; new content never mutates it. */
export function resolveCodexModelCatalogPath(content: string): string {
  const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
  return join(tmpdir(), 'cat-cafe-codex-model-catalog', `${digest}.json`);
}

/**
 * Reuse the content-addressed file only after proving it is exactly the bytes
 * this invocation requested. A matching filename alone proves nothing: a
 * truncated or hand-edited file made the CLI exit with a JSON parse error and
 * never fall back. `O_NOFOLLOW` keeps the read from following a planted link;
 * a mismatch is rebuilt atomically over the path.
 */
function isIntactCatalogFile(path: string, expectedContent: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') return false;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return false;
    return readFileSync(fd, 'utf8') === expectedContent;
  } finally {
    closeSync(fd);
  }
}

function materializeCodexModelCatalog(content: string, path: string): void {
  if (isIntactCatalogFile(path, content)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup; the original failure is what matters.
    }
    throw err;
  }
}
