import { type LexicalBackfillRow, rankLexicalBackfillRows } from './lexical-backfill.js';

const han = /\p{Script=Han}/u;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const TITLE_WEIGHT = 1.5;
// Reserve discovery for short conclusions without letting later authority weighting turn
// their extra lane into the whole default five-result page. Keep this independent of limit
// so a larger discovery window preserves the same prefix; all lessons remain in broad.
const MAX_LESSON_PROMOTIONS = 2;

/** Document metadata only. Shared FTS/message literal tokenizers keep their original semantics. */
export function chineseDocumentWords(query: string): string[] | undefined {
  if (!han.test(query)) return;
  const words = [
    ...new Set(
      [...segmenter.segment(query.toLowerCase())]
        .filter((part) => part.isWordLike && [...part.segment].length >= 2)
        .map((part) => part.segment),
    ),
  ];
  // ICU can split a colloquial/unknown short word (e.g. 翻车) into single characters.
  // Keep short original Han runs as well, so dictionary coverage cannot erase a user's clue.
  for (const [run] of query.matchAll(/\p{Script=Han}+/gu)) {
    const length = [...run].length;
    if (length >= 2 && length <= 4 && !words.includes(run)) words.push(run);
  }
  // Candidate expansion is bounded; the original complete query still runs through FTS and exact matching.
  return words.length > 1 ? words.slice(0, 64) : undefined;
}

interface RecallRow extends LexicalBackfillRow {
  kind: string;
  authority?: string | null;
}

interface MatchedRow<T> {
  row: T;
  hits: number[];
  fields: number[][];
}

function rank<T extends RecallRow>(rows: MatchedRow<T>[], words: string[], fielded = false): MatchedRow<T>[] {
  const frequencies = Array.from({ length: fielded ? 3 : 1 }, () => Array<number>(words.length).fill(0));
  for (const row of rows) {
    const fields = fielded ? row.fields : [row.hits];
    for (const [field, hits] of fields.entries()) for (const word of hits) frequencies[field][word]++;
  }
  const weights = frequencies.map((field) => field.map((n) => Math.log1p((rows.length - n + 0.5) / (n + 0.5))));
  const scored = rows.map((matched) => ({
    ...matched.row,
    matched,
    // Title, summary and keywords have different vocabularies. A word common in summaries should
    // not erase a precise title clue. Count its strongest field once, with a modest title boost.
    score: matched.hits.reduce(
      (sum, word) =>
        sum +
        (fielded
          ? Math.max(
              ...matched.fields.map((hits, field) =>
                hits.includes(word) ? weights[field][word] * (field === 0 ? TITLE_WEIGHT : 1) : 0,
              ),
            )
          : weights[0][word]),
      0,
    ),
  }));
  // Stable sorting preserves the existing field/quality order whenever the new relevance scores tie.
  return rankLexicalBackfillRows(scored, words)
    .rows.sort((a, b) => b.score - a.score)
    .map(({ matched }) => matched);
}

/**
 * Rare matching words count once: repeated headings cannot buy extra votes. Give relevant lessons a
 * separate candidate lane so an English-heavy document corpus cannot drown out a short conclusion.
 * Only curated authority qualifies: an observed evaluation receipt can also have kind=lesson.
 * Single-clue admission requires a whole non-Han title word containing a letter. Han substrings,
 * bare numbers and keyword-only clues need corroboration before authority weighting. Both languages
 * share field scoring; English word counts have no priority.
 */
