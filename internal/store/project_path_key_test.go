package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func windowsPathKey(p string) string {
	return procutil.PathKeyForOS(p, "windows")
}

func TestEnsureProjectWindowsCaseVariantsAndConcurrency(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "win-case.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	st.pathKeyFn = windowsPathKey

	root := t.TempDir()
	dirUpper := filepath.Join(root, "Iso56", "Proj")
	dirLower := filepath.Join(root, "iso56", "proj")
	if err := os.MkdirAll(dirUpper, 0o755); err != nil {
		t.Fatalf("mkdir upper: %v", err)
	}
	if err := os.MkdirAll(dirLower, 0o755); err != nil {
		t.Fatalf("mkdir lower: %v", err)
	}
	dirSlash := filepath.ToSlash(dirUpper) + "/"
	dirDot := dirUpper + "."

	first, err := st.EnsureProject(ctx, "P1", dirUpper)
	if err != nil {
		t.Fatalf("EnsureProject first: %v", err)
	}
	second, err := st.EnsureProject(ctx, "P3", dirLower)
	if err != nil {
		t.Fatalf("EnsureProject lowercase variant: %v", err)
	}
	third, err := st.EnsureProject(ctx, "P4", dirSlash)
	if err != nil {
		t.Fatalf("EnsureProject slash variant: %v", err)
	}
	if runtime.GOOS == "windows" {
		fourth, err := st.EnsureProject(ctx, "P5", dirDot)
		if err != nil {
			t.Fatalf("EnsureProject trailing-dot variant: %v", err)
		}
		if fourth.ID != first.ID || fourth.Path != first.Path {
			t.Fatalf("expected trailing-dot variant to reuse %+v, got %+v", first, fourth)
		}
	}

	if second.ID != first.ID || third.ID != first.ID {
		t.Fatalf("expected all case variants to share ID %q, got second=%+v third=%+v", first.ID, second, third)
	}
	if second.Path != first.Path || third.Path != first.Path {
		t.Fatalf("expected canonical display path %q preserved, got second=%q third=%q", first.Path, second.Path, third.Path)
	}

	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	if len(projects) != 1 || projects[0].ID != first.ID {
		t.Fatalf("expected exactly 1 project row, got %+v", projects)
	}

	// Concurrent creation race across case/separator variants on a fresh path.
	raceUpper := filepath.Join(root, "Workspace", "RaceRepo")
	raceLower := filepath.Join(root, "workspace", "racerepo")
	if err := os.MkdirAll(raceUpper, 0o755); err != nil {
		t.Fatalf("mkdir race upper: %v", err)
	}
	if err := os.MkdirAll(raceLower, 0o755); err != nil {
		t.Fatalf("mkdir race lower: %v", err)
	}
	variants := []string{
		raceUpper,
		raceLower,
		filepath.ToSlash(raceUpper) + "/",
		filepath.Join(raceLower, "."),
	}
	const workers = 16
	start := make(chan struct{})
	results := make([]Project, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			results[i], errs[i] = st.EnsureProject(ctx, fmt.Sprintf("race-%d", i), variants[i%len(variants)])
		}()
	}
	close(start)
	wg.Wait()

	var raceID, racePath string
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d failed: %v", i, errs[i])
		}
		if raceID == "" {
			raceID = results[i].ID
			racePath = results[i].Path
		} else if results[i].ID != raceID || results[i].Path != racePath {
			t.Fatalf("worker %d diverged: got (%q, %q), want (%q, %q)", i, results[i].ID, results[i].Path, raceID, racePath)
		}
	}

	projects, err = st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects after race: %v", err)
	}
	if len(projects) != 2 {
		t.Fatalf("expected exactly 2 distinct projects total, got %d: %+v", len(projects), projects)
	}
}

