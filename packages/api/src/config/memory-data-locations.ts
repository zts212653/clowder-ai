import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface MemoryDataLocations {
  readonly dataDir: string;
  readonly eventDbPath: string;
  readonly globalDbPath: string;
  readonly globalKnowledge?: {
    readonly ownerUserId: string;
    readonly skillsRoot: string;
    readonly memoryRoot: string;
  };
  readonly tasteProjectRoot?: string;
  readonly tasteOwnerUserId?: string;
  readonly diaryOwnerUserId?: string;
  readonly tastePublisherName?: string;
  readonly projectIndex?: {
    readonly homeProjectPath?: string;
    readonly docsRoot: string;
    readonly displayName?: string;
    readonly ownerUserId: string;
    readonly publishedRoot?: string;
    readonly transcriptDataDir?: string;
    readonly excludes?: string[];
  };
}

export function resolveMemoryDataLocations(config: {
  sqlitePath?: string;
  dataDir?: string;
  globalDbPath?: string;
}): MemoryDataLocations {
  const dataDir = resolve(config.dataDir ?? join(homedir(), '.cat-cafe'));
  const sqlitePath = config.sqlitePath ?? 'evidence.sqlite';
  const eventPath =
    process.env.EVENT_MEMORY_DB ??
    (sqlitePath === ':memory:' ? ':memory:' : join(dirname(resolve(sqlitePath)), 'event-memory.sqlite'));
  const globalPath = config.globalDbPath ?? process.env.GLOBAL_KNOWLEDGE_DB ?? join(dataDir, 'global_knowledge.sqlite');
  return {
    dataDir,
    eventDbPath: eventPath === ':memory:' ? eventPath : resolve(eventPath),
    globalDbPath: globalPath === ':memory:' ? globalPath : resolve(globalPath),
  };
}