export function rankChineseDocumentRows<T extends RecallRow>(rows: T[], words: string[]): T[] {
  const patterns = words.map((word) => {
    if (han.test(word)) return (text: string) => text.includes(word);
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u');
    return (text: string) => pattern.test(text);
  });
  const matched: MatchedRow<T>[] = [];
  for (const row of rows) {
    const fields = [row.title, row.summary ?? '', row.keywords ?? ''].map((text) => {
      const lower = text.toLowerCase();
      return patterns.flatMap((test, i) => (test(lower) ? [i] : []));
    });
    const hits = words.flatMap((_, i) => (fields.some((field) => field.includes(i)) ? [i] : []));
    if (hits.length) matched.push({ row, hits, fields });
  }
  const broad = rank(matched, words);
  // Keep the frequency population independent of final admission. Dropping weak singleton rows
  // must not change the relevance of corroborated matches that still qualify for the lesson lane.
  const lessons = rank(
    matched.filter(
      ({ row, hits, fields }) =>
        row.kind === 'lesson' &&
        (row.authority === 'constitutional' || row.authority === 'validated') &&
        (hits.length >= 2 || fields[0].length > 0 || fields[2].length > 0),
    ),
    words,
    true,
  )
    .filter(
      ({ hits, fields }) => hits.length >= 2 || fields[0].some((i) => !han.test(words[i]) && /\p{L}/u.test(words[i])),
    )
    .slice(0, MAX_LESSON_PROMOTIONS);
  const result: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.max(broad.length, lessons.length); i++) {
    for (const candidate of [broad[i], lessons[i]]) {
      if (candidate && !seen.has(candidate.row.anchor)) {
        result.push(candidate.row);
        seen.add(candidate.row.anchor);
      }
    }
  }
  return result;
}

/** Add the document lane without dropping legacy candidates or imposing a kind-first order. */
export function rankChineseDocumentBackfillRows<T extends RecallRow>(
  rows: T[],
  literalWords: string[],
  documentWords: string[],
  literalAnchors: ReadonlySet<string>,
): T[] {
  const literal = rankLexicalBackfillRows(
    rows.filter((row) => literalAnchors.has(row.anchor)),
    literalWords,
  );
  const isConversation = (row: T) => row.kind === 'thread' || row.kind === 'session';
  const rankedDocuments = rankChineseDocumentRows(
    rows.filter((row) => !isConversation(row)),
    documentWords,
  );
  const rankedAnchors = new Set(rankedDocuments.map((row) => row.anchor));
  // Whole-word relevance is preferred, while old substring candidates remain eligible.
  const documents = [
    ...rankedDocuments,
    ...literal.rows.filter((row) => !isConversation(row) && !rankedAnchors.has(row.anchor)),
  ];
  const conversations = literal.rows.filter(isConversation);
  const documentSignals = rankLexicalBackfillRows(documents, documentWords).signals;
  const literalOrder = new Map(literal.rows.map((row, index) => [row.anchor, index]));
  const strength = (row: T) =>
    Math.max(literal.signals.get(row.anchor)?.textHits ?? 0, documentSignals.get(row.anchor)?.textHits ?? 0);
  const originalPosition = (row: T) => literalOrder.get(row.anchor) ?? Number.POSITIVE_INFINITY;
  // The merge key is primary in both lanes. Stable sorting keeps their existing
  // word-boundary/lesson and literal ranking whenever clue coverage ties.
  documents.sort((a, b) => strength(b) - strength(a));
  conversations.sort((a, b) => strength(b) - strength(a));
  // Within one coverage group, a document prerequisite inherits the earliest
  // remaining literal position. Thus both merge keys are monotone, even when
  // document relevance reverses legacy order. In a cycle, lane order wins.
  const documentPriority = documents.map(originalPosition);
  for (let i = documents.length - 2; i >= 0; i--) {
    if (strength(documents[i]) === strength(documents[i + 1])) {
      documentPriority[i] = Math.min(documentPriority[i], documentPriority[i + 1]);
    }
  }
  const result: T[] = [];
  let docIndex = 0;
  let conversationIndex = 0;
  // Merge two internally ranked lanes by independent clue coverage. This is a total output
  // order, unlike a comparator that changes its scoring rule depending on the pair's kinds.
  while (docIndex < documents.length || conversationIndex < conversations.length) {
    const document = documents[docIndex];
    const conversation = conversations[conversationIndex];
    const documentFirst =
      !conversation ||
      (document &&
        (strength(document) > strength(conversation) ||
          (strength(document) === strength(conversation) &&
            documentPriority[docIndex] < originalPosition(conversation))));
    if (documentFirst) {
      if (document) result.push(document);
      docIndex++;
    } else {
      result.push(conversation);
      conversationIndex++;
    }
  }
  return result;
}
