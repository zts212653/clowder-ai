package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestParseRelativeFSSegmentsForOS(t *testing.T) {
	t.Parallel()

	t.Run("valid names allowed on all platforms", func(t *testing.T) {
		validCases := []struct {
			raw  string
			want []string
		}{
			{raw: ".env", want: []string{".env"}},
			{raw: ".gitignore", want: []string{".gitignore"}},
			{raw: ".github/workflows/ci.yml", want: []string{".github", "workflows", "ci.yml"}},
			{raw: "a.b.c", want: []string{"a.b.c"}},
			{raw: "README.md", want: []string{"README.md"}},
			{raw: "sub/dir/file.txt", want: []string{"sub", "dir", "file.txt"}},
			{raw: "docs/", want: []string{"docs"}},
			{raw: "hello world.txt", want: []string{"hello world.txt"}},
			{raw: "COM10.txt", want: []string{"COM10.txt"}},
			{raw: "NULL.md", want: []string{"NULL.md"}},
			{raw: "CONSOLE", want: []string{"CONSOLE"}},
			{raw: ".con", want: []string{".con"}},
			{raw: "中文文件 (1).md", want: []string{"中文文件 (1).md"}},
		}
		for _, goos := range []string{"windows", "darwin", "linux"} {
			for _, tc := range validCases {
				got, err := parseRelativeFSSegmentsForOS(tc.raw, goos)
				if err != nil {
					t.Errorf("goos=%s raw=%q unexpected err: %v", goos, tc.raw, err)
					continue
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Errorf("goos=%s raw=%q got=%v want=%v", goos, tc.raw, got, tc.want)
				}
			}
		}
	})

	t.Run("common invalid inputs rejected on all platforms", func(t *testing.T) {
		commonBad := []string{
			"",
			"   ",
			".",
			"..",
			"../escape.txt",
			"sub/../escape.txt",
			"/abs/path",
			`\abs\path`,
			"/",
			`\`,
			"bad\x00name.txt",
			"sub/bad\x00.txt",
		}
		for _, goos := range []string{"windows", "darwin", "linux"} {
			for _, raw := range commonBad {
				if got, err := parseRelativeFSSegmentsForOS(raw, goos); err == nil {
					t.Errorf("goos=%s raw=%q expected error, got %v", goos, raw, got)
				}
			}
		}
	})

	t.Run("windows rejects Win32 invalid chars, ADS, trailing dot/space, control chars, and reserved device names", func(t *testing.T) {
		winBad := []string{
			// Invalid Win32 characters & ADS colons
			"star*",
			"bad?dir",
			"a|b.txt",
			`a"b.txt`,
			"a<b.txt",
			"a>b.txt",
			"a:b.txt",
			"a:b",
			"file.txt:$DATA",
			"sub/a:b.txt",
			"bad*/child.txt",
			// Drive-rooted or drive-relative
			`C:\escape.txt`,
			"C:/escape.txt",
			"C:escape.txt",
			// Control characters (< 0x20)
			"bad\x01name.txt",
			"bad\x1fname.txt",
			"bad\nname.txt",
			"bad\rname.txt",
			"bad\tname.txt",
			"foo.txt\n",
			// Trailing dot / space on final or intermediate segments
			"x.",
			"x ",
			"trail. ",
			"trail .",
			"x..",
			"...",
			"dir./a.txt",
			"dir /a.txt",
			"sub/x.",
			"sub/x ",
			"x /",
			"docs/ ",
			`dir\ `,
			// Reserved Windows device names (bare, extended, mixed-case, nested)
			"CON",
			"con",
			"PRN",
			"AUX",
			"NUL",
			"COM1",
			"COM9",
			"LPT1",
			"LPT9",
			"CON.txt",
			"nul.a.b",
			"com1.log",
			"LPT9.tar.gz",
			"CON .txt",
			"CON.",
			"sub/CON.txt",
			"CON/a.txt",
			"sub/nul.a.b/file.txt",
		}
		for _, raw := range winBad {
			if got, err := parseRelativeFSSegmentsForOS(raw, "windows"); err == nil {
				t.Errorf("windows raw=%q expected error, got %v", raw, got)
			}
		}
	})

	t.Run("unix preserves existing behavior for Windows-only restrictions", func(t *testing.T) {
		unixAllowed := []struct {
			raw  string
			want []string
		}{
			{raw: "a:b.txt", want: []string{"a:b.txt"}},
			{raw: "CON.txt", want: []string{"CON.txt"}},
			{raw: "NUL", want: []string{"NUL"}},
			{raw: "x.", want: []string{"x."}},
			{raw: "star*", want: []string{"star*"}},
			{raw: "  notes.md  ", want: []string{"notes.md"}},
		}
		for _, goos := range []string{"darwin", "linux"} {
			for _, tc := range unixAllowed {
				got, err := parseRelativeFSSegmentsForOS(tc.raw, goos)
				if err != nil {
					t.Errorf("goos=%s raw=%q unexpected err: %v", goos, tc.raw, err)
					continue
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Errorf("goos=%s raw=%q got=%v want=%v", goos, tc.raw, got, tc.want)
				}
			}
		}
	})
}

