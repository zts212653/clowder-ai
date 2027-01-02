package engine

import (
	"encoding/json"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestExtractPathsFromToolInput(t *testing.T) {
	t.Parallel()
	root := "/Users/dev/repos"
	if goruntime.GOOS == "windows" {
		root = `C:\Users\dev\repos`
	}
	cwd := filepath.Join(root, "clowder-ai")
	wtApp := filepath.Join(root, "clowder-ai-wt1", "web", "src", "App.tsx")
	wtQuoted := filepath.Join(root, "clowder-ai-quoted")

	jsonRaw := func(m map[string]string) string {
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}

	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "json file_path",
			raw:  jsonRaw(map[string]string{"file_path": wtApp}),
			want: wtApp,
		},
		{
			name: "shell cd relative sibling",
			raw:  `{"command":"cd ../clowder-ai-browser && go test ./..."}`,
			want: filepath.Join(root, "clowder-ai-browser"),
		},
		{
			name: "shell git worktree add with -b",
			raw:  `{"command":"git worktree add -b feat/ui ../clowder-ai-ui v2"}`,
			want: filepath.Join(root, "clowder-ai-ui"),
		},
		{
			name: "shell git -C quoted path",
			raw:  jsonRaw(map[string]string{"command": `git -C "` + wtQuoted + `" status`}),
			want: wtQuoted,
		},
		{
			name: "plain non-json command",
			raw:  `cd ../clowder-ai-plain && npm run build`,
			want: filepath.Join(root, "clowder-ai-plain"),
		},
	}
	if goruntime.GOOS == "windows" {
		cases = append(cases, struct {
			name string
			raw  string
			want string
		}{
			name: "windows backslash relative sibling",
			raw:  `{"command":"cd ..\\clowder-ai-win && go test ./..."}`,
			want: filepath.Join(root, "clowder-ai-win"),
		})
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := extractPathsFromToolInput(tc.raw, cwd)
			found := false
			for _, p := range got {
				if p == tc.want {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected %q in %v", tc.want, got)
			}
		})
	}
}

func TestCreatedWorktreesNeedARealCommand(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cwd, wt := filepath.Join(root, "repo"), filepath.Join(root, "wt")
	nested := filepath.Join(cwd, ".worktrees", "x")
	for cmd, want := range map[string]string{
		`git worktree add ../wt -b fix/x main`:                                      wt,
		`git fetch -q; git worktree add --detach ../wt`:                             wt,
		`git worktree add -f -b fix/x "../wt" main`:                                 wt,
		`/bin/zsh -lc 'git worktree add ../wt'`:                                     wt,
		`git worktree add ./.worktrees/x x`:                                         nested,
		`git worktree add .worktrees/x x`:                                           nested,
		`git -C ../other worktree add wt`:                                           filepath.Join(root, "other", "wt"),
		`git -C "` + filepath.Join(root, "b", "repo") + `" worktree add ../wt -b x`: filepath.Join(root, "b", "wt"),
		`echo 'git worktree add ../wt'`:                                             "",
		`grep -rn "git worktree add ../wt" docs`:                                    "",
		`git worktree remove ../wt`:                                                 "",
	} {
		raw, _ := json.Marshal(map[string]string{"command": cmd})
		paths, created := extractPathsFromToolInput(string(raw), cwd)
		if got := strings.Join(created, ","); got != want {
			t.Errorf("%s: created %q, want %q", cmd, got, want)
		}
		// What a turn created must also count as touched, or cleanup could remove it mid-turn.
		if want != "" && !slices.Contains(paths, want) {
			t.Errorf("%s: %q missing from touched paths %v", cmd, want, paths)
		}
	}
}

func TestExtractPathsSkipsURLsAndUNCPaths(t *testing.T) {
	t.Parallel()
	cwd := "/Users/dev/repos/clowder-ai"
	if goruntime.GOOS == "windows" {
		cwd = `C:\Users\dev\repos\clowder-ai`
	}
	sample := `curl https://git.example.com/org/sample-repo ` +
		`git clone ssh://git@git.example.com:2222/group/repo.git ` +
		`//go:build windows ` +
		`\\unreachable.invalid\share\file.txt ` +
		`file:///C:/Users/dev/repos/clowder-ai/README.md`

	got := extractPathsFromCommand(sample, cwd)
	for _, p := range got {
		if procutil.IsUNCOrDevicePath(p) {
			t.Fatalf("unexpected UNC/network path extracted: %q (all=%v)", p, got)
		}
	}
	if p := resolveCandidatePath(`\\server\share\repo`, cwd); p != "" {
		t.Fatalf("expected UNC backslash path to be rejected, got %q", p)
	}
	if p := resolveCandidatePath(`//server/share/repo`, cwd); p != "" {
		t.Fatalf("expected UNC slash path to be rejected, got %q", p)
	}
}
