import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

interface MemoryPathConfig {
  sqlitePath?: string;
  globalDbPath?: string;
  dataDir?: string;
  skillsRoot?: string;
  memoryRoot?: string;
}

/** Store composition and named-Alpha admission must resolve the same paths. No files are opened here. */
export function resolveMemoryStoragePaths(
  config: MemoryPathConfig,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  const sqlitePath = config.sqlitePath ?? 'evidence.sqlite';
  const dataDir = config.dataDir ?? join(home, '.cat-cafe');
  const inputRoot = env.CAT_CAFE_ALPHA_COORDINATES ? join(dataDir, 'memory-inputs') : join(home, '.claude');
  return {
    sqlitePath,
    dataDir,
    globalPath: config.globalDbPath ?? env.GLOBAL_KNOWLEDGE_DB ?? join(dataDir, 'global_knowledge.sqlite'),
    eventPath:
      env.EVENT_MEMORY_DB ??
      (config.sqlitePath === ':memory:' ? ':memory:' : join(dirname(resolve(sqlitePath)), 'event-memory.sqlite')),
    skillsRoot: config.skillsRoot ?? join(inputRoot, 'skills'),
    memoryRoot: config.memoryRoot ?? join(inputRoot, 'projects'),
    distilledRoot: join(dataDir, 'distilled-truths'),
    materializationWriteRoots: env.CAT_CAFE_ALPHA_COORDINATES ? [dataDir] : undefined,
  };
}

export function resolveTranscriptDataDir(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.TRANSCRIPT_DATA_DIR ?? resolve(repoRoot, 'data/transcripts');
}

export function resolveApiDatabasePaths(repoRoot: string, env: NodeJS.ProcessEnv = process.env) {
  return {
    evidence: env.EVIDENCE_DB ?? resolve(repoRoot, 'evidence.sqlite'),
    world: env.WORLD_DB ?? resolve(repoRoot, 'world.sqlite'),
    taskOutcome: env.TASK_OUTCOME_DB ?? resolve(repoRoot, 'task-outcome-episodes.sqlite'),
  };
}
