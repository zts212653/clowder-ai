package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCommonsReadOnly_EmptyDoesNotCreateDB(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	dataPath := filepath.Join(dir, "clowder.db")

	ov, err := ReadCommonsOverview(ctx, dataPath)
	if err != nil {
		t.Fatalf("ReadCommonsOverview: %v", err)
	}
	if ov.Exists || len(ov.Tables) != 0 {
		t.Fatalf("expected non-existent empty overview, got %+v", ov)
	}
	if _, err := os.Stat(dataPath + ".commons"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadCommonsOverview must not create .commons dir, stat err=%v", err)
	}

	if _, err := ReadCommonsTableRows(ctx, dataPath, "notes", CommonsRowsOptions{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on missing db, got %v", err)
	}
	if _, err := ReadCommonsTableRow(ctx, dataPath, "notes", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on missing db row, got %v", err)
	}
}

func TestCommonsReadOnly_BrowseSearchSortTruncateAndEdgeCases(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	dataPath := filepath.Join(dir, "clowder.db")

	longText := strings.Repeat("中文长文记录", 80) // 480 runes > 300 preview cap
	setupSQL := `
		CREATE TABLE notes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL,
			body TEXT,
			score REAL,
			raw_bin BLOB
		);
		INSERT INTO notes (title, body, score, raw_bin) VALUES
			('alpha_100%', '` + longText + `', 9.5, X'DEADBEEF'),
			('beta', NULL, 2.0, NULL),
			('gamma_plain', 'match me here', 7.2, NULL);

		CREATE TABLE kv_norowid (
			k TEXT PRIMARY KEY,
			v TEXT
		) WITHOUT ROWID;
		INSERT INTO kv_norowid VALUES ('k1', 'v1'), ('k2', 'v2');

		CREATE VIEW v_notes AS SELECT id, title FROM notes;
		CREATE VIEW v_broken AS SELECT * FROM nonexistent_table;
	`
	var out bytes.Buffer
	if err := RunCommons(ctx, dataPath, setupSQL, false, &out); err != nil {
		t.Fatalf("RunCommons setup: %v", err)
	}

	// Overview includes tables + views, tolerates broken view without failing the whole request.
	ov, err := ReadCommonsOverview(ctx, dataPath)
	if err != nil {
		t.Fatalf("ReadCommonsOverview: %v", err)
	}
	if !ov.Exists || ov.SizeBytes <= 0 || ov.UpdatedAt == "" {
		t.Fatalf("unexpected overview metadata: %+v", ov)
	}
	byName := map[string]CommonsTableSummary{}
	for _, tbl := range ov.Tables {
		byName[tbl.Name] = tbl
	}
	if byName["notes"].RowCount != 3 || !byName["notes"].HasRowID || byName["notes"].Type != "table" {
		t.Fatalf("unexpected notes summary: %+v", byName["notes"])
	}
	if byName["kv_norowid"].RowCount != 2 || byName["kv_norowid"].HasRowID {
		t.Fatalf("unexpected kv_norowid summary: %+v", byName["kv_norowid"])
	}
	if byName["v_notes"].RowCount != 3 || byName["v_notes"].HasRowID || byName["v_notes"].Type != "view" {
		t.Fatalf("unexpected v_notes summary: %+v", byName["v_notes"])
	}
	if byName["v_broken"].RowCount != -1 || byName["v_broken"].Error == "" {
		t.Fatalf("expected broken view to report error gracefully, got %+v", byName["v_broken"])
	}

	// Paginated read with preview truncation, BLOB metadata, and NULL handling.
	page, err := ReadCommonsTableRows(ctx, dataPath, "notes", CommonsRowsOptions{
		SortCol: "score",
		SortDir: "desc",
		Limit:   2,
		Offset:  0,
	})
	if err != nil {
		t.Fatalf("ReadCommonsTableRows: %v", err)
	}
	if page.TotalRows != 3 || page.TableRows != 3 || len(page.Rows) != 2 {
		t.Fatalf("unexpected page counts: total=%d table=%d len=%d", page.TotalRows, page.TableRows, len(page.Rows))
	}
	firstRow := page.Rows[0]
	if firstRow.Cells[1].Value != "alpha_100%" {
		t.Fatalf("expected score desc first row alpha_100%%, got %v", firstRow.Cells[1].Value)
	}
	if !firstRow.Cells[2].Truncated || firstRow.Cells[2].CharCount != 480 {
		t.Fatalf("expected body preview truncated with charCount=480, got %+v", firstRow.Cells[2])
	}
	if !firstRow.Cells[4].IsBlob || firstRow.Cells[4].BlobBytes != 4 {
		t.Fatalf("expected 4-byte BLOB cell, got %+v", firstRow.Cells[4])
	}

	// Single-row detail fetch returns untruncated text.
	detail, err := ReadCommonsTableRow(ctx, dataPath, "notes", 1)
	if err != nil {
		t.Fatalf("ReadCommonsTableRow: %v", err)
	}
	if detail.Cells[2].Truncated || detail.Cells[2].Value != longText {
		t.Fatalf("expected full untruncated text in detail, truncated=%v len=%d", detail.Cells[2].Truncated, len(detail.Cells[2].Value.(string)))
	}

	// Search must escape LIKE wildcards (% and _) literally.
	likePage, err := ReadCommonsTableRows(ctx, dataPath, "notes", CommonsRowsOptions{
		Query: "100%",
	})
	if err != nil {
		t.Fatalf("search 100%%: %v", err)
	}
	if likePage.TotalRows != 1 || likePage.Rows[0].Cells[1].Value != "alpha_100%" {
		t.Fatalf("expected literal %% search to match only alpha_100%%, got %+v", likePage.Rows)
	}

	// Invalid/injected sort column is safely ignored; unknown table returns ErrNotFound.
	injected, err := ReadCommonsTableRows(ctx, dataPath, "notes", CommonsRowsOptions{
		SortCol: "id; DROP TABLE notes; --",
		SortDir: "desc",
	})
	if err != nil || injected.TotalRows != 3 {
		t.Fatalf("unexpected error on invalid sort col: err=%v total=%v", err, injected)
	}
	if _, err := ReadCommonsTableRows(ctx, dataPath, "notes; DROP TABLE notes", CommonsRowsOptions{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for injected table name, got %v", err)
	}

	// WITHOUT ROWID table browsing succeeds with offset row keys.
	noRowIDPage, err := ReadCommonsTableRows(ctx, dataPath, "kv_norowid", CommonsRowsOptions{})
	if err != nil {
		t.Fatalf("kv_norowid browse: %v", err)
	}
	if noRowIDPage.HasRowID || len(noRowIDPage.Rows) != 2 || noRowIDPage.Rows[0].RowKey != "offset:0" {
		t.Fatalf("unexpected kv_norowid page: %+v", noRowIDPage)
	}
}
