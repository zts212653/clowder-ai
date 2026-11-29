import type Database from 'better-sqlite3';

const eligible = (row: string) => `${row}.doc_anchor GLOB 'thread-*' AND ${row}.passage_id LIKE 'msg-%'`;
const pending = (id: string) => `INSERT INTO message_han_pending(id) VALUES(${id}) ON CONFLICT(id) DO NOTHING;`;

// Source writes only enqueue identities. No tokenizer or connection-specific function runs in a trigger.
function install(db: Database.Database): void {
  // REPLACE may skip the implicit DELETE trigger. An ignored or unchanged UPSERT takes the same
  // BEFORE path. Remember the conflicting natural key's rowid; only an actual disappearance is dirty.
  const rememberConflict = `UPDATE message_han_progress SET conflicting_id=p.id FROM evidence_passages p
      WHERE singleton=1 AND p.doc_anchor=NEW.doc_anchor AND p.passage_id=NEW.passage_id
      AND conflicting_id IS NOT p.id AND ${eligible('p')};`;
  const collectDisplaced = `INSERT INTO message_han_pending(id) SELECT conflicting_id FROM message_han_progress
      WHERE conflicting_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM evidence_passages WHERE id=conflicting_id)
      ON CONFLICT(id) DO NOTHING;
      UPDATE message_han_progress SET conflicting_id=NULL WHERE conflicting_id IS NOT NULL;`;
  db.exec(`CREATE VIRTUAL TABLE message_han_postings USING fts5(tokens, content='', contentless_delete=1,
      columnsize=1, detail=none, tokenize='ascii');
    CREATE TABLE message_han_pending(id INTEGER PRIMARY KEY);
    CREATE TABLE message_han_progress(singleton INTEGER PRIMARY KEY, cursor INTEGER, through_id INTEGER,
      ready_at TEXT, segments_at_ready INTEGER, conflicting_id INTEGER);
    INSERT INTO message_han_progress(singleton,through_id) SELECT 1, MAX(id) FROM evidence_passages;
    CREATE TRIGGER message_han_bi BEFORE INSERT ON evidence_passages BEGIN ${rememberConflict} END;
    CREATE TRIGGER message_han_bu BEFORE UPDATE OF id,rowid,_rowid_,oid,doc_anchor,passage_id ON evidence_passages
      BEGIN ${rememberConflict} END;
    CREATE TRIGGER message_han_ai AFTER INSERT ON evidence_passages BEGIN
      ${collectDisplaced}
      INSERT INTO message_han_pending(id) SELECT NEW.id WHERE (${eligible('NEW')})
        OR EXISTS(SELECT 1 FROM message_han_postings_docsize WHERE id=NEW.id) ON CONFLICT(id) DO NOTHING;
    END;
    CREATE TRIGGER message_han_ad AFTER DELETE ON evidence_passages WHEN ${eligible('OLD')}
      BEGIN ${pending('OLD.id')} END;
    CREATE TRIGGER message_han_au AFTER UPDATE OF id,rowid,_rowid_,oid,passage_id,doc_anchor,content ON evidence_passages
      WHEN (OLD.id IS NOT NEW.id OR OLD.doc_anchor IS NOT NEW.doc_anchor OR OLD.passage_id IS NOT NEW.passage_id
            OR OLD.content IS NOT NEW.content) AND ((${eligible('OLD')}) OR (${eligible('NEW')}))
      BEGIN ${collectDisplaced} ${pending('OLD.id')} ${pending('NEW.id')} END;`);
}

interface Progress {
  cursor: bigint | null;
  through_id: bigint | null;
  ready_at: string | null;
  segments_at_ready: number | bigint | null;
}

export interface MessageHanBatch {
  /** UTC of the first observation after the build transaction committed. */
  readyAt: string | null;
  segments: number | null;
  newlyReady: boolean;
  more: boolean;
}

export function hasMessageHanIndex(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='message_han_progress'").get();
}

const gram = (c: string) => c.charCodeAt(0).toString(16);
const pair = (a: string, b: string) => `b${gram(a)}x${gram(b)}`;

