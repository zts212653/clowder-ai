import type { MessageSearchResponse } from './message-search.js';
import { messageSearchNotice } from './message-search-notice.js';

export const MESSAGE_SEARCH_RESPONSE_BUDGET = 24_000;

/** Bound whole canonical rows so neither consumer silently invents a shorter source title/body. */
export function boundMessageSearchResponse(
  response: MessageSearchResponse,
  budgetChars = MESSAGE_SEARCH_RESPONSE_BUDGET,
): MessageSearchResponse {
  if (!Number.isInteger(budgetChars) || budgetChars < 2000 || budgetChars > MESSAGE_SEARCH_RESPONSE_BUDGET)
    throw new Error('Invalid message response budget');
  const out = {
    notice: messageSearchNotice(response),
    ...response,
    results: [...response.results],
    meta: {
      ...response.meta,
      response: {
        budgetChars,
        serializedChars: 0,
        truncated: response.meta.response.truncated,
        continuation: 'unavailable' as const,
      },
    },
  };
  for (;;) {
    // Recompute after whole-row truncation: omitted rows are not readable next steps.
    out.notice = messageSearchNotice(out);
    let length = JSON.stringify(out).length;
    while (out.meta.response.serializedChars !== length) {
      out.meta.response.serializedChars = length;
      length = JSON.stringify(out).length;
    }
    if (length <= budgetChars) return out;
    if (out.results.length === 0) throw new Error('Message search response metadata exceeds its budget');
    out.results.pop();
    out.meta.hasMore = true;
    out.meta.response.truncated = true;
  }
}
