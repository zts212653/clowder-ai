package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestCommonsEndpointsAndLiveWatcher(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	srv.commonsState.debounce = 30 * time.Millisecond
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// 1. Before any writes, overview reports exists=false without creating .commons/.
	resp, err := http.Get(ts.URL + "/api/v1/commons/overview")
	if err != nil {
		t.Fatalf("GET overview: %v", err)
	}
	var emptyOv store.CommonsOverview
	if err := json.NewDecoder(resp.Body).Decode(&emptyOv); err != nil {
		t.Fatalf("decode empty overview: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || emptyOv.Exists || len(emptyOv.Tables) != 0 {
		t.Fatalf("unexpected empty overview: status=%d body=%+v", resp.StatusCode, emptyOv)
	}

	// 2. Subscribe to global SSE broker and verify that writing via RunCommons triggers commons_changed.
	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE memories (id INTEGER PRIMARY KEY, note TEXT);
		INSERT INTO memories (note) VALUES ('first cat note'), ('second cat note');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons write: %v", err)
	}

	gotChanged := false
	deadline := time.After(3 * time.Second)
	for !gotChanged {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				gotChanged = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for commons_changed SSE event after RunCommons write")
		}
	}

	// 2b. Verify a subsequent write (updating WAL inside existing .commons dir) also emits commons_changed.
	// Drain any trailing event first.
	for len(subCh) > 0 {
		<-subCh
	}
	if err := store.RunCommons(context.Background(), dbPath, `
		INSERT INTO memories (note) VALUES ('third live WAL note');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons second write: %v", err)
	}
	gotSecondChanged := false
	deadline2 := time.After(3 * time.Second)
	for !gotSecondChanged {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				gotSecondChanged = true
			}
		case <-deadline2:
			t.Fatal("timed out waiting for second commons_changed SSE event after WAL write")
		}
	}

	// 3. Query overview, rows, and single-row detail over HTTP.
	resp, err = http.Get(ts.URL + "/api/v1/commons/overview")
	if err != nil {
		t.Fatalf("GET overview after write: %v", err)
	}
	var ov store.CommonsOverview
	if err := json.NewDecoder(resp.Body).Decode(&ov); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	resp.Body.Close()
	if !ov.Exists || len(ov.Tables) != 1 || ov.Tables[0].Name != "memories" || ov.Tables[0].RowCount != 3 {
		t.Fatalf("unexpected overview after write: %+v", ov)
	}

	resp, err = http.Get(ts.URL + "/api/v1/commons/tables/memories/rows?q=second")
	if err != nil {
		t.Fatalf("GET rows: %v", err)
	}
	var page store.CommonsRowsPage
	if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
		t.Fatalf("decode rows: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || page.TotalRows != 1 || len(page.Rows) != 1 {
		t.Fatalf("unexpected rows page: status=%d page=%+v", resp.StatusCode, page)
	}

	resp, err = http.Get(ts.URL + "/api/v1/commons/tables/memories/row?rowid=2")
	if err != nil {
		t.Fatalf("GET row detail: %v", err)
	}
	var detail store.CommonsRowDetail
	if err := json.NewDecoder(resp.Body).Decode(&detail); err != nil {
		t.Fatalf("decode detail: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || detail.Cells[1].Value != "second cat note" {
		t.Fatalf("unexpected detail: status=%d detail=%+v", resp.StatusCode, detail)
	}

	// Bad rowid returns 400; missing table returns 404.
	badResp, err := http.Get(ts.URL + "/api/v1/commons/tables/memories/row?rowid=abc")
	if err != nil {
		t.Fatalf("GET bad rowid: %v", err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid rowid, got %d", badResp.StatusCode)
	}

	missingResp, err := http.Get(ts.URL + "/api/v1/commons/tables/no_such_table/rows")
	if err != nil {
		t.Fatalf("GET missing table: %v", err)
	}
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing table, got %d", missingResp.StatusCode)
	}
}

func TestCommonsReadDoesNotTriggerWatcherLoop(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	srv.commonsState.debounce = 30 * time.Millisecond
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE notes (id INTEGER PRIMARY KEY, content TEXT);
		INSERT INTO notes (content) VALUES ('hello');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons write: %v", err)
	}

	// Wait for the initial commons_changed event from the write.
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				goto drained
			}
		case <-deadline:
			t.Fatal("timed out waiting for initial commons_changed event")
		}
	}

drained:
	// Let any trailing write debounce settle, then drain channel.
	time.Sleep(80 * time.Millisecond)
	for len(subCh) > 0 {
		<-subCh
	}

	// Read-only overview/rows/row/schema queries must NOT emit commons_changed
	// (otherwise SSE -> refreshCommonsCount -> GET overview loops forever).
	for i := 0; i < 3; i++ {
		for _, path := range []string{
			"/api/v1/commons/overview",
			"/api/v1/commons/tables/notes/rows",
			"/api/v1/commons/tables/notes/row?rowid=1",
		} {
			resp, err := http.Get(ts.URL + path)
			if err != nil {
				t.Fatalf("GET %s #%d: %v", path, i, err)
			}
			resp.Body.Close()
		}
		if _, err := store.CommonsSchema(context.Background(), dbPath); err != nil {
			t.Fatalf("CommonsSchema #%d: %v", i, err)
		}
		time.Sleep(70 * time.Millisecond)
	}

	for len(subCh) > 0 {
		ev := <-subCh
		if ev.Type == "commons_changed" {
			t.Fatalf("read-only commons query unexpectedly triggered commons_changed SSE event: %+v", ev)
		}
	}

	// A genuine subsequent write must still emit commons_changed.
	if err := store.RunCommons(context.Background(), dbPath, `INSERT INTO notes (content) VALUES ('after-read');`, false, &out); err != nil {
		t.Fatalf("RunCommons second write: %v", err)
	}
	deadline2 := time.After(3 * time.Second)
	for {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				return
			}
		case <-deadline2:
			t.Fatal("timed out waiting for commons_changed after subsequent write")
		}
	}
}

func waitCommonsChanged(t *testing.T, subCh <-chan engine.SSEEvent, label string) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev := <-subCh:
			if ev.Type == "commons_changed" {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for commons_changed (%s)", label)
		}
	}
}

func drainCommonsEvents(subCh <-chan engine.SSEEvent) {
	time.Sleep(80 * time.Millisecond)
	for len(subCh) > 0 {
		<-subCh
	}
}

func fetchCommonsOverview(t *testing.T, baseURL string) store.CommonsOverview {
	t.Helper()
	resp, err := http.Get(baseURL + "/api/v1/commons/overview")
	if err != nil {
		t.Fatalf("GET overview: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET overview status=%d", resp.StatusCode)
	}
	var ov store.CommonsOverview
	if err := json.NewDecoder(resp.Body).Decode(&ov); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	return ov
}

func TestCommonsWatcherImmediateFirstCreateWithoutPriorOverview(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	srv.commonsState.debounce = 30 * time.Millisecond
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	// Subscribe immediately WITHOUT calling /api/v1/commons/overview first,
	// and create workspace.db from scratch right away.
	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE first_notes (id INTEGER PRIMARY KEY, body TEXT);
		INSERT INTO first_notes (body) VALUES ('hello');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons first create: %v", err)
	}

	waitCommonsChanged(t, subCh, "immediate first create without prior overview")
	ov := fetchCommonsOverview(t, ts.URL)
	if !ov.Exists || len(ov.Tables) != 1 || ov.Tables[0].Name != "first_notes" {
		t.Fatalf("unexpected overview after first create: %+v", ov)
	}
}

func TestCommonsWatcherLifecycleFromEmptyAndDropToZero(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	commonsDir := dbPath + ".commons"

	// Pre-create an empty .commons directory (no workspace.db yet).
	if err := os.MkdirAll(commonsDir, 0o700); err != nil {
		t.Fatalf("MkdirAll empty .commons: %v", err)
	}

	st, err := store.OpenTest(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)

	srv := New(st, eng, reg)
	srv.commonsState.debounce = 30 * time.Millisecond
	t.Cleanup(func() { _ = srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	subCh, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	// 1. First write inside pre-existing empty .commons creates workspace.db and emits commons_changed.
	var out bytes.Buffer
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
	`, false, &out); err != nil {
		t.Fatalf("RunCommons create table: %v", err)
	}
	waitCommonsChanged(t, subCh, "first table in pre-existing empty .commons")
	ov := fetchCommonsOverview(t, ts.URL)
	if !ov.Exists || len(ov.Tables) != 1 {
		t.Fatalf("expected 1 table after create, got %+v", ov)
	}

	// 2. Dropping the last table brings table count back to 0 and emits commons_changed.
	drainCommonsEvents(subCh)
	if err := store.RunCommons(context.Background(), dbPath, `DROP TABLE items;`, false, &out); err != nil {
		t.Fatalf("RunCommons drop table: %v", err)
	}
	waitCommonsChanged(t, subCh, "drop last table to 0")
	ov = fetchCommonsOverview(t, ts.URL)
	if !ov.Exists || len(ov.Tables) != 0 {
		t.Fatalf("expected 0 tables after drop, got %+v", ov)
	}

	// 3. Re-creating a table in the existing 0-table workspace.db emits commons_changed again.
	drainCommonsEvents(subCh)
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE reborn (id INTEGER PRIMARY KEY, note TEXT);
	`, false, &out); err != nil {
		t.Fatalf("RunCommons recreate table: %v", err)
	}
	waitCommonsChanged(t, subCh, "recreate table in 0-table db")
	ov = fetchCommonsOverview(t, ts.URL)
	if len(ov.Tables) != 1 || ov.Tables[0].Name != "reborn" {
		t.Fatalf("expected reborn table, got %+v", ov)
	}

	// 4. Renaming .commons away emits commons_changed (0 tables), and recreating .commons
	// re-attaches the directory watch so both creation and subsequent writes emit commons_changed.
	drainCommonsEvents(subCh)
	movedDir := commonsDir + ".moved"
	if err := os.Rename(commonsDir, movedDir); err != nil {
		t.Fatalf("rename .commons away: %v", err)
	}
	waitCommonsChanged(t, subCh, "rename .commons away")
	ov = fetchCommonsOverview(t, ts.URL)
	if ov.Exists || len(ov.Tables) != 0 {
		t.Fatalf("expected empty overview after rename away, got %+v", ov)
	}

	drainCommonsEvents(subCh)
	if err := store.RunCommons(context.Background(), dbPath, `
		CREATE TABLE fresh (id INTEGER PRIMARY KEY, val TEXT);
	`, false, &out); err != nil {
		t.Fatalf("RunCommons after rename away: %v", err)
	}
	waitCommonsChanged(t, subCh, "recreate .commons after rename away")

	drainCommonsEvents(subCh)
	if err := store.RunCommons(context.Background(), dbPath, `
		INSERT INTO fresh (val) VALUES ('live-after-reattach');
	`, false, &out); err != nil {
		t.Fatalf("RunCommons subsequent insert after reattach: %v", err)
	}
	waitCommonsChanged(t, subCh, "subsequent write inside reattached .commons")
}