func TestEnsureProjectNativeOSPathKeySemantics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "native-os.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	root := t.TempDir()
	base := filepath.Join(root, "MixedCaseProj")
	lower := filepath.Join(root, "mixedcaseproj")
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatalf("mkdir base: %v", err)
	}
	if err := os.MkdirAll(lower, 0o755); err != nil {
		t.Fatalf("mkdir lower: %v", err)
	}

	p1, err := st.EnsureProject(ctx, "P1", base)
	if err != nil {
		t.Fatalf("EnsureProject base: %v", err)
	}
	p2, err := st.EnsureProject(ctx, "P2", lower)
	if err != nil {
		t.Fatalf("EnsureProject lower: %v", err)
	}

	if runtime.GOOS == "windows" {
		if p2.ID != p1.ID {
			t.Fatalf("on Windows expected %q and %q to share project ID, got %q vs %q", base, lower, p1.ID, p2.ID)
		}
		if p2.Path != p1.Path {
			t.Fatalf("on Windows expected canonical path %q preserved, got %q", p1.Path, p2.Path)
		}
		all, err := st.ListProjects(ctx)
		if err != nil || len(all) != 1 {
			t.Fatalf("on Windows expected 1 project, got %+v err=%v", all, err)
		}
	} else {
		if base != lower && p2.ID == p1.ID {
			t.Fatalf("on %s expected case-distinct paths %q and %q to stay distinct", runtime.GOOS, base, lower)
		}
	}
}

