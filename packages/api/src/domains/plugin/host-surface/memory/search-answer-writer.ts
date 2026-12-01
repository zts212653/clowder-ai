import {
  SEARCH_ANSWER_WRITE,
  type SearchAnswerWriter,
  searchAnswerWriteResult,
} from '@clowder-ai/plugin-memory-contract/search-answer';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createSearchAnswerWriter(provider: MemoryPluginHost): SearchAnswerWriter {
  return {
    available: () => provider.canWriteSearchAnswers(),
    write: (owner, input) =>
      callMemoryOwner(provider, { operation: SEARCH_ANSWER_WRITE, input }, searchAnswerWriteResult, owner),
  };
}
