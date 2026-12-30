package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

const schemaVersion = 4
const schemaSQL = `
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','agent')), owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL, archived TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope,owner,archived,updated DESC);
CREATE INDEX IF NOT EXISTS memories_active_updated ON memories(archived,updated DESC);
CREATE INDEX IF NOT EXISTS memories_fp ON memories(scope,owner,archived,fingerprint);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories WHEN new.archived='' BEGIN INSERT INTO memories_fts(rowid,text) VALUES(new.rowid,new.text); END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN DELETE FROM memories_fts WHERE rowid=old.rowid; INSERT INTO memories_fts(rowid,text) SELECT new.rowid,new.text WHERE new.archived=''; END;
CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', changes TEXT NOT NULL, rolled_back INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS dream_runs_at ON dream_runs(at DESC);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`
const dropOldSQL = `DROP TABLE IF EXISTS memory_embeddings; DROP TABLE IF EXISTS memory_entities; DROP TABLE IF EXISTS memory_edges; DROP TABLE IF EXISTS revoked; DROP TABLE IF EXISTS actors; DROP TABLE IF EXISTS jobs; DROP TABLE IF EXISTS budget; DROP TABLE IF EXISTS memories_fts; DROP TRIGGER IF EXISTS memories_ai; DROP TRIGGER IF EXISTS memories_ad; DROP TRIGGER IF EXISTS memories_au; DROP INDEX IF EXISTS timeline; DROP INDEX IF EXISTS recent; DROP INDEX IF EXISTS forgotten; DROP INDEX IF EXISTS active_fact; DROP INDEX IF EXISTS keyed_fact; DROP INDEX IF EXISTS dream_history;`

func migrate(db *sql.DB) error {
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == schemaVersion {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec("CREATE INDEX IF NOT EXISTS memories_fp ON memories(scope,owner,archived,fingerprint); CREATE INDEX IF NOT EXISTS memories_active_updated ON memories(archived,updated DESC); DROP INDEX IF EXISTS memories_key"); err != nil {
			return err
		}
		if err := pruneDreamRunsTx(tx); err != nil {
			return err
		}
		return tx.Commit()
	}
	if version != 0 && version != 1 && version != 2 && version != 3 {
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
			if _, err := tx.Exec(schemaSQL); err != nil {
				return err
			}
			if _, err := tx.Exec("DELETE FROM memories_fts; INSERT INTO memories_fts(rowid,text) SELECT rowid,text FROM memories WHERE archived=''"); err != nil {
				return err
			}
		}
	}
	if err := normalizeProjectOwners(tx); err != nil {
		return err
	}
	if _, err := tx.Exec("CREATE INDEX IF NOT EXISTS memories_active_updated ON memories(archived,updated DESC)"); err != nil {
		return err
	}
	if err := pruneDreamRunsTx(tx); err != nil {
		return err
	}
	if _, err := tx.Exec("PRAGMA user_version=" + strconv.Itoa(schemaVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

// pruneDreamRunsTx removes historical zero-change ("无需整理") noise rows while
// preserving the idle-dream timer anchor, then caps dream_runs to dreamLogKeepLimit.
func pruneDreamRunsTx(tx *sql.Tx) error {
	var emptyMaxAt int64
	if err := tx.QueryRow("SELECT COALESCE(MAX(at),0) FROM dream_runs WHERE changes IN ('','null','[]') AND reason<>'correction'").Scan(&emptyMaxAt); err != nil {
		return err
	}
	res, err := tx.Exec("DELETE FROM dream_runs WHERE changes IN ('','null','[]')")
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 && emptyMaxAt > 0 {
		var anchor int64
		var raw string
		if err := tx.QueryRow("SELECT value FROM settings WHERE key=?", dreamAnchorKey).Scan(&raw); err == nil {
			if parsed, parseErr := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); parseErr == nil && parsed > 0 {
				anchor = parsed
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if emptyMaxAt > anchor {
			if _, err := tx.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", dreamAnchorKey, strconv.FormatInt(emptyMaxAt, 10)); err != nil {
				return err
			}
		}
	}
	return capDreamRunsTx(context.Background(), tx)
}

func capDreamRunsTx(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "DELETE FROM dream_runs WHERE rowid NOT IN (SELECT rowid FROM dream_runs ORDER BY at DESC, rowid DESC LIMIT ?)", dreamLogKeepLimit)
	return err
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
	_, err = tx.Exec("DELETE FROM settings WHERE key<>'config'")
	return err
}
