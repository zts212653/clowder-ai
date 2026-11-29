import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { profileUserRelativePath } from '@cat-cafe/shared/profile-contract';
import { resolveServiceConfigPath } from '../../runtime/services/service-config-core.mjs';
import { resolveDocumentListenStatePath } from '../domains/cats/services/tts/document-listen-paths.js';
import { loadExternalCollections, resolveCollectionArchivePaths } from '../domains/memory/external-collections.js';
import { assertContainedDatabasePath, assertContainedInputTree, assertContainedPath } from '../utils/contained-path.js';
import { resolveApiDatabasePaths, resolveMemoryStoragePaths, resolveTranscriptDataDir } from '../utils/memory-paths.js';
import { resolveMemoryRepoPaths } from '../utils/memory-root.js';
import { namedAlphaPathRoots } from '../utils/named-alpha-path-policy.js';
import type { NamedAlphaCoordinates } from './alpha-coordinates.js';

/** F125: only named Alpha uses this admission. The ordinary runtime/store contracts stay with their owners. */
export function validateNamedAlphaStorage(coordinates: NamedAlphaCoordinates, env: NodeJS.ProcessEnv) {
  const { alphaRoot } = coordinates;
  const { dataDir, privateRoots, readRoots: documentRoots } = namedAlphaPathRoots(coordinates);
  assertContainedPath(dataDir, privateRoots);
  assertContainedPath(env.CAT_CAFE_HOME ?? '', privateRoots);
  const serviceConfig = assertContainedPath(resolveServiceConfigPath(alphaRoot, env), privateRoots);
  const api = resolveApiDatabasePaths(alphaRoot, env);
  const memory = resolveMemoryStoragePaths({ sqlitePath: api.evidence, dataDir }, env);
  const databases = {
    evidence: api.evidence,
    event: memory.eventPath,
    global: memory.globalPath,
    world: api.world,
    taskOutcome: api.taskOutcome,
    listen: resolveDocumentListenStatePath(env),
  };
  const checkDatabase = (path: string): string => {
    return assertContainedDatabasePath(path, privateRoots);
  };
  for (const path of Object.values(databases)) checkDatabase(path);

  const { docsRoot, markersDir } = resolveMemoryRepoPaths(alphaRoot, env);
  assertContainedInputTree(docsRoot, documentRoots);
  assertContainedPath(markersDir, privateRoots);
  assertContainedInputTree(markersDir, privateRoots);
  const inputs = {
    docs: docsRoot,
    skills: memory.skillsRoot,
    memory: memory.memoryRoot,
    distilled: memory.distilledRoot,
    transcripts: resolveTranscriptDataDir(alphaRoot, env),
    profile: join(dataDir, ...profileUserRelativePath((env.CAT_CAFE_USER_ID ?? 'default-user').trim()).split('/')),
  };
  for (const path of [inputs.skills, inputs.memory, inputs.distilled, inputs.profile, inputs.transcripts]) {
    assertContainedInputTree(path, privateRoots);
  }
  const manifestPath = assertContainedPath(join(dataDir, 'library/collections.json'), privateRoots);
  if (existsSync(manifestPath)) {
    const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('Named Alpha collection manifest must be an array');
    const entries: unknown[] = raw;
    // Check declared sources before the existing manifest validator performs stat.
    for (const entry of entries) {
      if (
        entry &&
        typeof entry === 'object' &&
        (!('status' in entry) || entry.status !== 'archived') &&
        'root' in entry &&
        typeof entry.root === 'string'
      ) {
        assertContainedInputTree(entry.root, documentRoots);
      }
    }
  }
  const collections = loadExternalCollections(dataDir).filter((entry) => entry.status !== 'archived');
  const derivedLibraries = [
    { id: 'domain:personal-memory', root: inputs.memory },
    // The profile can be registered by its first approval after startup.
    { id: 'domain:user-profile', root: inputs.profile },
    { id: 'world:diary', root: join(dataDir, 'auto-dream') },
    ...collections.map(({ id, root }) => ({ id, root })),
  ].map(({ id, root }) => {
    const paths = resolveCollectionArchivePaths(dataDir, id);
    return {
      id,
      source: root,
      database: checkDatabase(paths.storePath),
      archiveDatabase: checkDatabase(paths.archiveStorePath),
    };
  });
  return {
    dataDir,
    serviceConfig,
    databases,
    inputs,
    derivedLibraries,
    auxiliaryDatabases: { diaryProduct: checkDatabase(join(dataDir, 'auto-dream/auto-dream.sqlite')) },
    materializationWriteRoots: memory.materializationWriteRoots,
  };
}
