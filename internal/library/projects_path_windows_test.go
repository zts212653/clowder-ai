//go:build windows

package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func windowsShortPathForLibraryTest(p string) (string, bool) {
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

func TestLibraryProjectWindowsAliasesDedupeAndRemove(t *testing.T) {
	t.Parallel()

	homeDir := t.TempDir()
	libDir := filepath.Join(homeDir, ".clowder-l", "library")
	projDir := filepath.Join(homeDir, "LongLibraryProject238")
	if err := os.MkdirAll(filepath.Join(projDir, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(homeDir, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	canonProj, err := procutil.EvalPath(projDir)
	if err != nil {
		t.Fatalf("EvalPath(projDir): %v", err)
	}
	junctionDir := filepath.Join(homeDir, "ProjJunction")
	if err := procutil.CreateWindowsJunction(projDir, junctionDir); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	mgr := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})

	if _, _, err := mgr.AddProject(projDir + "."); err != nil {
		t.Fatalf("AddProject trailing dot: %v", err)
	}
	if _, _, err := mgr.AddProject(junctionDir); err != nil {
		t.Fatalf("AddProject junction: %v", err)
	}
	if shortDir, ok := windowsShortPathForLibraryTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		if _, _, err := mgr.AddProject(shortDir); err != nil {
			t.Fatalf("AddProject 8.3 short: %v", err)
		}
	}

	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 1 || view.Projects[0].Dir != canonProj {
		t.Fatalf("expected 1 canonical project %q, got %+v", canonProj, view.Projects)
	}

	if _, err := mgr.RemoveProject(junctionDir); err != nil {
		t.Fatalf("RemoveProject via junction alias: %v", err)
	}
	view, err = mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Projects) != 0 {
		t.Fatalf("expected 0 projects after removal via junction, got %+v", view.Projects)
	}

	// Verify disk load deduplicates trailing-dot, junction, and 8.3 short entries.
	rawProjects := []*Project{
		{Dir: canonProj, Instr: "Main", InstrAgents: []string{"claude"}},
		{Dir: canonProj + ".", InstrAgents: []string{"codex"}},
		{Dir: junctionDir, Skills: map[string][]string{"demo": {"claude"}}},
	}
	if shortDir, ok := windowsShortPathForLibraryTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		rawProjects = append(rawProjects, &Project{Dir: shortDir, Servers: map[string][]string{"mcp1": {"claude"}}})
	}
	b, err := json.MarshalIndent(Library{Version: 1, Projects: rawProjects}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr2 := NewManager(libDir, Options{HomeDir: homeDir, DisablePATH: true})
	view2, err := mgr2.View()
	if err != nil {
		t.Fatal(err)
	}
	if len(view2.Projects) != 1 {
		t.Fatalf("expected disk load to dedupe Windows aliases to 1 project, got %d: %+v", len(view2.Projects), view2.Projects)
	}
}
