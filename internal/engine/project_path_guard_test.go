package engine

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestExecuteRejectsLegacyInvalidProjectPathsWithoutRunningAgent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-invalid-projects.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:        "claude",
		Name:      "Claude",
		Adapter:   "mock",
		Model:     "mock-1",
		Available: true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}

	rootPath := "/"
	if goruntime.GOOS == "windows" {
		vol := filepath.VolumeName(dbPath)
		if vol == "" {
			vol = "C:"
		}
		rootPath = vol + `\`
	}
	deletedDir := filepath.Join(t.TempDir(), "deleted-after-register")

	// Seed legacy invalid project rows directly in SQLite (simulating pre-#236 database).
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw db: %v", err)
	}
	defer rawDB.Close()

	legacyRows := []struct {
		id   string
		name string
		path string
	}{
		{"legacy-rel", "Rel", "relproj"},
		{"legacy-root", "Root", rootPath},
		{"legacy-gone", "Gone", deletedDir},
	}
	for _, r := range legacyRows {
		if _, err := rawDB.ExecContext(ctx,
			`INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00.000000000Z')`,
			r.id, r.name, r.path,
		); err != nil {
			t.Fatalf("seed legacy project %s: %v", r.id, err)
		}
	}

	// Re-opening a database containing legacy invalid rows must succeed (no migration failure).
	st.Close()
	st, err = store.Open(dbPath)
	if err != nil {
		t.Fatalf("reopen store with legacy invalid project rows: %v", err)
	}
	defer st.Close()

	var runCalls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		runCalls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "should not run"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	for _, r := range legacyRows {
		t.Run(r.id, func(t *testing.T) {
			tp, err := st.CreateTopic(ctx, store.Topic{Title: "Legacy " + r.id}, []string{r.id})
			if err != nil {
				t.Fatalf("create topic: %v", err)
			}
			if _, err := eng.PostUserMessage(ctx, PostInput{
				TopicID: tp.ID,
				Content: "@claude check cwd",
			}); err != nil {
				t.Fatalf("post message: %v", err)
			}
			eng.Wait()

			if got := runCalls.Load(); got != 0 {
				t.Fatalf("runner must not be invoked for legacy invalid project %q, got %d calls", r.path, got)
			}
			updated, err := st.GetTopic(ctx, tp.ID)
			if err != nil {
				t.Fatalf("get topic: %v", err)
			}
			if updated.Status != store.TopicError {
				t.Fatalf("topic status=%q want %q", updated.Status, store.TopicError)
			}
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil {
				t.Fatalf("list messages: %v", err)
			}
			if len(msgs) < 2 {
				t.Fatalf("expected error reply message, got %+v", msgs)
			}
			last := msgs[len(msgs)-1]
			if last.Status != store.StatusError || !strings.Contains(last.ErrorText, "项目工作目录无效") {
				t.Fatalf("expected cwd validation error message, got status=%q errorText=%q", last.Status, last.ErrorText)
			}
			if !strings.Contains(updated.StatusNote, "工作目录校验失败") {
				t.Fatalf("expected topic statusNote to mention 工作目录校验失败, got %q", updated.StatusNote)
			}
		})
	}

	// Valid primary project + legacy invalid additional project must run with valid primary cwd
	// and omit the invalid additional directory.
	validDir := filepath.Join(t.TempDir(), "valid-primary")
	if err := os.MkdirAll(validDir, 0o755); err != nil {
		t.Fatalf("mkdir validDir: %v", err)
	}
	validProj, err := st.EnsureProject(ctx, "Valid", validDir)
	if err != nil {
		t.Fatalf("ensure valid project: %v", err)
	}
	var gotReq runtime.RunRequest
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		runCalls.Add(1)
		gotReq = req
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	tpMixed, err := st.CreateTopic(ctx, store.Topic{Title: "Mixed Projects"}, []string{validProj.ID, "legacy-rel", "legacy-root"})
	if err != nil {
		t.Fatalf("create mixed topic: %v", err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tpMixed.ID, Content: "@claude run"}); err != nil {
		t.Fatalf("post mixed message: %v", err)
	}
	eng.Wait()

	if runCalls.Load() != 1 {
		t.Fatalf("expected 1 runner call for valid primary project, got %d", runCalls.Load())
	}
	if gotReq.Cwd != validProj.Path {
		t.Fatalf("runner cwd=%q want %q", gotReq.Cwd, validProj.Path)
	}
	for _, add := range gotReq.AdditionalDirs {
		if add == "relproj" || add == rootPath {
			t.Fatalf("legacy invalid additional dir %q leaked into AdditionalDirs=%+v", add, gotReq.AdditionalDirs)
		}
	}
}

func TestFreeTopicWorkingDirectory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	data := filepath.Join(t.TempDir(), "test.db")
	var calls int
	eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls++
		if req.Cwd != data+".scratch" || strings.Contains(req.SystemPrompt, req.Cwd) {
			t.Errorf("unexpected free topic cwd or prompt: %q", req.Cwd)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("", "", data)
	post := func() {
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "Free"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude run"}); err != nil {
			t.Fatal(err)
		}
		eng.Wait()
	}
	post()
	if err := os.Remove(data + ".scratch"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(data+".scratch", nil, 0600); err != nil {
		t.Fatal(err)
	}
	post()
	if calls != 1 {
		t.Fatalf("ran %d times", calls)
	}
}

func TestValidateScheduleProjectPathsRejectsRelativeAndRoot(t *testing.T) {
	t.Parallel()
	rootPath := "/"
	if goruntime.GOOS == "windows" {
		vol := filepath.VolumeName(t.TempDir())
		if vol == "" {
			vol = "C:"
		}
		rootPath = vol + `\`
	}
	for _, bad := range []string{"relproj", "../outside", "C:foo", rootPath} {
		if _, err := ValidateScheduleProjectPaths([]string{bad}); err == nil {
			t.Fatalf("ValidateScheduleProjectPaths(%q) expected error, got nil", bad)
		}
	}
}

func TestIngestEventRejectsRelativeProjectPathWithoutSilentAbs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	eng, _ := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	_, err := eng.IngestEvent(ctx, EventInput{
		SourceID:    "local",
		Local:       true,
		Title:       "Relative Event",
		Body:        "test",
		ProjectPath: "relproj",
	})
	if !errors.Is(err, store.ErrInvalidProjectPath) {
		t.Fatalf("IngestEvent with relative ProjectPath err=%v want ErrInvalidProjectPath", err)
	}
}
