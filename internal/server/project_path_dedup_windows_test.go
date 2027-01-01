//go:build windows

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"golang.org/x/sys/windows"
)

func windowsShortPathForServerTest(p string) (string, bool) {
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

func TestHTTPProjectPathWindowsAliases(t *testing.T) {
	t.Parallel()
	st, err := store.OpenTest(filepath.Join(t.TempDir(), "http-win-aliases.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	root := t.TempDir()
	projDir := filepath.Join(root, "LongHTTPProject238", "Proj")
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

	postProject := func(name, dir string) store.Project {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"name": name, "path": dir})
		resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("POST /api/v1/projects(%q): %v", dir, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST /api/v1/projects(%q) status=%d want 201", dir, resp.StatusCode)
		}
		var p store.Project
		if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
			t.Fatalf("decode project: %v", err)
		}
		return p
	}

	variants := []string{
		projDir,
		projDir + ".",
		projDir + "...",
		strings.ToLower(projDir),
		strings.ReplaceAll(projDir, `\`, "/") + "/",
		junctionDir,
	}
	if shortDir, ok := windowsShortPathForServerTest(projDir); ok && !strings.EqualFold(shortDir, canonProj) {
		variants = append([]string{shortDir}, variants...)
	}

	first := postProject("WinProj", variants[0])
	if first.Path != canonProj {
		t.Fatalf("first.Path = %q, want %q", first.Path, canonProj)
	}
	for _, v := range variants[1:] {
		got := postProject("DupProj", v)
		if got.ID != first.ID || got.Path != canonProj {
			t.Fatalf("POST /api/v1/projects(%q) = (%q, %q), want (%q, %q)", v, got.ID, got.Path, first.ID, canonProj)
		}
	}

	listResp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/projects failed: err=%v status=%v", err, listResp.StatusCode)
	}
	defer listResp.Body.Close()
	var listBody struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listBody); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listBody.Projects) != 1 || listBody.Projects[0].ID != first.ID {
		t.Fatalf("expected 1 project after all Windows aliases, got %+v", listBody.Projects)
	}
}