func TestMigrateProjectPathKeysMergesLegacyDuplicates(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-dup.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	// Drop the new index to simulate a pre-migration database that already accumulated
	// Windows case-variant duplicate project rows with empty path_key.
	if _, err := st.db.ExecContext(ctx, `DROP INDEX IF EXISTS idx_projects_path_key`); err != nil {
		t.Fatalf("drop index: %v", err)
	}

	// Group 1: p-early (earlier created_at) vs p-late (later created_at).
	// Group 2: p-tie-a vs p-tie-b (identical created_at -> deterministic id ASC winner p-tie-a).
	seedProjects := []struct {
		id        string
		name      string
		path      string
		groups    string
		createdAt string
	}{
		{"p-late", "Late", `c:\work\demo`, `["Bugfix","Sprint"]`, "2026-01-02T00:00:00.000000000Z"},
		{"p-early", "Early", `C:\Work\Demo`, `["Sprint"]`, "2026-01-01T00:00:00.000000000Z"},
		{"p-tie-b", "TieB", `d:\repo\tie`, `["Extra"]`, "2026-01-03T00:00:00.000000000Z"},
		{"p-tie-a", "TieA", `D:\Repo\Tie`, `[]`, "2026-01-03T00:00:00.000000000Z"},
		{"p-other", "Other", `E:\Other`, `[]`, "2026-01-04T00:00:00.000000000Z"},
	}
	for _, p := range seedProjects {
		if _, err := st.db.ExecContext(ctx,
			`INSERT INTO projects (id, name, path, path_key, topic_groups_json, created_at) VALUES (?, ?, ?, '', ?, ?)`,
			p.id, p.name, p.path, p.groups, p.createdAt,
		); err != nil {
			t.Fatalf("seed project %s: %v", p.id, err)
		}
	}

	// Topic 1: bound to p-late (pos 0), p-other (pos 1), and p-early (pos 2).
	// After merge, p-early must absorb pos 0 (MIN(2, 0)) so it stays primary ahead of p-other,
	// with no duplicate binding.
	tBoth, err := st.CreateTopic(ctx, Topic{Title: "Bound Both"}, []string{"p-late", "p-other", "p-early"})
	if err != nil {
		t.Fatalf("create tBoth: %v", err)
	}
	// Topic 2: bound only to p-late with group_name="Bugfix".
	tDupOnly, err := st.CreateTopic(ctx, Topic{Title: "Bound Dup Only"}, []string{"p-late"})
	if err != nil {
		t.Fatalf("create tDupOnly: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE topics SET group_name = 'Bugfix' WHERE id = ?`, tDupOnly.ID); err != nil {
		t.Fatalf("set group_name: %v", err)
	}
	// Topic 3: bound to p-tie-b.
	tTie, err := st.CreateTopic(ctx, Topic{Title: "Bound Tie"}, []string{"p-tie-b"})
	if err != nil {
		t.Fatalf("create tTie: %v", err)
	}

	// Ingress source pointing at p-late must rebind to p-early.
	if _, err := st.CreateIngressSource(ctx, IngressSourceSecret{
		IngressSource: IngressSource{
			ID:               "hook-dup",
			Name:             "Hook Dup",
			DefaultProjectID: "p-late",
			DefaultMode:      EventModeWake,
			Enabled:          true,
		},
	}); err != nil {
		t.Fatalf("create ingress source: %v", err)
	}

	// Auto-group settings:
	// - p-late has auto-group enabled while p-early does not -> migrate setting to p-early.
	// - Both p-tie-a and p-tie-b have auto-group settings -> keep p-tie-a's setting, remove p-tie-b's.
	if err := st.SetAutoGroup(ctx, "p-late", AutoGroupConfig{Enabled: true, AgentID: "codex"}); err != nil {
		t.Fatalf("set auto group p-late: %v", err)
	}
	if err := st.SetAutoGroup(ctx, "p-tie-a", AutoGroupConfig{Enabled: true, AgentID: "claude"}); err != nil {
		t.Fatalf("set auto group p-tie-a: %v", err)
	}
	if err := st.SetAutoGroup(ctx, "p-tie-b", AutoGroupConfig{Enabled: true, AgentID: "codex"}); err != nil {
		t.Fatalf("set auto group p-tie-b: %v", err)
	}

	if runtime.GOOS == "windows" {
		// On real Windows, verify the full Open() migration path directly.
		_ = st.Close()
		st, err = Open(dbPath)
		if err != nil {
			t.Fatalf("re-open migrated store on Windows: %v", err)
		}
		defer st.Close()
	} else {
		st.pathKeyFn = windowsPathKey
		if err := st.migrateProjectPathKeys(ctx); err != nil {
			t.Fatalf("migrateProjectPathKeys: %v", err)
		}
	}

	// Verify surviving projects and backfilled path_key values.
	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	if len(projects) != 3 {
		t.Fatalf("expected 3 projects after merge, got %d: %+v", len(projects), projects)
	}
	byID := make(map[string]Project, len(projects))
	for _, p := range projects {
		byID[p.ID] = p
	}
	if _, ok := byID["p-late"]; ok {
		t.Fatalf("expected p-late to be deleted")
	}
	if _, ok := byID["p-tie-b"]; ok {
		t.Fatalf("expected p-tie-b to be deleted")
	}
	early, ok := byID["p-early"]
	if !ok {
		t.Fatalf("expected p-early to survive")
	}
	if !slices.Equal(early.TopicGroups, []string{"Sprint", "Bugfix"}) {
		t.Fatalf("expected merged topic groups [Sprint Bugfix], got %+v", early.TopicGroups)
	}
	tieA, ok := byID["p-tie-a"]
	if !ok {
		t.Fatalf("expected p-tie-a to survive tie-break")
	}
	if !slices.Equal(tieA.TopicGroups, []string{"Extra"}) {
		t.Fatalf("expected tie-a topic groups [Extra], got %+v", tieA.TopicGroups)
	}

	var storedKey string
	if err := st.db.QueryRowContext(ctx, `SELECT path_key FROM projects WHERE id = 'p-early'`).Scan(&storedKey); err != nil {
		t.Fatalf("query path_key: %v", err)
	}
	if storedKey != `c:\work\demo` {
		t.Fatalf("expected path_key %q, got %q", `c:\work\demo`, storedKey)
	}

	// Verify topic bindings and primary position preservation.
	gotBoth, err := st.GetTopic(ctx, tBoth.ID)
	if err != nil {
		t.Fatalf("get tBoth: %v", err)
	}
	if len(gotBoth.Projects) != 2 || gotBoth.Projects[0].ID != "p-early" || gotBoth.Projects[1].ID != "p-other" {
		t.Fatalf("expected tBoth projects [p-early, p-other], got %+v", gotBoth.Projects)
	}

	gotDupOnly, err := st.GetTopic(ctx, tDupOnly.ID)
	if err != nil {
		t.Fatalf("get tDupOnly: %v", err)
	}
	if len(gotDupOnly.Projects) != 1 || gotDupOnly.Projects[0].ID != "p-early" || gotDupOnly.GroupName != "Bugfix" {
		t.Fatalf("expected tDupOnly rebound to p-early with group Bugfix, got projects=%+v group=%q", gotDupOnly.Projects, gotDupOnly.GroupName)
	}

	gotTie, err := st.GetTopic(ctx, tTie.ID)
	if err != nil {
		t.Fatalf("get tTie: %v", err)
	}
	if len(gotTie.Projects) != 1 || gotTie.Projects[0].ID != "p-tie-a" {
		t.Fatalf("expected tTie rebound to p-tie-a, got %+v", gotTie.Projects)
	}

	// Verify ingress_sources rebound.
	src, err := st.GetIngressSource(ctx, "hook-dup")
	if err != nil {
		t.Fatalf("get ingress source: %v", err)
	}
	if src.DefaultProjectID != "p-early" {
		t.Fatalf("expected ingress default_project_id='p-early', got %q", src.DefaultProjectID)
	}

	// Verify auto-group settings migrated and stale keys removed.
	agEarly, err := st.GetAutoGroup(ctx, "p-early")
	if err != nil || !agEarly.Enabled || agEarly.AgentID != "codex" {
		t.Fatalf("expected p-early auto-group inherited from p-late, got %+v err=%v", agEarly, err)
	}
	agTieA, err := st.GetAutoGroup(ctx, "p-tie-a")
	if err != nil || !agTieA.Enabled || agTieA.AgentID != "claude" {
		t.Fatalf("expected p-tie-a auto-group preserved, got %+v err=%v", agTieA, err)
	}
	if stale, err := st.GetSetting(ctx, autoGroupPrefix+"p-late"); err != nil || stale != "" {
		t.Fatalf("expected stale p-late auto-group setting removed, got %q err=%v", stale, err)
	}
	if stale, err := st.GetSetting(ctx, autoGroupPrefix+"p-tie-b"); err != nil || stale != "" {
		t.Fatalf("expected stale p-tie-b auto-group setting removed, got %q err=%v", stale, err)
	}

	// Running migration again must be a clean idempotent no-op.
	if err := st.migrateProjectPathKeys(ctx); err != nil {
		t.Fatalf("second migrateProjectPathKeys: %v", err)
	}

	// Simulate a post-#234 database (unique index already exists) that still accumulated
	// Win32 trailing-dot duplicate rows with stale path_key values.
	if _, err := st.db.ExecContext(ctx,
		`INSERT INTO projects (id, name, path, path_key, topic_groups_json, created_at) VALUES ('p-dot-dup', 'DotDup', ?, ?, '["DotGroup"]', '2026-01-05T00:00:00.000000000Z')`,
		`C:\Work\Demo.`, `c:\work\demo.`,
	); err != nil {
		t.Fatalf("seed trailing-dot duplicate: %v", err)
	}
	tDot, err := st.CreateTopic(ctx, Topic{Title: "Bound Trailing Dot"}, []string{"p-dot-dup"})
	if err != nil {
		t.Fatalf("create tDot: %v", err)
	}
	if runtime.GOOS == "windows" {
		_ = st.Close()
		st, err = Open(dbPath)
		if err != nil {
			t.Fatalf("re-open trailing-dot migrated store: %v", err)
		}
		defer st.Close()
	} else {
		if err := st.migrateProjectPathKeys(ctx); err != nil {
			t.Fatalf("migrateProjectPathKeys trailing-dot: %v", err)
		}
	}
	projectsAfterDot, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects after dot merge: %v", err)
	}
	if len(projectsAfterDot) != 3 {
		t.Fatalf("expected 3 projects after trailing-dot merge, got %d: %+v", len(projectsAfterDot), projectsAfterDot)
	}
	gotDotTopic, err := st.GetTopic(ctx, tDot.ID)
	if err != nil {
		t.Fatalf("get tDot: %v", err)
	}
	if len(gotDotTopic.Projects) != 1 || gotDotTopic.Projects[0].ID != "p-early" {
		t.Fatalf("expected tDot rebound to p-early, got %+v", gotDotTopic.Projects)
	}
}

