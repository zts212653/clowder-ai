import { normalizeJsonUnicode } from '../../../../utils/json-unicode.js';
import type { TextSourcePart } from '../text-provenance.js';
import { messageOutputSeparator } from './message-output-materializer.js';

/** Live completion and legacy draft recovery share one authored-only body. */
export function projectAuthoredTextParts(parts: readonly TextSourcePart[], transform: (content: string) => string) {
  const groups: TextSourcePart[] = [];
  for (const part of parts) {
    const last = groups.at(-1);
    if (last && last.textSource === part.textSource) last.content += part.content;
    else groups.push({ ...part });
  }
  let content = '';
  let summaryBoundary = false;
  for (const part of groups) {
    if (part.textSource === 'provider_summary') {
      summaryBoundary = true;
      continue;
    }
    // Transform each authored group independently: removing a summary must
    // never assemble fragments on its two sides into executable prose syntax.
    const cleaned = transform(normalizeJsonUnicode(part.content));
    if (summaryBoundary && cleaned) content += messageOutputSeparator(content, cleaned);
    content += cleaned;
    if (cleaned) summaryBoundary = false;
  }
  const authoredContent = content.trimEnd();
  return { content: authoredContent, authoredContent };
}
