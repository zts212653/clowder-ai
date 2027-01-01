package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPFSWatchRealtimeSSEAndCleanup(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "fswatch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "FS Watch"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "existing.txt"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Missing clientId returns 400.
	badReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+tp.ID+"/fs-watch", strings.NewReader(`{"paths":["`+root+`"]}`))
	badReq.Header.Set("Content-Type", "application/json")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil || badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on missing clientId, got err=%v status=%v", err, badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	// Connect SSE with clientId.
	const clientID = "tab-client-1"
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/topics/"+tp.ID+"/events?clientId="+clientID, nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("sse connect: %v", err)
	}
	defer sseResp.Body.Close()

	readyCh := make(chan struct{}, 1)
	updatesCh := make(chan treeListing, 16)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		var eventType string
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				eventType = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				data := strings.TrimPrefix(line, "data: ")
				switch eventType {
				case "ready":
					select {
					case readyCh <- struct{}{}:
					default:
					}
				case "fs_tree_updated":
					var listing treeListing
					if json.Unmarshal([]byte(data), &listing) == nil {
						updatesCh <- listing
					}
				}
				eventType = ""
			}
		}
	}()

	select {
	case <-readyCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SSE ready")
	}

	// Register watch via PUT and verify initial snapshot.
	putBody, _ := json.Marshal(map[string]any{
		"clientId": clientID,
		"paths":    []string{root, root + "/"}, // duplicate unclean path should deduplicate
	})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+tp.ID+"/fs-watch", bytes.NewReader(putBody))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("put fs-watch failed: err=%v status=%v", err, putResp.StatusCode)
	}
	var watchOut struct {
		Trees map[string]treeListing `json:"trees"`
	}
	_ = json.NewDecoder(putResp.Body).Decode(&watchOut)
	_ = putResp.Body.Close()

	cleanRoot := filepath.Clean(root)
	initial, ok := watchOut.Trees[cleanRoot]
	if !ok || len(initial.Entries) != 1 || initial.Entries[0].Name != "existing.txt" {
		t.Fatalf("unexpected initial tree snapshot: %+v", watchOut.Trees)
	}
	if srv.fsWatcher.WatchedDirCount() != 1 {
		t.Fatalf("expected 1 watched dir, got %d", srv.fsWatcher.WatchedDirCount())
	}

	// 1. Writing to an existing file or creating an ignored entry should NOT emit fs_tree_updated.
	if err := os.WriteFile(filepath.Join(root, "existing.txt"), []byte("v2"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".DS_Store"), []byte("junk"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case unexpected := <-updatesCh:
		t.Fatalf("did not expect fs_tree_updated for content write / ignored file, got %+v", unexpected)
	case <-time.After(250 * time.Millisecond):
	}

	// 2. Creating a new file and subfolder emits fs_tree_updated with sorted entries.
	if err := os.Mkdir(filepath.Join(root, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "added.go"), []byte("package main"), 0o644); err != nil {
		t.Fatal(err)
	}
	var ev1 treeListing
	select {
	case ev1 = <-updatesCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for fs_tree_updated after create")
	}
	if ev1.Path != cleanRoot || len(ev1.Entries) != 3 ||
		ev1.Entries[0].Name != "src" || !ev1.Entries[0].IsDir ||
		ev1.Entries[1].Name != "added.go" ||
		ev1.Entries[2].Name != "existing.txt" {
		t.Fatalf("unexpected listing after create: %+v", ev1)
	}

	// 3. Renaming a file emits fs_tree_updated.
	if err := os.Rename(filepath.Join(root, "added.go"), filepath.Join(root, "renamed.go")); err != nil {
		t.Fatal(err)
	}
	var ev2 treeListing
	select {
	case ev2 = <-updatesCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for fs_tree_updated after rename")
	}
	if len(ev2.Entries) != 3 || ev2.Entries[1].Name != "existing.txt" || ev2.Entries[2].Name != "renamed.go" {
		t.Fatalf("unexpected listing after rename: %+v", ev2)
	}

	// 4. Removing a file emits fs_tree_updated.
	if err := os.Remove(filepath.Join(root, "renamed.go")); err != nil {
		t.Fatal(err)
	}
	var ev3 treeListing
	select {
	case ev3 = <-updatesCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for fs_tree_updated after delete")
	}
	if len(ev3.Entries) != 2 || ev3.Entries[0].Name != "src" || ev3.Entries[1].Name != "existing.txt" {
		t.Fatalf("unexpected listing after delete: %+v", ev3)
	}

	// 5. Closing SSE stream releases watches automatically.
	sseCancel()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if srv.fsWatcher.WatchedDirCount() == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := srv.fsWatcher.WatchedDirCount(); got != 0 {
		t.Fatalf("expected 0 watched dirs after SSE disconnect, got %d", got)
	}
}

func TestFSWatcherMultiClientRefcountAndRecovery(t *testing.T) {
	t.Parallel()
	evCh := make(chan engine.SSEEvent, 16)
	fw := newFSWatcherWithIntervals(func(topicID string, ev engine.SSEEvent) {
		evCh <- ev
	}, 40*time.Millisecond, 120*time.Millisecond)
	defer fw.Close()

	base := t.TempDir()
	sub := filepath.Join(base, "ephemeral")

	// Watching a directory that does not exist yet returns an error snapshot, then recovers once created.
	snaps := fw.SetClientWatches("c1", "t1", []string{sub})
	if snaps[sub].Error == "" {
		t.Fatalf("expected error snapshot for missing dir, got %+v", snaps[sub])
	}

	// Overlapping reconnect connection on c1 should keep watches alive when old conn closes.
	relOld := fw.TrackConnection("c1")
	relNew := fw.TrackConnection("c1")
	relOld()
	if fw.WatchedDirCount() != 1 {
		t.Fatalf("expected watch to stay alive across overlapping reconnect, got %d", fw.WatchedDirCount())
	}

	// Create the previously missing dir + file; recovery ticker should attach and publish update.
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "hello.md"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}

	var recovered treeListing
	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-evCh:
			listing, ok := ev.Data.(treeListing)
			if ok && listing.Path == sub && listing.Error == "" && len(listing.Entries) == 1 && listing.Entries[0].Name == "hello.md" {
				recovered = listing
				goto doneRecovery
			}
		case <-deadline:
			t.Fatalf("timed out waiting for missing dir recovery event")
		}
	}
doneRecovery:
	if recovered.Entries[0].Name != "hello.md" {
		t.Fatalf("unexpected recovered listing: %+v", recovered)
	}

	// Second client watches same dir; releasing c1 should keep watch alive for c2.
	fw.SetClientWatches("c2", "t2", []string{sub})
	relNew()
	if fw.WatchedDirCount() != 1 {
		t.Fatalf("expected watch retained for c2, got %d", fw.WatchedDirCount())
	}

	// Clearing c2's paths removes the last watch.
	fw.SetClientWatches("c2", "t2", nil)
	if fw.WatchedDirCount() != 0 {
		t.Fatalf("expected 0 watched dirs after clearing c2, got %d", fw.WatchedDirCount())
	}
}
