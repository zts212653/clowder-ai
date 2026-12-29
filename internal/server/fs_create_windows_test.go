//go:build windows

package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestHTTPTopicFSCreateBlocksWindowsJunctionEscape(t *testing.T) {
	t.Parallel()

	proj := t.TempDir()
	outside := t.TempDir()
	outsideNested := filepath.Join(outside, "existing")
	if err := os.MkdirAll(outsideNested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "outside_secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	insideTarget := filepath.Join(proj, "real_inside")
	if err := os.MkdirAll(insideTarget, 0o755); err != nil {
		t.Fatal(err)
	}

	// Create junctions using mklink /J (works without admin privileges on Windows).
	juncOut := filepath.Join(proj, "junc_out")
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", juncOut, outside).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J junc_out failed: %v\n%s", err, string(out))
	}

	juncIn := filepath.Join(proj, "junc_in")
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", juncIn, insideTarget).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J junc_in failed: %v\n%s", err, string(out))
	}

	danglingTarget := filepath.Join(t.TempDir(), "removed_target")
	if err := os.MkdirAll(danglingTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	juncDangling := filepath.Join(proj, "junc_dangling")
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", juncDangling, danglingTarget).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J junc_dangling failed: %v\n%s", err, string(out))
	}
	if err := procutil.Remove(danglingTarget); err != nil {
		t.Fatal(err)
	}

	ts, tp, cleanup := setupTopicServerWithRepo(t, proj)
	defer cleanup()

	postCreate := func(parentPath, name string, isDir bool) *http.Response {
		t.Helper()
		b, _ := json.Marshal(map[string]any{
			"parentPath": parentPath,
			"name":       name,
			"isDir":      isDir,
		})
		resp, err := http.Post(ts.URL+"/api/v1/topics/"+tp.ID+"/fs/create", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("post fs/create: %v", err)
		}
		return resp
	}

	// 1. Parent path is a junction pointing outside workspace -> 403, nothing created.
	r1 := postCreate(juncOut, "pwned_direct.txt", false)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusForbidden {
		t.Fatalf("parentPath=junc_out: got status %d, want 403", r1.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "pwned_direct.txt")); !os.IsNotExist(err) {
		t.Fatalf("file escaped workspace through parent junction: stat err=%v", err)
	}

	// 2. Parent path is an existing subdirectory inside an outside junction -> 403.
	r2 := postCreate(filepath.Join(juncOut, "existing"), "pwned_nested_parent.txt", false)
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusForbidden {
		t.Fatalf("parentPath=junc_out/existing: got status %d, want 403", r2.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outsideNested, "pwned_nested_parent.txt")); !os.IsNotExist(err) {
		t.Fatalf("file escaped workspace through nested parent junction: stat err=%v", err)
	}

	// 3. Parent is workspace root, multi-segment name traverses outside junction -> 403, nothing created.
	r3 := postCreate(proj, "junc_out/pwned_rel.txt", false)
	_ = r3.Body.Close()
	if r3.StatusCode != http.StatusForbidden {
		t.Fatalf("name=junc_out/pwned_rel.txt: got status %d, want 403", r3.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "pwned_rel.txt")); !os.IsNotExist(err) {
		t.Fatalf("file escaped workspace through relative junction segment: stat err=%v", err)
	}

	// 4. Multi-segment file creation with new subdir under outside junction -> 403, subdir NOT created.
	r4 := postCreate(proj, "junc_out/newdir/pwned_deep.txt", false)
	_ = r4.Body.Close()
	if r4.StatusCode != http.StatusForbidden {
		t.Fatalf("name=junc_out/newdir/pwned_deep.txt: got status %d, want 403", r4.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "newdir")); !os.IsNotExist(err) {
		t.Fatalf("dir escaped workspace through relative junction segment: stat err=%v", err)
	}

	// 5. Directory creation through outside junction -> 403, dir NOT created.
	r5 := postCreate(proj, "junc_out/evil_dir", true)
	_ = r5.Body.Close()
	if r5.StatusCode != http.StatusForbidden {
		t.Fatalf("isDir name=junc_out/evil_dir: got status %d, want 403", r5.StatusCode)
	}
	if _, err := os.Lstat(filepath.Join(outside, "evil_dir")); !os.IsNotExist(err) {
		t.Fatalf("dir escaped workspace through junction: stat err=%v", err)
	}

	// 6. Dangling junction in relative path -> 403.
	r6 := postCreate(proj, "junc_dangling/pwned.txt", false)
	_ = r6.Body.Close()
	if r6.StatusCode != http.StatusForbidden {
		t.Fatalf("name=junc_dangling/pwned.txt: got status %d, want 403", r6.StatusCode)
	}

	// 7. Valid: normal creation inside workspace root (including case-folded parentPath) -> 201.
	rNormal := postCreate(strings.ToLower(proj), "sub/normal.txt", false)
	_ = rNormal.Body.Close()
	if rNormal.StatusCode != http.StatusCreated {
		t.Fatalf("normal case-folded create: got status %d, want 201", rNormal.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(proj, "sub", "normal.txt")); err != nil {
		t.Fatalf("expected normal file to be created: %v", err)
	}

	// 8. Valid: junction pointing INSIDE the workspace (as parentPath and as intermediate segment) -> 201.
	rInParent := postCreate(juncIn, "ok_via_parent.txt", false)
	_ = rInParent.Body.Close()
	if rInParent.StatusCode != http.StatusCreated {
		t.Fatalf("parentPath=junc_in: got status %d, want 201", rInParent.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(insideTarget, "ok_via_parent.txt")); err != nil {
		t.Fatalf("expected file inside workspace via parent junction: %v", err)
	}

	rInRel := postCreate(proj, "junc_in/deep/ok_via_rel.txt", false)
	_ = rInRel.Body.Close()
	if rInRel.StatusCode != http.StatusCreated {
		t.Fatalf("name=junc_in/deep/ok_via_rel.txt: got status %d, want 201", rInRel.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(insideTarget, "deep", "ok_via_rel.txt")); err != nil {
		t.Fatalf("expected file inside workspace via relative junction: %v", err)
	}

	// 9. Workspace file search must not traverse into outside junction.
	sResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/fs/search?q=outside_secret")
	if err != nil {
		t.Fatalf("fs/search: %v", err)
	}
	var sOut struct {
		Results []fsSearchHit `json:"results"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sOut)
	_ = sResp.Body.Close()
	if sResp.StatusCode != http.StatusOK || len(sOut.Results) != 0 {
		t.Fatalf("fs/search leaked outside junction: status=%d results=%+v", sResp.StatusCode, sOut.Results)
	}

	// 10. Remote tunnel sandbox must also reject reads through outside junction.
	if _, _, err := resolveTopicFileRemote([]string{proj}, []string{proj}, filepath.Join(juncOut, "outside_secret.txt")); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("resolveTopicFileRemote through outside junction: got %v, want os.ErrPermission", err)
	}

	// 11. Local file tree and dir browser must keep ordinary NTFS junctions non-following
	// (only confirmed volume mount points are expanded as dirs).
	var listing treeListing
	getJSON(t, ts.Config.Handler, "/api/v1/fs/tree?path="+url.QueryEscape(proj), &listing)
	entryDir := map[string]bool{}
	for _, e := range listing.Entries {
		entryDir[e.Name] = e.IsDir
	}
	if !entryDir["real_inside"] || entryDir["junc_in"] || entryDir["junc_out"] || entryDir["junc_dangling"] {
		t.Fatalf("fs/tree isDir flags = %+v, want real_inside=true and ordinary junctions=false", entryDir)
	}

	var dirsOut struct {
		Dirs []struct {
			Name string `json:"name"`
		} `json:"dirs"`
	}
	getJSON(t, ts.Config.Handler, "/api/v1/fs/dirs?path="+url.QueryEscape(proj), &dirsOut)
	for _, d := range dirsOut.Dirs {
		if d.Name == "junc_in" || d.Name == "junc_out" || d.Name == "junc_dangling" {
			t.Fatalf("fs/dirs unexpectedly included ordinary junction %q: %+v", d.Name, dirsOut.Dirs)
		}
	}
}
