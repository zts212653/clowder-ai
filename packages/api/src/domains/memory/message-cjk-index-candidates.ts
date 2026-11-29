import type Database from 'better-sqlite3';
import { hasMessageHanIndex, messageHanMatch } from './message-han-index.js';
import { PASSAGE_FTS_TRIGGER_STATEMENTS, SCHEMA_V3_FTS } from './schema.js';

// The shared FTS table also indexes non-message and unreadable passages. Bound
// the term-bearing leaf pages we are willing to visit before inspecting any
// vocabulary. The FTS5 segment index stores one small entry per such page.
const MAX_CJK_VOCABULARY_PAGES = 16_384;

const normalizeSql = (sql: string): string =>
  sql
    .replace(/\bIF NOT EXISTS\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
function canonicalTrigger(sql: string): [string, string] {
  const name = sql.match(/CREATE TRIGGER IF NOT EXISTS (\w+)/)?.[1];
  if (!name) throw new Error('Canonical passage trigger has no name');
  return [name, normalizeSql(sql)];
}
const expected = new Map<string, string>([
  ['passage_fts', normalizeSql(SCHEMA_V3_FTS)],
  ...PASSAGE_FTS_TRIGGER_STATEMENTS.map(canonicalTrigger),
]);

function hasLargeMessageScope(db: Database.Database, filter: { sql: string; params: readonly unknown[] }): boolean {
  // A bounded, body-free strategy probe. Small/date-filtered source ranges
  // already have an efficient native index path; do not scan global vocabulary
  // for them. This LIMIT never limits candidates or the final globally sorted read.
  return Boolean(
    db
      .prepare(`SELECT 1 FROM evidence_passages p JOIN evidence_docs d ON d.anchor=p.doc_anchor
        WHERE ${filter.sql} LIMIT 1 OFFSET 8192`)
      .get(...filter.params),
  );
}

/** Only compact, canonical indexes are a useful alternative to scanning the admitted range. */
function canUseVocabulary(db: Database.Database): boolean {
  const rows = db
    .prepare(`SELECT name,sql FROM main.sqlite_master
      WHERE name IN ('passage_fts','passage_fts_docsize','passage_fts_idx',
        'evidence_passages_ai','evidence_passages_ad','evidence_passages_au')`)
    .all() as Array<{ name: string; sql: string | null }>;
  const schema = new Map(rows.map((row) => [row.name, row.sql]));
  return (
    schema.has('passage_fts_docsize') &&
    schema.has('passage_fts_idx') &&
    [...expected].every(([name, sql]) => {
      const actual = schema.get(name);
      return typeof actual === 'string' && normalizeSql(actual) === sql;
    }) &&
    !db.prepare('SELECT 1 FROM main.passage_fts_idx LIMIT 1 OFFSET ?').get(MAX_CJK_VOCABULARY_PAGES)
  );
}

/** A necessary rowid set only. Full literal matching, admission and ordering stay with the caller. */
function vocabularySource(
  db: Database.Database,
  needleParameter: number,
  needleCount: number,
  largeScope: boolean,
): string {
  if (needleCount < 1 || needleCount > 4 || !largeScope || !canUseVocabulary(db))
    return 'evidence_passages p JOIN evidence_docs d ON d.anchor = p.doc_anchor';
  // TEMP virtual tables expose this connection's existing index, including
  // readonly workers. They neither copy bodies nor build an index in main.
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.message_cjk_terms USING fts5vocab(main,passage_fts,'row');
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.message_cjk_instances USING fts5vocab(main,passage_fts,'instance')`);
  const terms = Array.from(
    { length: needleCount },
    (_, index) => `instr(v.term,json_extract(?${needleParameter},'$[${index}]')) > 0`,
  ).join(' OR ');
  // SQLite truncates indexed tokens at FTS5_MAX_TOKEN_SIZE (32768 bytes).
  // A required substring may lie beyond that boundary: visit every document
  // carrying such a token, then let the original full-body matcher decide.
  // Missing docsize rows likewise retain the existing literal recovery path.
  // MATCH returns document membership instead of every repeated position.
  // A max-size token may end mid-UTF8 character; retokenizing it would lose its
  // postings. Preserve the byte-exact instance lookup only for those tokens.
  // Materialize just matching terms so the two paths do not scan vocabulary twice.
  return `(WITH matching_terms AS MATERIALIZED (
      SELECT v.term FROM temp.message_cjk_terms v
      WHERE (${terms}) OR length(CAST(v.term AS BLOB)) >= 32768
    ) SELECT f.rowid FROM matching_terms v CROSS JOIN passage_fts f
      WHERE length(CAST(v.term AS BLOB)) < 32768
        AND passage_fts MATCH ('"' || replace(v.term,'"','""') || '"')
    UNION
    SELECT i.doc AS rowid FROM matching_terms v CROSS JOIN temp.message_cjk_instances i ON i.term=v.term
      WHERE length(CAST(v.term AS BLOB)) >= 32768
    UNION
    SELECT missing.rowid FROM evidence_passages missing
      LEFT JOIN passage_fts_docsize size_row ON size_row.id=missing.rowid WHERE size_row.id IS NULL
  ) candidates CROSS JOIN evidence_passages p ON p.rowid=candidates.rowid
    CROSS JOIN evidence_docs d ON d.anchor=p.doc_anchor`;
}

export type MessageCjkCandidateSource = 'bigram' | 'not_ready' | 'legacy';

export function messageCjkPassageSource(
  db: Database.Database,
  needleParameter: number,
  literal: { chinesePrefilter: string[]; indexNeedles: string[] },
  filter: { sql: string; params: readonly unknown[] },
): { from: string; candidateSource: MessageCjkCandidateSource; binding?: string } {
  const ready =
    hasMessageHanIndex(db) &&
    !!db.prepare('SELECT 1 FROM message_han_progress WHERE singleton=1 AND segments_at_ready IS NOT NULL').get();
  const match = ready ? messageHanMatch(literal.indexNeedles) : undefined;
  const large = (Boolean(match) || literal.chinesePrefilter.length > 0) && hasLargeMessageScope(db, filter);
  if (match && large) {
    // Dirty keys cover every source write that the indexer has yet to consume.
    // Live joins and the existing matcher verify both streams within this statement's snapshot.
    return {
      candidateSource: 'bigram',
      binding: match,
      from: `(
      SELECT rowid AS id FROM message_han_postings WHERE message_han_postings MATCH ?${needleParameter}
      UNION SELECT id FROM message_han_pending
      ) candidates CROSS JOIN evidence_passages p ON p.rowid=candidates.id
        CROSS JOIN evidence_docs d ON d.anchor=p.doc_anchor`,
    };
  }
  return {
    candidateSource: ready ? 'legacy' : 'not_ready',
    from: vocabularySource(db, needleParameter, literal.chinesePrefilter.length, large),
    ...(literal.chinesePrefilter.length ? { binding: JSON.stringify(literal.chinesePrefilter) } : {}),
  };
}
