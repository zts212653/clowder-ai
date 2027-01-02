package engine

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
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
		if !req.IsScratch || !procutil.SamePath(filepath.Dir(req.Cwd), procutil.ResolveParent(data)+".scratch") || req.Cwd != req.Env["CLOWDER_SCRATCH_DIR"] || strings.Contains(req.SystemPrompt, req.Cwd) {
			t.Errorf("unexpected free topic cwd or prompt: cwd=%q isScratch=%v", req.Cwd, req.IsScratch)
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

func TestScratchProjectTurn(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	data := filepath.Join(t.TempDir(), "test.db")
	var dir string
	eng, st := setupEngineWithSelf(t, func(eng *Engine, _ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		dir = req.Env["CLOWDER_SCRATCH_DIR"]
		if dir == "" || !slices.Contains(req.AdditionalDirs, dir) {
			t.Error("missing scratch grant")
			return
		}
		eng.CleanupTopicScratch(ctx, store.Topic{ID: filepath.Base(dir)})
		if err := os.WriteFile(filepath.Join(dir, "review.png"), nil, 0600); err != nil {
			t.Error(err)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})
	eng.SetCLIEnv("", "", data)
	p, err := st.EnsureProject(ctx, "project", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "test"}, []string{p.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude run"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if _, err = os.Stat(filepath.Join(dir, "review.png")); err != nil || !procutil.SamePath(dir, filepath.Join(procutil.ResolveParent(data)+".scratch", tp.ID)) {
		t.Fatal(dir, err)
	}
	if _, err = os.Stat(filepath.Join(data+".visuals", tp.ID)); !os.IsNotExist(err) {
		t.Fatal("empty visual dir survived", err)
	}
	if goruntime.GOOS == "windows" {
		projects := []store.Project{{Path: `E:\repos\example`}}
		a, b := ScratchRoots(`C:\a.db`, projects), ScratchRoots(`C:\b.db`, projects)
		if len(a) != 3 || a[0] == b[0] || filepath.Dir(a[0]) != `E:\.clowder-scratch` || filepath.Dir(a[1]) != `E:\repos\.clowder-scratch` {
			t.Fatal(a, b)
		}
	}
}

func TestScratchSweep(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	eng, st := setupTestEngine(t, nil)
	data := filepath.Join(t.TempDir(), "db")
	eng.SetCLIEnv("", "", data)
	makeDir := func(id string) string {
		dir, err := TopicScratchDir(data, "", id)
		if err != nil {
			t.Fatal(err)
		}
		return dir
	}
	topic := func(status store.TopicStatus) store.Topic {
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "test", Status: status}, nil)
		if err != nil {
			t.Fatal(err)
		}
		makeDir(tp.ID)
		return tp
	}
	idle, scheduled, working, waiting := topic(store.TopicIdle), topic(store.TopicIdle), topic(store.TopicWorking), topic(store.TopicNeedsReply)
	if _, err := st.CreateSchedule(ctx, store.Schedule{Name: "guard", CronExpr: "0 9 * * *", Prompt: "check", TopicMode: store.ScheduleTopicReuse, TopicID: scheduled.ID, Enabled: true}); err != nil {
		t.Fatal(err)
	}
	orphan, orphanShort, repo, personal, customTen := makeDir(uuid.NewString()), makeDir(store.NewTopicID()), makeDir(uuid.NewString()), makeDir("notes"), makeDir("my-project")
	if err := os.MkdirAll(filepath.Join(repo, "nested", ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	external := t.TempDir()
	sentinel := filepath.Join(external, "keep")
	if err := os.WriteFile(sentinel, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := procutil.LinkDir(external, filepath.Join(orphan, "nested")); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(data+".scratch", uuid.NewString())
	if err := procutil.LinkDir(external, link); err != nil {
		t.Fatal(err)
	}
	if _, err := TopicScratchDir(data, "", filepath.Base(link)); err == nil {
		t.Fatal("accepted linked scratch")
	}
	eng.CleanupStaleScratch(ctx, 72*time.Hour)
	for _, removed := range []string{orphan, orphanShort} {
		if _, err := os.Stat(removed); !os.IsNotExist(err) {
			t.Fatalf("orphan retained: %s", removed)
		}
	}
	for _, dir := range []string{repo, personal, customTen, link, sentinel, filepath.Join(data+".scratch", idle.ID)} {
		if _, err := os.Lstat(dir); err != nil {
			t.Fatal(err)
		}
	}
	eng.CleanupStaleScratch(ctx, time.Nanosecond)
	for _, tp := range []store.Topic{idle, scheduled, working, waiting} {
		if _, err := os.Stat(filepath.Join(data+".scratch", tp.ID)); os.IsNotExist(err) != (tp.ID == idle.ID) {
			t.Errorf("topic %s: %v", tp.ID, err)
		}
	}
}

func TestScratchLinkedAncestor(t *testing.T) {
	t.Parallel()
	eng, _ := setupTestEngine(t, nil)
	base := t.TempDir()
	realDir := t.TempDir()
	alias := filepath.Join(base, "home")
	if err := procutil.LinkDir(realDir, alias); err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(alias, "data.db")
	realData := filepath.Join(realDir, "data.db")
	var cross []store.Project
	if goruntime.GOOS == "windows" {
		cross = []store.Project{{Path: `E:\repos\example`}}
	}
	if !slices.Equal(ScratchRoots(data, cross), ScratchRoots(realData, cross)) {
		t.Fatalf("linked parent diverged ScratchRoots: alias=%v real=%v", ScratchRoots(data, cross), ScratchRoots(realData, cross))
	}
	eng.SetCLIEnv("", "", data)
	tp := store.Topic{ID: uuid.NewString()}
	dir, err := TopicScratchDir(data, "", tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	eng.CleanupTopicScratch(canceled, tp)
	if _, err = os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	eng.CleanupTopicScratch(t.Context(), tp)
	if _, err = os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("scratch survived", err)
	}
	outside := t.TempDir()
	linked := filepath.Join(base, "linked.db")
	if err := procutil.LinkDir(outside, linked+".scratch"); err != nil {
		t.Fatal(err)
	}
	if _, err = TopicScratchDir(linked, "", tp.ID); err == nil {
		t.Fatal("accepted linked root")
	}
	sentinel := filepath.Join(outside, tp.ID)
	if err := os.Mkdir(sentinel, 0700); err != nil {
		t.Fatal(err)
	}
	eng.SetCLIEnv("", "", linked)
	eng.CleanupTopicScratch(t.Context(), tp)
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatal(err)
	}
}
