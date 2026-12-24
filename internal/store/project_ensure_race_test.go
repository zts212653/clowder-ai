package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestEnsureProjectConcurrentSamePath(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	targetDir := filepath.Join(t.TempDir(), "shared-repo")
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		t.Fatal(err)
	}

	const workers = 16
	variants := []string{
		targetDir,
		targetDir + string(filepath.Separator),
		filepath.Join(targetDir, "."),
		" " + targetDir + " ",
	}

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
			results[i], errs[i] = st.EnsureProject(ctx, fmt.Sprintf("repo-%d", i), variants[i%len(variants)])
		}()
	}
	close(start)
	wg.Wait()

	wantPath := procutil.CanonicalPath(targetDir)
	var firstID string
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d EnsureProject failed: %v", i, errs[i])
		}
		if results[i].ID == "" || results[i].Path != wantPath {
			t.Fatalf("worker %d unexpected project: %+v", i, results[i])
		}
		if firstID == "" {
			firstID = results[i].ID
		} else if results[i].ID != firstID {
			t.Fatalf("worker %d got project ID %q, want %q", i, results[i].ID, firstID)
		}
	}

	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != firstID || projects[0].Path != wantPath {
		t.Fatalf("expected exactly 1 project row for %q, got %+v", wantPath, projects)
	}
}

func TestEnsureProjectInvalidPath(t *testing.T) {
	t.Parallel()
	st, err := Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := t.TempDir()
	missingDir := filepath.Join(base, "does-not-exist")
	regularFile := filepath.Join(base, "plain-file.txt")
	if err := os.WriteFile(regularFile, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	rootPath := "/"
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(base)
		if vol == "" {
			vol = "C:"
		}
		rootPath = vol + `\`
	}

	cases := []string{
		"", "   ", ".", "./", "..",
		"relproj",
		"../outside",
		`..\outside`,
		"a/b",
		"~/repo",
		"C:foo",
		"C:",
		rootPath,
		"/",
		missingDir,
		regularFile,
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`/??/C:/Windows`,
		`file://192.0.2.1/share`,
		`file:////192.0.2.1/share`,
		`file:///\\192.0.2.1\share`,
	}
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(base)
		if vol == "" {
			vol = "C:"
		}
		cases = append(cases, vol+"/", vol+`\.`, `\only-slash`)
	} else {
		cases = append(cases, "/.", "/tmp/..")
	}

	for _, raw := range cases {
		if _, err := st.EnsureProject(context.Background(), "bad", raw); !errors.Is(err, ErrInvalidProjectPath) {
			t.Fatalf("EnsureProject(%q) err=%v want ErrInvalidProjectPath", raw, err)
		}
	}
	projects, err := st.ListProjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 stored projects after rejecting invalid paths, got %+v", projects)
	}

	// Valid existing absolute directory with redundant segments must normalize cleanly.
	validDir := filepath.Join(base, "real-project")
	if err := os.MkdirAll(validDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dirtyValid := "  " + filepath.Join(validDir, ".") + string(filepath.Separator) + "  "
	proj, err := st.EnsureProject(context.Background(), "good", dirtyValid)
	if err != nil {
		t.Fatalf("EnsureProject(%q) unexpected error: %v", dirtyValid, err)
	}
	want := procutil.CanonicalPath(validDir)
	if proj.Path != want {
		t.Fatalf("EnsureProject normalized path=%q, want %q", proj.Path, want)
	}
}
