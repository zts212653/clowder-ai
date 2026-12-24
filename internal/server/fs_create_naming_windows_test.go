//go:build windows

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestHTTPTopicFSCreateWindowsNamingRules(t *testing.T) {
	t.Parallel()

	proj := t.TempDir()
	ts, tp, cleanup := setupTopicServerWithRepo(t, proj)
	defer cleanup()

	postCreate := func(parentPath, name string, isDir bool) (int, []byte) {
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
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, body
	}

	invalidCases := []struct {
		name  string
		isDir bool
	}{
		// Invalid characters
		{name: "star*", isDir: false},
		{name: "bad?dir", isDir: true},
		{name: "a|b.txt", isDir: false},
		{name: `a"b.txt`, isDir: false},
		{name: "a<b.txt", isDir: false},
		{name: "a>b.txt", isDir: false},
		// NTFS ADS colon injection
		{name: "a:b.txt", isDir: false},
		{name: "a:b", isDir: true},
		{name: "note.txt:hidden", isDir: false},
		// Control characters
		{name: "ctrl\x01.txt", isDir: false},
		{name: "line\nbreak.txt", isDir: false},
		{name: "tab\tname.txt", isDir: false},
		// Trailing dots & spaces (final and intermediate segments)
		{name: "x.", isDir: false},
		{name: "x ", isDir: false},
		{name: "trail. ", isDir: false},
		{name: "trail .", isDir: true},
		{name: "dir./a.txt", isDir: false},
		{name: "dir /a.txt", isDir: false},
		{name: "sub/x.", isDir: false},
		{name: "sub/x ", isDir: false},
		// Reserved Windows device names
		{name: "CON", isDir: false},
		{name: "con", isDir: true},
		{name: "CON.txt", isDir: false},
		{name: "nul.a.b", isDir: false},
		{name: "PRN", isDir: false},
		{name: "AUX", isDir: false},
		{name: "COM1", isDir: false},
		{name: "COM9.log", isDir: false},
		{name: "LPT1", isDir: false},
		{name: "LPT9.txt", isDir: false},
		{name: "sub/CON.txt", isDir: false},
		{name: "CON/child.txt", isDir: false},
	}

	for _, tc := range invalidCases {
		status, body := postCreate(proj, tc.name, tc.isDir)
		if status != http.StatusBadRequest {
			t.Fatalf("name=%q isDir=%v: got status %d want 400 body=%s", tc.name, tc.isDir, status, string(body))
		}
		assertJSONErrorNoPathLeak(t, "windows fs/create invalid name "+tc.name, body, proj)
	}

	// Verify no files, directories, or NTFS ADS base files (such as "a" from "a:b.txt") were created.
	for _, forbidden := range []string{"a", "a:b.txt", "x", "trail", "dir", "sub", "note.txt"} {
		if _, statErr := os.Lstat(filepath.Join(proj, forbidden)); !os.IsNotExist(statErr) {
			t.Fatalf("expected %q not to exist on disk, stat err=%v", forbidden, statErr)
		}
	}
	entries, err := os.ReadDir(proj)
	if err != nil {
		t.Fatalf("readdir proj: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected empty project dir after rejected creates, found %v", names)
	}

	// Verify legitimate files and nested relative paths succeed and match on-disk names.
	validCases := []struct {
		name     string
		isDir    bool
		wantName string
		wantRel  string
	}{
		{name: ".env", isDir: false, wantName: ".env", wantRel: ".env"},
		{name: ".gitignore", isDir: false, wantName: ".gitignore", wantRel: ".gitignore"},
		{name: "a.b.c", isDir: false, wantName: "a.b.c", wantRel: "a.b.c"},
		{name: "README.md", isDir: false, wantName: "README.md", wantRel: "README.md"},
		{name: "COM10.txt", isDir: false, wantName: "COM10.txt", wantRel: "COM10.txt"},
		{name: "sub/dir/file.txt", isDir: false, wantName: "file.txt", wantRel: "sub/dir/file.txt"},
		{name: "docs/", isDir: true, wantName: "docs", wantRel: "docs"},
	}

	for _, tc := range validCases {
		status, body := postCreate(proj, tc.name, tc.isDir)
		if status != http.StatusCreated {
			t.Fatalf("valid name=%q isDir=%v: got status %d want 201 body=%s", tc.name, tc.isDir, status, string(body))
		}
		var out struct {
			Entry struct {
				Name  string `json:"name"`
				Path  string `json:"path"`
				IsDir bool   `json:"isDir"`
			} `json:"entry"`
			RelPath string `json:"relPath"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatalf("decode response for %q: %v", tc.name, err)
		}
		if out.Entry.Name != tc.wantName || out.RelPath != tc.wantRel || out.Entry.IsDir != tc.isDir {
			t.Fatalf("valid name=%q mismatch: got %+v", tc.name, out)
		}
		info, statErr := os.Stat(out.Entry.Path)
		if statErr != nil || info.IsDir() != tc.isDir {
			t.Fatalf("expected on-disk entry at %q (isDir=%v): err=%v", out.Entry.Path, tc.isDir, statErr)
		}
	}
}

func TestClassifyFSCreateErrorWindowsSyscalls(t *testing.T) {
	t.Parallel()

	secretPath := `C:\Users\secret-user\Proj\bad*name`
	winErrs := []error{
		windows.ERROR_INVALID_NAME,
		windows.ERROR_BAD_PATHNAME,
		windows.ERROR_FILENAME_EXCED_RANGE,
		windows.ERROR_DIRECTORY,
	}
	for _, werr := range winErrs {
		pathErr := &os.PathError{Op: "open", Path: secretPath, Err: werr}
		status, safeErr := classifyFSCreateError(pathErr, false)
		if status != http.StatusBadRequest {
			t.Fatalf("classifyFSCreateError(%v): status=%d want 400", werr, status)
		}
		if safeErr == nil || strings.Contains(safeErr.Error(), "secret-user") || strings.Contains(safeErr.Error(), secretPath) {
			t.Fatalf("classifyFSCreateError(%v) leaked path: %v", werr, safeErr)
		}

		stStatus, stErr := sanitizeStorageWriteError(pathErr, "fallback")
		if stStatus != http.StatusBadRequest {
			t.Fatalf("sanitizeStorageWriteError(%v): status=%d want 400", werr, stStatus)
		}
		if stErr == nil || strings.Contains(stErr.Error(), "secret-user") || strings.Contains(stErr.Error(), secretPath) {
			t.Fatalf("sanitizeStorageWriteError(%v) leaked path: %v", werr, stErr)
		}
	}
}
