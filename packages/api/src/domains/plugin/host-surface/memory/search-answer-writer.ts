import {
  SEARCH_ANSWER_WRITE,
  type SearchAnswerWriter,
  searchAnswerWriteResult,
  writeSearchAnswer,
} from '@clowder-ai/plugin-memory-contract/search-answer';
import type { SqliteEvidenceStore } from '../../../memory/SqliteEvidenceStore.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createSearchAnswerWriter(provider: MemoryPluginHost, legacy?: SqliteEvidenceStore): SearchAnswerWriter {
  return {
    available: () => Boolean(legacy && provider.canUseHostMemory()) || provider.canWriteSearchAnswers(),
    write: (owner, input) =>
      legacy && provider.canUseHostMemory()
        ? provider.runHostMemory(() =>
            legacy.runExclusive(() => {
              const db = legacy.getDb();
              return db.transaction(() => writeSearchAnswer(db, owner, input)).immediate();
            }),
          )
        : callMemoryOwner(provider, { operation: SEARCH_ANSWER_WRITE, input }, searchAnswerWriteResult, owner),
  };
}
