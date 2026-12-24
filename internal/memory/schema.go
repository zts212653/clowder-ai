package memory

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
)

const schemaVersion = 4
const schemaSQL = `
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','agent')), owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL, archived TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope,owner,archived,updated DESC);
CREATE INDEX IF NOT EXISTS memories_fp ON memories(scope,owner,archived,fingerprint);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tokens, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories WHEN new.archived='' BEGIN INSERT INTO memories_fts(rowid,text,tokens) VALUES(new.rowid,new.text,char(8203)); END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; INSERT INTO memories_fts(rowid,text,tokens) SELECT new.rowid,new.text,char(8203) WHERE new.archived=''; END;
CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', changes TEXT NOT NULL, rolled_back INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS dream_runs_at ON dream_runs(at DESC);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`

// ftsPlaceholderTokens marks an active row that was inserted or updated by an
// older writer before its index tokens were filled in. Search treats it as
// "not yet tokenized" and the next migration/put backfills the real tokens.
const ftsPlaceholderTokens = "\u200b"

// ftsIndexVersionKey is stored in settings (not user_version) so the on-disk
// schema stays v4; a missing version triggers a one-time active-row FTS rebuild.
const ftsIndexVersionKey = "fts_index_version"
const ftsIndexVersion = "2"
const dropOldSQL = `DROP TABLE IF EXISTS memory_embeddings; DROP TABLE IF EXISTS memory_entities; DROP TABLE IF EXISTS memory_edges; DROP TABLE IF EXISTS revoked; DROP TABLE IF EXISTS actors; DROP TABLE IF EXISTS jobs; DROP TABLE IF EXISTS budget; DROP TABLE IF EXISTS memories_fts; DROP TRIGGER IF EXISTS memories_ai; DROP TRIGGER IF EXISTS memories_ad; DROP TRIGGER IF EXISTS memories_au; DROP INDEX IF EXISTS timeline; DROP INDEX IF EXISTS recent; DROP INDEX IF EXISTS forgotten; DROP INDEX IF EXISTS active_fact; DROP INDEX IF EXISTS keyed_fact; DROP INDEX IF EXISTS dream_history;`

