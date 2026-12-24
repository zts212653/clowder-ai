//go:build windows

package store

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func windowsShortPathForStoreTest(p string) (string, bool) {
	src, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return "", false
	}
	buf := make([]uint16, len(p)+128)
	for {
		n, err := windows.GetShortPathName(src, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return "", false
		}
		if n < uint32(len(buf)) {
			return windows.UTF16ToString(buf[:n]), true
		}
		buf = make([]uint16, n+1)
	}
}

func TestEnsureProjectWindowsAliasesAndMigration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	root := t.TempDir()
	projDir := filepath.Join(root, "LongProjectName238", "Proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	canonProj, err := procutil.EvalPath(projDir)
	if err != nil {
		t.Fatalf("EvalPath(projDir): %v", err)
	}

	junctionDir := filepath.Join(root, "ProjJunction")
	if err := procutil.CreateWindowsJunction(projDir, junctionDir); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	// Junction pointing to a drive root must still be rejected by ValidateProjectPath.
	vol := filepath.VolumeName(root)
	if vol != "" {
		rootJunction := filepath.Join(root, "DriveRootJunction")
		if err := procutil.CreateWindowsJunction(vol+`\`, rootJunction); err == nil {
			if _, vErr := ValidateProjectPath(rootJunction); !errors.Is(vErr, ErrInvalidProjectPath) {
				t.Fatalf("ValidateProjectPath(drive-root junction) err=%v, want ErrInvalidProjectPath", vErr)
			}
		}
	}

	st, err := Open(filepath.Join(t.TempDir(), "win-aliases.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	variants := []string{
		projDir + ".",
		projDir + "...",
		projDir,
		strings.ToLower(projDir),
		strings.ReplaceAll(projDir, `\`, "/") + "/",
		junctionDir,
	}
	if shortDir, ok := windowsShortPathForStoreTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		variants = append([]string{shortDir}, variants...)
	}

	first, err := st.EnsureProject(ctx, "AliasProj", variants[0])
	if err != nil {
		t.Fatalf("EnsureProject(%q): %v", variants[0], err)
	}
	if first.Path != canonProj {
		t.Fatalf("first.Path = %q, want canonical %q", first.Path, canonProj)
	}
	for _, v := range variants[1:] {
		got, err := st.EnsureProject(ctx, "OtherName", v)
		if err != nil {
			t.Fatalf("EnsureProject(%q): %v", v, err)
		}
		if got.ID != first.ID || got.Path != canonProj {
			t.Fatalf("variant %q diverged: got (%q, %q), want (%q, %q)", v, got.ID, got.Path, first.ID, canonProj)
		}
	}
	all, err := st.ListProjects(ctx)
	if err != nil || len(all) != 1 {
		t.Fatalf("expected 1 project after all Windows alias registrations, got %+v err=%v", all, err)
	}

	// Real-filesystem legacy DB migration: duplicate rows with trailing-dot, junction, and 8.3 short path.
	dbPath := filepath.Join(t.TempDir(), "legacy-win-aliases.db")
	stMig, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open mig store: %v", err)
	}

	migRows := []struct {
		id        string
		path      string
		pathKey   string
		createdAt string
	}{
		{"p-dot", canonProj + ".", strings.ToLower(canonProj + "."), "2026-01-01T00:00:00.000000000Z"},
		{"p-canon", canonProj, strings.ToLower(canonProj), "2026-01-02T00:00:00.000000000Z"},
		{"p-junc", junctionDir, strings.ToLower(junctionDir), "2026-01-03T00:00:00.000000000Z"},
	}
	if shortDir, ok := windowsShortPathForStoreTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		migRows = append(migRows, struct {
			id        string
			path      string
			pathKey   string
			createdAt string
		}{"p-short", shortDir, strings.ToLower(shortDir), "2026-01-04T00:00:00.000000000Z"})
	}
	for _, r := range migRows {
		if _, err := stMig.db.ExecContext(ctx,
			`INSERT INTO projects (id, name, path, path_key, topic_groups_json, created_at) VALUES (?, ?, ?, ?, '[]', ?)`,
			r.id, r.id, r.path, r.pathKey, r.createdAt,
		); err != nil {
			t.Fatalf("seed %s: %v", r.id, err)
		}
	}
	tp, err := stMig.CreateTopic(ctx, Topic{Title: "Legacy Alias Topic"}, []string{"p-junc"})
	if err != nil {
		t.Fatalf("CreateTopic: %v", err)
	}
	if err := stMig.SetAutoGroup(ctx, "p-canon", AutoGroupConfig{Enabled: true, AgentID: "codex"}); err != nil {
		t.Fatalf("SetAutoGroup: %v", err)
	}
	_ = stMig.Close()

	stAfter, err := Open(dbPath)
	if err != nil {
		t.Fatalf("re-open migrated store: %v", err)
	}
	defer stAfter.Close()

	projects, err := stAfter.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects after migration: %v", err)
	}
	if len(projects) != 1 || projects[0].ID != "p-dot" || projects[0].Path != canonProj {
		t.Fatalf("expected 1 canonical merged project p-dot -> %q, got %+v", canonProj, projects)
	}
	gotTopic, err := stAfter.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if len(gotTopic.Projects) != 1 || gotTopic.Projects[0].ID != "p-dot" {
		t.Fatalf("expected topic rebound to p-dot, got %+v", gotTopic.Projects)
	}
	ag, err := stAfter.GetAutoGroup(ctx, "p-dot")
	if err != nil || !ag.Enabled || ag.AgentID != "codex" {
		t.Fatalf("expected auto-group preserved on survivor p-dot, got %+v err=%v", ag, err)
	}
}

func TestEnsureProjectHotHandoverLegacyAliasesWindows(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	root := t.TempDir()
	projDir := filepath.Join(root, "LongHotHandoverProject", "Repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	canonProj, err := procutil.EvalPath(projDir)
	if err != nil {
		t.Fatalf("EvalPath(projDir): %v", err)
	}
	junctionDir := filepath.Join(root, "HotHandoverJunction")
	if err := procutil.CreateWindowsJunction(projDir, junctionDir); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	cases := []struct {
		name       string
		legacyPath string
	}{
		{"trailing_dot", canonProj + "."},
		{"lower_slash", strings.ToLower(strings.ReplaceAll(canonProj, `\`, "/"))},
		{"junction", junctionDir},
	}
	if shortDir, ok := windowsShortPathForStoreTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		cases = append(cases, struct {
			name       string
			legacyPath string
		}{"short_8dot3", shortDir})
	}

	ts := "2026-02-01T00:00:00.000000000Z"
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			st, err := Open(filepath.Join(t.TempDir(), "handover-win.db"))
			if err != nil {
				t.Fatalf("open store: %v", err)
			}
			defer st.Close()

			if _, err := st.db.ExecContext(ctx,
				`INSERT INTO projects (id, name, path, created_at) VALUES ('legacy-1', 'Legacy', ?, ?)`,
				tc.legacyPath, ts,
			); err != nil {
				t.Fatalf("insert legacy row (%q): %v", tc.legacyPath, err)
			}

			got, err := st.EnsureProject(ctx, "NewName", canonProj)
			if err != nil {
				t.Fatalf("EnsureProject(%q): %v", canonProj, err)
			}
			if got.ID != "legacy-1" {
				t.Fatalf("expected EnsureProject to reuse legacy-1 (%q), got %+v", tc.legacyPath, got)
			}
			all, err := st.ListProjects(ctx)
			if err != nil || len(all) != 1 {
				t.Fatalf("expected 1 project without duplicate, got %+v err=%v", all, err)
			}

			tp, err := st.CreateTopic(ctx, Topic{Title: "WinHandoverHit-" + tc.name}, []string{"legacy-1"})
			if err != nil {
				t.Fatalf("CreateTopic: %v", err)
			}
			res, err := st.Search(ctx, SearchOptions{
				Query:       "WinHandoverHit-" + tc.name,
				ProjectPath: canonProj,
			})
			if err != nil {
				t.Fatalf("Search: %v", err)
			}
			if len(res.Topics) != 1 || res.Topics[0].TopicID != tp.ID {
				t.Fatalf("expected Search hit for legacy alias %q, got %+v", tc.legacyPath, res.Topics)
			}
		})
	}
}
