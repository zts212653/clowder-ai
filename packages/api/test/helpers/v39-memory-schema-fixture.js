/** V41/V43 snapshots already contain the V1-V24 document metadata and the V39
 * recall tables. Complete the older domain fixture before later migrations run. */
export function installV39MemorySchemaFixture(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(evidence_docs)')
      .all()
      .map(({ name }) => name),
  );
  for (const [name, definition] of Object.entries({
    superseded_by: 'TEXT',
    materialized_from: 'TEXT',
    pack_id: 'TEXT',
    provenance_tier: 'TEXT',
    provenance_source: 'TEXT',
    generalizable: 'INTEGER DEFAULT NULL',
    authority: "TEXT DEFAULT 'observed'",
    activation: "TEXT DEFAULT 'query'",
    verified_at: 'TEXT',
    source_ids: 'TEXT',
    summary_of_anchor: 'TEXT',
    compression_rationale: 'TEXT',
    contradicts: 'TEXT',
    invalid_at: 'TEXT',
    review_cycle_days: 'INTEGER',
    world_id: 'TEXT',
    scene_id: 'TEXT',
    collection_id: 'TEXT',
    review_status: 'TEXT',
    first_indexed_at: 'INTEGER NOT NULL DEFAULT 0',
  })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE evidence_docs ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_events (
      recall_id TEXT PRIMARY KEY,
      cat_id TEXT NOT NULL,
      invocation_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      query TEXT NOT NULL,
      mode TEXT,
      scope TEXT,
      candidates_json TEXT NOT NULL,
      result_count INTEGER,
      consumed_json TEXT NOT NULL,
      reformulated INTEGER NOT NULL DEFAULT 0,
      fell_back_to_grep INTEGER NOT NULL DEFAULT 0,
      abandoned INTEGER NOT NULL DEFAULT 0,
      next_graph_resolve_after_read INTEGER NOT NULL DEFAULT 0,
      token_cost INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      shadow_ranking_json TEXT,
      result_set_id TEXT,
      attribution_clarity TEXT,
      thread_id TEXT DEFAULT '',
      result_status TEXT,
      source TEXT NOT NULL DEFAULT 'pull',
      push_surface TEXT,
      presented INTEGER NOT NULL DEFAULT 1,
      inspected INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      source_event_id TEXT,
      expansion_funnel_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recall_events_cat ON recall_events(cat_id);
    CREATE INDEX IF NOT EXISTS idx_recall_events_ts ON recall_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_recall_events_inv ON recall_events(invocation_id);
    CREATE INDEX IF NOT EXISTS idx_recall_events_thread ON recall_events(thread_id);
    CREATE INDEX IF NOT EXISTS idx_recall_events_source ON recall_events(source, push_surface);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_recall_events_source_event_dedup
      ON recall_events(source_event_id) WHERE source_event_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS message_recall_index_suppressions (
      doc_anchor TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
      prepared_at TEXT NOT NULL,
      committed_at TEXT,
      PRIMARY KEY (doc_anchor, passage_id, lease_id)
    );
    CREATE INDEX IF NOT EXISTS idx_message_recall_suppressions_passage
      ON message_recall_index_suppressions(doc_anchor, passage_id, state);
    CREATE TABLE IF NOT EXISTS message_recall_index_snapshots (
      doc_anchor TEXT NOT NULL,
      passage_id TEXT NOT NULL,
      passage_content TEXT,
      passage_speaker TEXT,
      passage_position INTEGER,
      passage_created_at TEXT,
      doc_title TEXT,
      doc_summary TEXT,
      doc_source_hash TEXT,
      doc_updated_at TEXT,
      PRIMARY KEY (doc_anchor, passage_id)
    );
  `);
}
