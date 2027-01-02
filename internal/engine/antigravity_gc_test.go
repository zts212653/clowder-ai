package engine

import (
	"context"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupAntigravityGCTest(t *testing.T) (*Engine, *store.Store, string, string) {
	t.Helper()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	eng := New(st, runtime.NewDefaultRegistry())
	eng.SetCLIEnv("", "", dbPath)
	return eng, st, dataDir, dbPath
}

func makeAgyProfileDirs(t *testing.T, dataDir, profile string) (cliDir, convDir, brainDir string) {
	t.Helper()
	cliDir = filepath.Join(dataDir, "account-profiles", "antigravity", profile, ".gemini", "antigravity-cli")
	convDir = filepath.Join(cliDir, "conversations")
	brainDir = filepath.Join(cliDir, "brain")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(brainDir, 0o755); err != nil {
		t.Fatal(err)
	}
	return cliDir, convDir, brainDir
}

func writeTimedFile(t *testing.T, path string, data []byte, mt time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mt, mt); err != nil {
		t.Fatal(err)
	}
}

func touchTreeTimes(t *testing.T, root string, mt time.Time) {
	t.Helper()
	var dirs []string
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			dirs = append(dirs, p)
			return nil
		}
		return os.Chtimes(p, mt, mt)
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := os.Chtimes(dirs[i], mt, mt); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCleanupStaleAntigravitySessions_RetentionAndActiveProtection(t *testing.T) {
	t.Parallel()
	eng, st, dataDir, dbPath := setupAntigravityGCTest(t)
	ctx := context.Background()
	baseNow := time.Now().UTC().Truncate(time.Second)
	veryOld := baseNow.Add(-20 * 24 * time.Hour)
	futureNow := baseNow.Add(20 * 24 * time.Hour)
	futureRecent := futureNow.Add(-2 * 24 * time.Hour)

	if _, err := st.CreateAgent(ctx, store.Agent{ID: "agy", Name: "AGY", DisplayName: "AGY", Adapter: "antigravity", Available: true}); err != nil {
		t.Fatal(err)
	}

	makeTopicWithSession := func(title string, status store.TopicStatus, sessID string) store.Topic {
		t.Helper()
		tp, err := st.CreateTopic(ctx, store.Topic{Title: title, Status: status}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser, Content: "history-" + title, Status: store.StatusComplete}); err != nil {
			t.Fatal(err)
		}
		if err := st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: "agy", CLISessionID: sessID}); err != nil {
			t.Fatal(err)
		}
		return tp
	}

	// Sessions tied to topics in clowder.db (created at baseNow):
	oldIdleTopic := makeTopicWithSession("old-idle", store.TopicIdle, "sess-old-idle")
	makeTopicWithSession("working-old", store.TopicWorking, "sess-working-old")
	makeTopicWithSession("needs-reply-old", store.TopicNeedsReply, "sess-needs-reply-old")
	busyTopic := makeTopicWithSession("busy-slot-old", store.TopicIdle, "sess-busy-slot-old")

	// Mark busyTopic active in memory (simulating an in-flight turn on an older session).
	eng.mu.Lock()
	eng.slots[slotKey{topicID: busyTopic.ID, agentID: "agy"}] = &agentSlot{busy: true}
	eng.mu.Unlock()
	t.Cleanup(func() {
		eng.mu.Lock()
		delete(eng.slots, slotKey{topicID: busyTopic.ID, agentID: "agy"})
		eng.mu.Unlock()
	})

	cliDir, convDir, brainDir := makeAgyProfileDirs(t, dataDir, "antigravity-main")
	_, convDir2, brainDir2 := makeAgyProfileDirs(t, dataDir, "antigravity-second")

	seedSession := func(cDir, bDir, sid string, dbMod, walMod, brainTopMod, brainLeafMod time.Time) {
		t.Helper()
		if !dbMod.IsZero() {
			writeTimedFile(t, filepath.Join(cDir, sid+".db"), []byte("db"), dbMod)
		}
		if !walMod.IsZero() {
			writeTimedFile(t, filepath.Join(cDir, sid+".db-wal"), []byte("wal"), walMod)
			writeTimedFile(t, filepath.Join(cDir, sid+".db-shm"), []byte("shm"), walMod)
		}
		if !brainTopMod.IsZero() {
			leaf := filepath.Join(bDir, sid, ".system_generated", "logs", "transcript_full.jsonl")
			writeTimedFile(t, leaf, []byte("{}\n"), brainLeafMod)
			touchTreeTimes(t, filepath.Join(bDir, sid), brainTopMod)
			if !brainLeafMod.Equal(brainTopMod) {
				if err := os.Chtimes(leaf, brainLeafMod, brainLeafMod); err != nil {
					t.Fatal(err)
				}
			}
		}
	}

	// Pass 1 at baseNow+2d: sess-old-idle has an old disk mtime but recent unarchived DB ref => protected,
	// while an unreferenced expired subagent session is cleaned immediately.
	seedSession(convDir, brainDir, "sess-old-idle", veryOld, veryOld, veryOld, veryOld)
	seedSession(convDir, brainDir, "sess-old-subagent", veryOld, veryOld, veryOld, veryOld)
	seedSession(convDir, brainDir, "sess-orphan-brain", time.Time{}, time.Time{}, veryOld, veryOld)
	seedSession(convDir2, brainDir2, "sess-second-profile-old", veryOld, veryOld, veryOld, veryOld)

	// Protected sessions for Pass 2 at futureNow (baseNow+20d):
	seedSession(convDir, brainDir, "sess-recent-subagent", futureRecent, futureRecent, futureRecent, futureRecent)
	seedSession(convDir, brainDir, "sess-old-db-fresh-wal", veryOld, futureRecent, veryOld, veryOld)
	seedSession(convDir, brainDir, "sess-old-top-fresh-leaf", veryOld, veryOld, veryOld, futureRecent)
	seedSession(convDir, brainDir, "sess-working-old", veryOld, veryOld, veryOld, veryOld)
	seedSession(convDir, brainDir, "sess-needs-reply-old", veryOld, veryOld, veryOld, veryOld)
	seedSession(convDir, brainDir, "sess-busy-slot-old", veryOld, veryOld, veryOld, veryOld)

	// Non-session files in antigravity-cli, other adapters, and simulated host ~/.gemini must be untouched.
	summaryDB := filepath.Join(cliDir, "conversation_summaries.db")
	tokenFile := filepath.Join(cliDir, "antigravity-oauth-token-unified")
	otherAdapterFile := filepath.Join(dataDir, "account-profiles", "codex", "default", "sessions", "old.jsonl")
	hostGeminiFile := filepath.Join(t.TempDir(), ".gemini", "antigravity-cli", "conversations", "host-old.db")
	for _, p := range []string{summaryDB, tokenFile, otherAdapterFile, hostGeminiFile} {
		writeTimedFile(t, p, []byte("keep"), veryOld)
	}

	// Pass 1: baseNow + 2d — unarchived recent DB session (sess-old-idle) must be protected despite old mtime.
	res1 := eng.CleanupStaleAntigravitySessionsAt(ctx, DefaultAntigravitySessionMaxAge, baseNow.Add(2*24*time.Hour))
	if res1.FailedCount != 0 || res1.RemovedSessions != 3 || res1.RemovedBrainDirs != 3 || res1.RemovedFiles != 6 {
		t.Fatalf("unexpected pass-1 GC counts: %+v", res1)
	}
	if _, err := os.Lstat(filepath.Join(convDir, "sess-old-idle.db")); err != nil {
		t.Fatalf("recent unarchived DB session should be protected in pass 1: %v", err)
	}

	// Pass 2: baseNow + 20d — now sess-old-idle is >14d stale in both DB and disk, so it is cleaned;
	// active/working/needs_reply/busy and disk-recent sessions remain intact.
	res2 := eng.CleanupStaleAntigravitySessionsAt(ctx, DefaultAntigravitySessionMaxAge, futureNow)
	if res2.FailedCount != 0 || res2.RemovedSessions != 1 || res2.RemovedBrainDirs != 1 || res2.RemovedFiles != 3 {
		t.Fatalf("unexpected pass-2 GC counts: %+v", res2)
	}

	for _, removed := range []string{
		filepath.Join(convDir, "sess-old-idle.db"),
		filepath.Join(convDir, "sess-old-idle.db-wal"),
		filepath.Join(convDir, "sess-old-idle.db-shm"),
		filepath.Join(brainDir, "sess-old-idle"),
		filepath.Join(convDir, "sess-old-subagent.db"),
		filepath.Join(brainDir, "sess-old-subagent"),
		filepath.Join(brainDir, "sess-orphan-brain"),
		filepath.Join(convDir2, "sess-second-profile-old.db"),
		filepath.Join(brainDir2, "sess-second-profile-old"),
	} {
		if _, err := os.Lstat(removed); !os.IsNotExist(err) {
			t.Errorf("expected expired artifact removed: %s (err=%v)", removed, err)
		}
	}

	for _, kept := range []string{
		filepath.Join(convDir, "sess-recent-subagent.db"),
		filepath.Join(brainDir, "sess-recent-subagent"),
		filepath.Join(convDir, "sess-old-db-fresh-wal.db"),
		filepath.Join(convDir, "sess-old-db-fresh-wal.db-wal"),
		filepath.Join(brainDir, "sess-old-db-fresh-wal"),
		filepath.Join(convDir, "sess-old-top-fresh-leaf.db"),
		filepath.Join(brainDir, "sess-old-top-fresh-leaf"),
		filepath.Join(convDir, "sess-working-old.db"),
		filepath.Join(convDir, "sess-needs-reply-old.db"),
		filepath.Join(convDir, "sess-busy-slot-old.db"),
		summaryDB, tokenFile, otherAdapterFile, hostGeminiFile, dbPath,
	} {
		if _, err := os.Lstat(kept); err != nil {
			t.Errorf("expected protected/unrelated path kept: %s (err=%v)", kept, err)
		}
	}

	// Verify clowder.db chat history & search remain completely intact after GC.
	searchRes, err := st.Search(ctx, store.SearchOptions{Query: "history-old-idle"})
	if err != nil || len(searchRes.Messages) != 1 || searchRes.Messages[0].TopicID != oldIdleTopic.ID {
		t.Fatalf("clowder.db history damaged after GC: res=%+v err=%v", searchRes, err)
	}
}

