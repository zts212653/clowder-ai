package store

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestReadCommonsLessonsSnapshot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataPath := filepath.Join(t.TempDir(), "clowder.db")

	// Empty path or missing workspace.db returns empty without creating .commons/.
	if snap, err := ReadCommonsLessonsSnapshot(ctx, "", 5, 5); err != nil || snap.TableExists {
		t.Fatalf("empty dataPath: snap=%+v err=%v", snap, err)
	}
	if snap, err := ReadCommonsLessonsSnapshot(ctx, dataPath, 5, 5); err != nil || snap.TableExists {
		t.Fatalf("missing commons: snap=%+v err=%v", snap, err)
	}
	if _, err := os.Stat(dataPath + ".commons"); !os.IsNotExist(err) {
		t.Fatalf("expected .commons not created on read, err=%v", err)
	}

	// Workspace with other tables but no lessons table returns TableExists=false.
	var out bytes.Buffer
	if err := RunCommons(ctx, dataPath, `CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)`, false, &out); err != nil {
		t.Fatalf("create notes: %v", err)
	}
	if snap, err := ReadCommonsLessonsSnapshot(ctx, dataPath, 5, 5); err != nil || snap.TableExists {
		t.Fatalf("without lessons table: snap=%+v err=%v", snap, err)
	}

	// Standard lessons schema: recurring (>=2) separated and deduplicated from recent.
	if err := RunCommons(ctx, dataPath, `
		CREATE TABLE lessons (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')),
			day TEXT NOT NULL DEFAULT (date('now', 'localtime')),
			agent_name TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			situation TEXT NOT NULL,
			did TEXT NOT NULL,
			should TEXT NOT NULL,
			source TEXT DEFAULT 'companion-organize',
			tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
			occurrence_count INTEGER NOT NULL DEFAULT 1,
			last_occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime'))
		);
		INSERT INTO lessons (day, agent_name, agent_id, situation, did, should, tags, occurrence_count, last_occurred_at) VALUES
			('2026-12-18', '斑斑', 'antigravity', '旧场景1', '旧错1', '旧改1', '["go"]', 1, '2026-12-18 10:00:00'),
			('2026-12-19', '斑斑·丰', 'fb14f044', '反复打补丁', '在查询套 rtrim', '先找上游根因', '["architecture"]', 3, '2026-12-20 12:00:00'),
			('2026-12-20', '砚砚', 'codex', '发版顺手更本机', '发完版重启本机', '发版只交付远端产物', '["release"]', 2, '2026-12-20 18:00:00'),
			('2026-12-21', '斑斑·丰', 'fb14f044', '最新单次纠正', '误删历史教训', '保留原始教训档案', '["memory"]', 1, '2026-12-21 09:00:00');
	`, false, &out); err != nil {
		t.Fatalf("seed lessons: %v", err)
	}

	snap, err := ReadCommonsLessonsSnapshot(ctx, dataPath, 5, 2)
	if err != nil {
		t.Fatalf("ReadCommonsLessonsSnapshot: %v", err)
	}
	if !snap.TableExists || snap.TotalCount != 4 {
		t.Fatalf("unexpected header: %+v", snap)
	}
	if len(snap.Recurring) != 2 || snap.Recurring[0].OccurrenceCount != 3 || snap.Recurring[1].OccurrenceCount != 2 {
		t.Fatalf("unexpected recurring order: %+v", snap.Recurring)
	}
	if len(snap.Recent) != 2 || snap.Recent[0].Situation != "最新单次纠正" || snap.Recent[1].Situation != "旧场景1" {
		t.Fatalf("unexpected recent (must exclude recurring duplicates): %+v", snap.Recent)
	}
}

func TestReadCommonsLessonsSnapshotToleratesCustomSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataPath := filepath.Join(t.TempDir(), "clowder.db")
	var out bytes.Buffer

	// Minimal schema without occurrence_count / last_occurred_at / tags still loads cleanly.
	if err := RunCommons(ctx, dataPath, `
		CREATE TABLE lessons (situation TEXT, should TEXT);
		INSERT INTO lessons (situation, should) VALUES ('deploy', 'check health');
	`, false, &out); err != nil {
		t.Fatalf("seed minimal lessons: %v", err)
	}
	snap, err := ReadCommonsLessonsSnapshot(ctx, dataPath, 5, 5)
	if err != nil {
		t.Fatalf("ReadCommonsLessonsSnapshot minimal: %v", err)
	}
	if !snap.TableExists || snap.TotalCount != 1 || len(snap.Recurring) != 0 || len(snap.Recent) != 1 {
		t.Fatalf("unexpected minimal snap: %+v", snap)
	}
	if snap.Recent[0].Situation != "deploy" || snap.Recent[0].Should != "check health" || snap.Recent[0].OccurrenceCount != 1 {
		t.Fatalf("unexpected minimal row: %+v", snap.Recent[0])
	}
}