func TestClassifyFSCreateErrorNoPathLeak(t *testing.T) {
	t.Parallel()

	secretPath := filepath.Join("secret-host-root", "nested", "target.txt")
	cases := []struct {
		name       string
		err        error
		isDir      bool
		wantStatus int
	}{
		{
			name:       "already exists file",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: os.ErrExist},
			isDir:      false,
			wantStatus: http.StatusConflict,
		},
		{
			name:       "permission denied",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: os.ErrPermission},
			isDir:      false,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "EINVAL maps to 400",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: syscall.EINVAL},
			isDir:      false,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "ENAMETOOLONG maps to 400",
			err:        &os.PathError{Op: "mkdir", Path: secretPath, Err: syscall.ENAMETOOLONG},
			isDir:      true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "ENOTDIR maps to 400",
			err:        &os.PathError{Op: "mkdir", Path: secretPath, Err: syscall.ENOTDIR},
			isDir:      true,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "unknown IO error maps to 500 without leaking host path",
			err:        &os.PathError{Op: "open", Path: secretPath, Err: errors.New("simulated io failure")},
			isDir:      false,
			wantStatus: http.StatusInternalServerError,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, safeErr := classifyFSCreateError(tc.err, tc.isDir)
			if status != tc.wantStatus {
				t.Fatalf("status=%d want %d (err=%v)", status, tc.wantStatus, safeErr)
			}
			if safeErr == nil {
				t.Fatalf("expected non-nil error")
			}
			if strings.Contains(safeErr.Error(), "secret-host-root") || strings.Contains(safeErr.Error(), secretPath) {
				t.Fatalf("error leaked host path: %v", safeErr)
			}
		})
	}
}

func TestHTTPTopicFSCreateErrorSanitization(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	blocker := filepath.Join(root, "blocker")
	if err := os.WriteFile(blocker, []byte("file"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, root)
	defer cleanup()

	postCreate := func(name string, isDir bool) (int, []byte) {
		t.Helper()
		b, _ := json.Marshal(map[string]any{
			"parentPath": root,
			"name":       name,
			"isDir":      isDir,
		})
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, body
	}

	// Creating under an existing regular file should return 400 and never leak root path.
	for _, tc := range []struct {
		name  string
		isDir bool
	}{
		{name: "blocker/child.txt", isDir: false},
		{name: "blocker/subdir", isDir: true},
	} {
		status, body := postCreate(tc.name, tc.isDir)
		if status != http.StatusBadRequest {
			t.Fatalf("name=%q isDir=%v: got status %d want 400 body=%s", tc.name, tc.isDir, status, string(body))
		}
		assertJSONErrorNoPathLeak(t, "fs/create under regular file", body, root, blocker)
	}

	// Invalid inputs return 400 without leaking root path.
	for _, badName := range []string{"", "   ", "../escape.txt", "/abs/file.txt", "nul\x00byte.txt"} {
		status, body := postCreate(badName, false)
		if status != http.StatusBadRequest {
			t.Fatalf("name=%q: got status %d want 400 body=%s", badName, status, string(body))
		}
		assertJSONErrorNoPathLeak(t, "fs/create invalid name", body, root)
	}
}

func setupTopicServerWithRepo(t *testing.T, repoDir string) (*httptest.Server, store.Topic, func()) {
	t.Helper()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	ts := httptest.NewServer(srv.Handler())

	proj, err := st.EnsureProject(context.Background(), filepath.Base(repoDir), repoDir)
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "FS Git Test"}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	cleanup := func() {
		ts.Close()
		_ = srv.Close()
		_ = st.Close()
	}
	return ts, tp, cleanup
}