function tokens(body: string): string {
  const grams = new Set<string>();
  for (const [word] of body.matchAll(/[一-鿿㐀-䶿]+/g)) {
    for (let i = 0; i < word.length; i++) {
      grams.add(`u${gram(word.charAt(i))}`);
      if (i) grams.add(pair(word.charAt(i - 1), word.charAt(i)));
    }
  }
  return [...grams].join(' ');
}

/** A literal hit contains every adjacent pair in at least one necessary Han run. */
export function messageHanMatch(needles: readonly string[]): string | undefined {
  if (!needles.length || needles.length > 64) return undefined;
  return needles
    .map((word) => {
      if (word.length === 1) return `u${gram(word)}`;
      const pairs = new Set<string>();
      for (let i = 1; i < word.length; i++) pairs.add(pair(word.charAt(i - 1), word.charAt(i)));
      return `(${[...pairs].join(' AND ')})`;
    })
    .join(' OR ');
}

/** One short transaction in the existing maintenance worker. Each row, cursor and dirty key commit together. */
export function maintainMessageHanBatch(db: Database.Database): MessageHanBatch {
  if (db.inTransaction) throw new Error('Han maintenance requires its own commit to observe readiness');
  const batch = db
    .transaction(() => {
      if (!hasMessageHanIndex(db)) install(db);
      const state = db.prepare('SELECT * FROM message_han_progress WHERE singleton=1').safeIntegers().get() as Progress;
      const scanning = state.through_id !== null && state.cursor !== state.through_id;
      const select = scanning
        ? `SELECT p.id FROM evidence_passages p WHERE p.id <= @through_id
          ${state.cursor === null ? '' : 'AND p.id > @cursor'} ORDER BY p.id LIMIT 64`
        : 'SELECT id FROM message_han_pending ORDER BY id LIMIT 64';
      const ids = db
        .prepare(select)
        .pluck()
        .safeIntegers()
        .all(...(scanning ? [state] : [])) as bigint[];
      const content = db
        .prepare(`SELECT CAST(p.content AS TEXT) FROM evidence_passages p WHERE p.id=? AND ${eligible('p')}`)
        .pluck();
      const put = db.prepare('INSERT OR REPLACE INTO message_han_postings(rowid,tokens) VALUES(?,?)');
      const remove = db.prepare('DELETE FROM message_han_postings WHERE rowid=?');
      const clean = db.prepare('DELETE FROM message_han_pending WHERE id=?');
      const started = performance.now();
      let last: bigint | undefined;
      for (const id of ids) {
        const body = content.get(id) as string | undefined;
        if (body !== undefined) put.run(id, tokens(body));
        else remove.run(id);
        clean.run(id);
        last = id;
        if (performance.now() - started >= 12) break;
      }
      if (scanning) {
        // The original high-water row may itself have been removed.
        state.cursor = last ?? state.through_id;
        db.prepare('UPDATE message_han_progress SET cursor=? WHERE singleton=1').run(state.cursor);
      }
      const more = state.cursor !== state.through_id || !!db.prepare('SELECT 1 FROM message_han_pending LIMIT 1').get();
      if (!more && state.segments_at_ready === null) {
        state.segments_at_ready = (
          db.prepare('SELECT COUNT(*) AS n FROM message_han_postings_docsize').get() as { n: number }
        ).n;
        db.prepare('UPDATE message_han_progress SET segments_at_ready=? WHERE singleton=1').run(
          state.segments_at_ready,
        );
      }
      return {
        readyAt: state.ready_at,
        segments: state.segments_at_ready === null ? null : Number(state.segments_at_ready),
        more,
      };
    })
    .immediate();

  if (batch.segments === null || batch.readyAt !== null) return { ...batch, newlyReady: false };
  // Readers can use the index as soon as segments_at_ready commits. A lost worker between that commit
  // and this observation leaves the timestamp empty; the successor records its own later observation.
  const observed = db
    .prepare(
      'UPDATE message_han_progress SET ready_at=? WHERE singleton=1 AND segments_at_ready IS NOT NULL AND ready_at IS NULL',
    )
    .run(new Date().toISOString());
  const readyAt = db.prepare('SELECT ready_at FROM message_han_progress WHERE singleton=1').pluck().get() as string;
  return { ...batch, readyAt, newlyReady: observed.changes === 1 };
}