func TestProjectPathKeyHotHandoverCompat(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "handover.db")

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	// Simulate an older draining binary inserting multiple rows without the path_key column
	// (defaulting path_key to ''). The partial unique index must allow these writes.
	dirA := filepath.Join(t.TempDir(), "LegacyA")
	dirB := filepath.Join(t.TempDir(), "LegacyB")
	if err := os.MkdirAll(dirA, 0o755); err != nil {
		t.Fatalf("mkdir dirA: %v", err)
	}
	if err := os.MkdirAll(dirB, 0o755); err != nil {
		t.Fatalf("mkdir dirB: %v", err)
	}
	ts := "2026-02-01T00:00:00.000000000Z"
	if _, err := st.db.ExecContext(ctx, `INSERT INTO projects (id, name, path, created_at) VALUES ('old-a', 'A', ?, ?)`, dirA, ts); err != nil {
		t.Fatalf("legacy insert A failed: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `INSERT INTO projects (id, name, path, created_at) VALUES ('old-b', 'B', ?, ?)`, dirB, ts); err != nil {
		t.Fatalf("legacy insert B failed: %v", err)
	}

	// New binary EnsureProject must resolve the unbackfilled row rather than hitting UNIQUE(path)
	// or creating a duplicate when ValidateProjectPath normalizes dirA (e.g., Windows 8.3 -> long).
	gotA, err := st.EnsureProject(ctx, "A2", dirA)
	if err != nil {
		t.Fatalf("EnsureProject on unbackfilled row: %v", err)
	}
	if gotA.ID != "old-a" {
		t.Fatalf("expected EnsureProject to reuse old-a, got %+v", gotA)
	}
	if projects, err := st.ListProjects(ctx); err != nil || len(projects) != 2 {
		t.Fatalf("expected 2 projects (no duplicate created), got %+v err=%v", projects, err)
	}

	// Verify hot-handover canonical fallback for case/slash/trailing-dot variants on unbackfilled rows.
	dirC := filepath.Join(t.TempDir(), "LegacyVariantC")
	if err := os.MkdirAll(dirC, 0o755); err != nil {
		t.Fatalf("mkdir dirC: %v", err)
	}
	stVar, err := Open(filepath.Join(t.TempDir(), "handover-variants.db"))
	if err != nil {
		t.Fatalf("open variant store: %v", err)
	}
	defer stVar.Close()
	if runtime.GOOS != "windows" {
		stVar.pathKeyFn = windowsPathKey
	}
	legacyVariantPath := strings.ToLower(filepath.ToSlash(dirC)) + "./"
	if _, err := stVar.db.ExecContext(ctx, `INSERT INTO projects (id, name, path, created_at) VALUES ('old-c', 'C', ?, ?)`, legacyVariantPath, ts); err != nil {
		t.Fatalf("legacy insert C failed: %v", err)
	}
	gotC, err := stVar.EnsureProject(ctx, "C2", dirC)
	if err != nil {
		t.Fatalf("EnsureProject on legacy variant row: %v", err)
	}
	if gotC.ID != "old-c" {
		t.Fatalf("expected EnsureProject to reuse legacy variant row old-c, got %+v", gotC)
	}
	tpC, err := stVar.CreateTopic(ctx, Topic{Title: "HotHandoverSearchHit"}, []string{gotC.ID})
	if err != nil {
		t.Fatalf("CreateTopic old-c: %v", err)
	}
	searchRes, err := stVar.Search(ctx, SearchOptions{Query: "HotHandoverSearchHit", ProjectPath: dirC})
	if err != nil {
		t.Fatalf("Search on legacy variant row: %v", err)
	}
	if len(searchRes.Topics) != 1 || searchRes.Topics[0].TopicID != tpC.ID {
		t.Fatalf("expected Search to hit topic on unbackfilled legacy row, got %+v", searchRes.Topics)
	}
	_ = st.Close()

	// Next restart backfills path_key cleanly.
	st2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("re-open store: %v", err)
	}
	defer st2.Close()

	var keyA, keyB string
	if err := st2.db.QueryRowContext(ctx, `SELECT path_key FROM projects WHERE id = 'old-a'`).Scan(&keyA); err != nil {
		t.Fatalf("query keyA: %v", err)
	}
	if err := st2.db.QueryRowContext(ctx, `SELECT path_key FROM projects WHERE id = 'old-b'`).Scan(&keyB); err != nil {
		t.Fatalf("query keyB: %v", err)
	}
	wantKeyA := procutil.CanonicalPathKey(dirA)
	wantKeyB := procutil.CanonicalPathKey(dirB)
	if keyA != wantKeyA || keyB != wantKeyB {
		t.Fatalf("expected backfilled path keys (%q, %q), got (%q, %q)", wantKeyA, wantKeyB, keyA, keyB)
	}
}