func migrate(db *sql.DB) error {
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version != 0 && version != 1 && version != 2 && version != 3 && version != schemaVersion {
		return errors.New("unsupported memory database version")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if version == 0 {
		if _, err := tx.Exec(schemaSQL); err != nil {
			return err
		}
	} else {
		if version == 1 {
			if _, err := tx.Exec(dropOldSQL); err != nil {
				return err
			}
		}
		if err := migrateSettings(tx); err != nil {
			return err
		}
		if version == 1 {
			if err := dropLegacyMemoryFTS(tx); err != nil {
				return err
			}
			if _, err := tx.Exec(schemaSQL); err != nil {
				return err
			}
		}
	}
	if err := normalizeProjectOwners(tx); err != nil {
		return err
	}
	if version != 0 {
		if _, err := tx.Exec("CREATE INDEX IF NOT EXISTS memories_fp ON memories(scope,owner,archived,fingerprint); DROP INDEX IF EXISTS memories_key"); err != nil {
			return err
		}
	}
	if err := ensureFTSIndex(tx); err != nil {
		return err
	}
	if _, err := tx.Exec("PRAGMA user_version=" + strconv.Itoa(schemaVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

// dropLegacyMemoryFTS removes the pre-v4 single-column FTS table and its
// triggers so schemaSQL can recreate the current two-column layout.
func dropLegacyMemoryFTS(tx *sql.Tx) error {
	_, err := tx.Exec(`DROP TRIGGER IF EXISTS memories_ai; DROP TRIGGER IF EXISTS memories_ad; DROP TRIGGER IF EXISTS memories_au; DROP TABLE IF EXISTS memories_fts;`)
	return err
}

// ensureFTSIndex makes the FTS table/triggers match the current shape and
// rebuilds tokens for active rows whenever the index version is stale or the
// table still uses the legacy single-column layout.
func ensureFTSIndex(tx *sql.Tx) error {
	needRebuild, err := ftsIndexStale(tx)
	if err != nil {
		return err
	}
	if needRebuild {
		if err := dropLegacyMemoryFTS(tx); err != nil {
			return err
		}
		if _, err := tx.Exec(schemaSQL); err != nil {
			return err
		}
		if err := rebuildActiveFTS(tx); err != nil {
			return err
		}
	}
	// Repair rows written by older writers that left the pending-token marker,
	// and any active row still missing from the index.
	if err := fillPendingFTS(tx); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", ftsIndexVersionKey, ftsIndexVersion); err != nil {
		return err
	}
	return nil
}

func ftsIndexStale(tx *sql.Tx) (bool, error) {
	var version string
	err := tx.QueryRow("SELECT value FROM settings WHERE key=?", ftsIndexVersionKey).Scan(&version)
	if err == sql.ErrNoRows || (err == nil && version != ftsIndexVersion) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	// Detect the pre-v4 single-column table (or a missing table) left over
	// from an older binary or a partially applied migration.
	rows, err := tx.Query("PRAGMA table_info(memories_fts)")
	if err != nil {
		return false, err
	}
	defer rows.Close()
	cols := 0
	for rows.Next() {
		cols++
	}
	return cols != 2, rows.Err()
}

// rebuildActiveFTS replaces tokens for active rows only. Payload, version,
// archived and updated columns are never touched.
func rebuildActiveFTS(tx *sql.Tx) error {
	type row struct {
		rowid int64
		text  string
		key   string
	}
	rows, err := tx.Query("SELECT rowid, text, coalesce(json_extract(payload,'$.key'),'') FROM memories WHERE archived='' ORDER BY rowid")
	if err != nil {
		return err
	}
	batch := make([]row, 0, 256)
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.rowid, &r.text, &r.key); err != nil {
			_ = rows.Close()
			return err
		}
		batch = append(batch, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM memories_fts"); err != nil {
		return err
	}
	for _, r := range batch {
		if _, err := tx.Exec("INSERT INTO memories_fts(rowid,text,tokens) VALUES(?,?,?)", r.rowid, r.text, ftsIndexText(r.text, r.key)); err != nil {
			return err
		}
	}
	return nil
}

// fillPendingFTS repairs rows written by legacy triggers (or any active row
// the index missed). It reads the row list fully before issuing updates so the
// single connection never deadlocks on an open reader.
func fillPendingFTS(tx *sql.Tx) error {
	type row struct {
		id, text, key string
	}
	rows, err := tx.Query(`SELECT m.id, m.text, coalesce(json_extract(m.payload,'$.key'),'')
		FROM memories m LEFT JOIN memories_fts f ON f.rowid=m.rowid
		WHERE m.archived='' AND (f.rowid IS NULL OR f.tokens=?)`, ftsPlaceholderTokens)
	if err != nil {
		return err
	}
	pending := make([]row, 0, 64)
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.text, &r.key); err != nil {
			_ = rows.Close()
			return err
		}
		pending = append(pending, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, r := range pending {
		if _, err := tx.Exec("DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)", r.id); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO memories_fts(rowid,text,tokens) SELECT rowid,?,? FROM memories WHERE id=?", r.text, ftsIndexText(r.text, r.key), r.id); err != nil {
			return err
		}
	}
	return nil
}
func normalizeProjectOwners(tx *sql.Tx) error {
	for _, table := range []string{"memories", "dream_runs"} {
		// perf:allow one-time schema migration over 2 fixed tables
		rows, err := tx.Query("SELECT id, owner FROM " + table + " WHERE scope='project'")
		if err != nil {
			return err
		}
		type ownerUpdate struct{ id, owner string }
		updates := []ownerUpdate{}
		for rows.Next() {
			var id, owner string
			if err := rows.Scan(&id, &owner); err != nil {
				_ = rows.Close()
				return err
			}
			if normalized := cleanProject(owner); normalized != owner {
				updates = append(updates, ownerUpdate{id: id, owner: normalized})
			}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}
		for _, u := range updates {
			if _, err := tx.Exec("UPDATE "+table+" SET owner=? WHERE id=?", u.owner, u.id); err != nil {
				return err
			}
		}
	}
	return nil
}
func migrateSettings(tx *sql.Tx) error {
	if _, err := tx.Exec("DROP INDEX IF EXISTS memories_active; DROP INDEX IF EXISTS memories_key"); err != nil {
		return err
	}
	var raw string
	err := tx.QueryRow("SELECT value FROM settings WHERE key='config'").Scan(&raw)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if err == nil {
		var cfg Config
		if json.Unmarshal([]byte(raw), &cfg) != nil {
			cfg = DefaultConfig()
		}
		cfg, _ = normalizeConfig(cfg, false)
		b, err := json.Marshal(cfg)
		if err != nil {
			return err
		}
		if _, err := tx.Exec("UPDATE settings SET value=? WHERE key='config'", string(b)); err != nil {
			return err
		}
	}
	_, err = tx.Exec("DELETE FROM settings WHERE key NOT IN ('config',?)", ftsIndexVersionKey)
	return err
}