func TestHTTPTopicFSCreateAndSearch(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".github", "workflows"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "internal", "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("bin/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".github", "workflows", "ci.yml"), []byte("name: ci\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "internal", "server", "handler.go"), []byte("package server\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, root)
	defer cleanup()

	// 1. Create folder & file inside root.
	createReq := func(payload map[string]any) *http.Response {
		b, _ := json.Marshal(payload)
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		return resp
	}

	r1 := createReq(map[string]any{"parentPath": root, "name": "docs", "isDir": true})
	if r1.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for dir create, got %d", r1.StatusCode)
	}
	_ = r1.Body.Close()

	r2 := createReq(map[string]any{"parentPath": filepath.Join(root, "docs"), "name": "notes.md", "isDir": false})
	if r2.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for file create, got %d", r2.StatusCode)
	}
	_ = r2.Body.Close()

	// Duplicate returns 409.
	rDup := createReq(map[string]any{"parentPath": filepath.Join(root, "docs"), "name": "notes.md", "isDir": false})
	if rDup.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate create, got %d", rDup.StatusCode)
	}
	_ = rDup.Body.Close()

	// Traversal & outside root rejected.
	rTrav := createReq(map[string]any{"parentPath": root, "name": "../escape.txt", "isDir": false})
	if rTrav.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal, got %d", rTrav.StatusCode)
	}
	_ = rTrav.Body.Close()

	rOut := createReq(map[string]any{"parentPath": outside, "name": "nope.txt", "isDir": false})
	if rOut.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outside root, got %d", rOut.StatusCode)
	}
	_ = rOut.Body.Close()

	// 2. Search without hidden skips dotfiles; search with hidden=1 finds them.
	sResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=ci")
	if err != nil || sResp.StatusCode != http.StatusOK {
		t.Fatalf("search failed: err=%v status=%v", err, sResp.StatusCode)
	}
	var sOut struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sOut)
	_ = sResp.Body.Close()
	if len(sOut.Results) != 0 {
		t.Fatalf("expected 0 results for hidden ci.yml when hidden=0, got %+v", sOut.Results)
	}

	sRespHidden, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=ci&hidden=1")
	if err != nil || sRespHidden.StatusCode != http.StatusOK {
		t.Fatalf("hidden search failed: err=%v status=%v", err, sRespHidden.StatusCode)
	}
	var sOutHidden struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sRespHidden.Body).Decode(&sOutHidden)
	_ = sRespHidden.Body.Close()
	if len(sOutHidden.Results) != 1 || sOutHidden.Results[0].RelPath != ".github/workflows/ci.yml" {
		t.Fatalf("expected .github/workflows/ci.yml hit, got %+v", sOutHidden.Results)
	}

	// Normal nested search finds handler.go.
	sHandler, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=handler")
	if err != nil || sHandler.StatusCode != http.StatusOK {
		t.Fatalf("handler search failed: err=%v status=%v", err, sHandler.StatusCode)
	}
	var sHandlerOut struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sHandler.Body).Decode(&sHandlerOut)
	_ = sHandler.Body.Close()
	if len(sHandlerOut.Results) != 1 || sHandlerOut.Results[0].RelPath != "internal/server/handler.go" {
		t.Fatalf("expected handler.go hit, got %+v", sHandlerOut.Results)
	}
}

func TestHTTPTopicGitStatusAndDiff(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}

	repo := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Hello\nline2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "README.md")
	run("commit", "-m", "init")

	// Modify tracked file + add untracked file.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Hello\nline2\nline3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new_notes.md"), []byte("alpha\nbeta\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, repo)
	defer cleanup()

	resp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/status")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("git status failed: err=%v status=%v", err, resp.StatusCode)
	}
	var statusOut struct {
		Repos []gitRepoStatus `json:"repos"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&statusOut)
	_ = resp.Body.Close()
	if len(statusOut.Repos) != 1 || !statusOut.Repos[0].IsGitRepo || statusOut.Repos[0].Branch != "main" {
		t.Fatalf("unexpected repo status: %+v", statusOut.Repos)
	}
	if len(statusOut.Repos[0].Files) != 2 {
		t.Fatalf("expected 2 changed files, got %+v", statusOut.Repos[0].Files)
	}

	// Fetch tracked diff.
	diffResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=README.md")
	if err != nil || diffResp.StatusCode != http.StatusOK {
		t.Fatalf("git diff failed: err=%v status=%v", err, diffResp.StatusCode)
	}
	var diffOut struct {
		Diff string `json:"diff"`
	}
	_ = json.NewDecoder(diffResp.Body).Decode(&diffOut)
	_ = diffResp.Body.Close()
	if !strings.Contains(diffOut.Diff, "+line3") {
		t.Fatalf("expected +line3 in diff, got:\n%s", diffOut.Diff)
	}

	// Fetch untracked diff.
	uResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=new_notes.md")
	if err != nil || uResp.StatusCode != http.StatusOK {
		t.Fatalf("untracked diff failed: err=%v status=%v", err, uResp.StatusCode)
	}
	var uOut struct {
		Diff      string `json:"diff"`
		Untracked bool   `json:"untracked"`
	}
	_ = json.NewDecoder(uResp.Body).Decode(&uOut)
	_ = uResp.Body.Close()
	if !uOut.Untracked || !strings.Contains(uOut.Diff, "+alpha") {
		t.Fatalf("expected untracked diff with +alpha, got %+v", uOut)
	}

	// Traversal rejected.
	badDiff, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/git/diff?repo=" + url.QueryEscape(repo) + "&path=../secret")
	if err != nil || badDiff.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on traversal diff, got err=%v status=%v", err, badDiff.StatusCode)
	}
	_ = badDiff.Body.Close()
}