func TestSearchProjectPathUsesPathKey(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "search-pathkey.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	if runtime.GOOS != "windows" {
		st.pathKeyFn = windowsPathKey
	}

	root := t.TempDir()
	projDir := filepath.Join(root, "SearchCase", "Repo")
	otherDir := filepath.Join(root, "Other", "Repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir projDir: %v", err)
	}
	if err := os.MkdirAll(otherDir, 0o755); err != nil {
		t.Fatalf("mkdir otherDir: %v", err)
	}

	proj, err := st.EnsureProject(ctx, "SearchProj", projDir)
	if err != nil {
		t.Fatalf("EnsureProject: %v", err)
	}
	other, err := st.EnsureProject(ctx, "OtherProj", otherDir)
	if err != nil {
		t.Fatalf("EnsureProject other: %v", err)
	}

	tp, err := st.CreateTopic(ctx, Topic{Title: "PathKey 标题命中"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderUser,
		SenderName: "User",
		Content:    "PathKey 唯一消息正文 token_alpha_234",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}

	// Search with lowercase + forward-slash + trailing-slash path variant must hit both topic and message.
	res, err := st.Search(ctx, SearchOptions{
		Query:       "PathKey",
		ProjectPath: strings.ToLower(filepath.ToSlash(projDir)) + "/",
	})
	if err != nil {
		t.Fatalf("Search variant path: %v", err)
	}
	if len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID {
		t.Fatalf("expected 1 topic hit, got %+v", res.Topics)
	}
	if len(res.Messages) != 1 || res.Messages[0].TopicID != tp.ID {
		t.Fatalf("expected 1 message hit, got %+v", res.Messages)
	}

	// Unrelated project path must return 0 hits.
	miss, err := st.Search(ctx, SearchOptions{
		Query:       "PathKey",
		ProjectPath: strings.ToLower(other.Path),
	})
	if err != nil {
		t.Fatalf("Search other path: %v", err)
	}
	if len(miss.Topics) != 0 || len(miss.Messages) != 0 {
		t.Fatalf("expected 0 hits for other project, got %+v", miss)
	}
}