func TestCleanupStaleAntigravitySessions_ReadOnlySymlinksAndErrorIsolation(t *testing.T) {
	t.Parallel()
	eng, _, dataDir, _ := setupAntigravityGCTest(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	oldTime := now.Add(-20 * 24 * time.Hour)

	// External directory to verify symlink isolation.
	external := t.TempDir()
	sentinel := filepath.Join(external, "host-sentinel.txt")
	writeTimedFile(t, sentinel, []byte("untouched"), oldTime)

	// Profile 1: read-only Go-mod style files inside scratch + internal symlink to external + symlink brain entry.
	_, convDir1, brainDir1 := makeAgyProfileDirs(t, dataDir, "profile-a")
	writeTimedFile(t, filepath.Join(convDir1, "sess-ro.db"), []byte("db"), oldTime)
	roDir := filepath.Join(brainDir1, "sess-ro", "scratch", "gomod", "pkg@v1")
	roFile := filepath.Join(roDir, "mod.go")
	writeTimedFile(t, roFile, []byte("package mod"), oldTime)
	if err := procutil.LinkDir(external, filepath.Join(brainDir1, "sess-ro", "scratch", "ext-link")); err != nil {
		t.Fatalf("LinkDir inside brain: %v", err)
	}
	if err := procutil.LinkDir(external, filepath.Join(brainDir1, "sess-linked-dir")); err != nil {
		t.Fatalf("LinkDir top brain: %v", err)
	}
	touchTreeTimes(t, filepath.Join(brainDir1, "sess-ro"), oldTime)
	if err := os.Chmod(roFile, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(roDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(roDir, 0o755)
		_ = os.Chmod(roFile, 0o644)
	})

	// Profile 2: simulate one unremovable file without halting scan of Profile 3.
	_, convDir2, brainDir2 := makeAgyProfileDirs(t, dataDir, "profile-b-fail")
	lockedFile := filepath.Join(convDir2, "sess-locked.db")
	writeTimedFile(t, lockedFile, []byte("locked"), oldTime)
	writeTimedFile(t, filepath.Join(brainDir2, "sess-locked", "note.txt"), []byte("paired"), oldTime)
	touchTreeTimes(t, filepath.Join(brainDir2, "sess-locked"), oldTime)
	if goruntime.GOOS == "windows" {
		fh, err := os.Open(lockedFile)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = fh.Close() })
	} else {
		if err := os.Chmod(convDir2, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(convDir2, 0o755) })
	}

	// Profile 3: normal expired session after the failing profile.
	_, convDir3, brainDir3 := makeAgyProfileDirs(t, dataDir, "profile-c-ok")
	writeTimedFile(t, filepath.Join(convDir3, "sess-after-err.db"), []byte("db"), oldTime)
	writeTimedFile(t, filepath.Join(brainDir3, "sess-after-err", "note.txt"), []byte("old"), oldTime)
	touchTreeTimes(t, filepath.Join(brainDir3, "sess-after-err"), oldTime)

	res := eng.CleanupStaleAntigravitySessionsAt(ctx, DefaultAntigravitySessionMaxAge, now)
	if res.RemovedSessions != 2 {
		t.Fatalf("expected 2 clean sessions removed despite 1 failure, got %+v", res)
	}
	// Running as root on Unix ignores 0555; assert failure count and paired brain retention when non-root or Windows.
	if goruntime.GOOS == "windows" || os.Geteuid() != 0 {
		if res.FailedCount == 0 {
			t.Fatalf("expected locked file removal failure recorded, got %+v", res)
		}
		if _, err := os.Lstat(filepath.Join(brainDir2, "sess-locked")); err != nil {
			t.Errorf("expected paired brain dir retained when db removal failed: %v", err)
		}
	}

	for _, removed := range []string{
		filepath.Join(convDir1, "sess-ro.db"),
		filepath.Join(brainDir1, "sess-ro"),
		filepath.Join(convDir3, "sess-after-err.db"),
		filepath.Join(brainDir3, "sess-after-err"),
	} {
		if _, err := os.Lstat(removed); !os.IsNotExist(err) {
			t.Errorf("expected removed: %s (err=%v)", removed, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(brainDir1, "sess-linked-dir")); err != nil {
		t.Errorf("expected symlink brain entry untouched: %v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "untouched" {
		t.Fatalf("external symlink target damaged: err=%v body=%q", err, string(got))
	}
}
