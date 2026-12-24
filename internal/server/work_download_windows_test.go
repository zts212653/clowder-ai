//go:build windows

package server

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func TestResolveWindowsWorkDownloadsDirFallback(t *testing.T) {
	t.Parallel()

	t.Run("prefers redirected known folder without calling fallback", func(t *testing.T) {
		fallbackCalled := false
		got, err := resolveWindowsWorkDownloadsDir(
			func() (string, error) { return `D:\Redirected\Downloads`, nil },
			func() (string, error) {
				fallbackCalled = true
				return `C:\Users\alice\Downloads`, nil
			},
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if fallbackCalled {
			t.Fatal("fallback should not be called when KnownFolderPath succeeds")
		}
		if got != `D:\Redirected\Downloads` {
			t.Fatalf("got %q, want %q", got, `D:\Redirected\Downloads`)
		}
	})

	t.Run("falls back when KnownFolderPath returns ERROR_FILE_NOT_FOUND", func(t *testing.T) {
		got, err := resolveWindowsWorkDownloadsDir(
			func() (string, error) { return "", windows.ERROR_FILE_NOT_FOUND },
			func() (string, error) { return `C:\Users\isolated\Downloads`, nil },
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != `C:\Users\isolated\Downloads` {
			t.Fatalf("got %q, want %q", got, `C:\Users\isolated\Downloads`)
		}
	})

	t.Run("falls back when KnownFolderPath returns blank", func(t *testing.T) {
		got, err := resolveWindowsWorkDownloadsDir(
			func() (string, error) { return "   ", nil },
			func() (string, error) { return `C:\Users\isolated\Downloads`, nil },
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != `C:\Users\isolated\Downloads` {
			t.Fatalf("got %q, want %q", got, `C:\Users\isolated\Downloads`)
		}
	})

	t.Run("falls back when KnownFolderPath returns unexpanded relative path", func(t *testing.T) {
		got, err := resolveWindowsWorkDownloadsDir(
			func() (string, error) { return `%USERPROFILE%\Downloads`, nil },
			func() (string, error) { return `C:\Users\isolated\Downloads`, nil },
		)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != `C:\Users\isolated\Downloads` {
			t.Fatalf("got %q, want %q", got, `C:\Users\isolated\Downloads`)
		}
	})

	t.Run("preserves known folder error when fallback also fails", func(t *testing.T) {
		fallbackErr := errors.New("home unavailable")
		_, err := resolveWindowsWorkDownloadsDir(
			func() (string, error) { return "", windows.ERROR_FILE_NOT_FOUND },
			func() (string, error) { return "", fallbackErr },
		)
		if err == nil {
			t.Fatal("expected error when both resolvers fail")
		}
		if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			t.Fatalf("expected wrapped KnownFolderPath error, got %v", err)
		}
		if !strings.Contains(err.Error(), fallbackErr.Error()) {
			t.Fatalf("expected fallback error detail in %q", err.Error())
		}
	})
}

func TestDefaultWorkDownloadsDirCreatesMissingDownloadsOnWindows(t *testing.T) {
	isolatedHome := filepath.Join(t.TempDir(), "profile-without-downloads")
	if err := os.MkdirAll(isolatedHome, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(procutil.HostHomeEnv, isolatedHome)
	t.Setenv("USERPROFILE", isolatedHome)
	t.Setenv("HOME", isolatedHome)

	// Confirm the old KF_FLAG_DEFAULT behavior vs our fix when Downloads is missing.
	resolvedDir, err := defaultWorkDownloadsDir()
	if err != nil {
		t.Fatalf("defaultWorkDownloadsDir() with missing Downloads err = %v", err)
	}
	if strings.TrimSpace(resolvedDir) == "" || !filepath.IsAbs(resolvedDir) {
		t.Fatalf("expected absolute downloads dir, got %q", resolvedDir)
	}

	wantDownloads := filepath.Join(isolatedHome, "Downloads")
	env := newWorkDownloadTestEnv(t)
	if procutil.HasPathPrefix(resolvedDir, isolatedHome) {
		if !procutil.SamePath(resolvedDir, wantDownloads) {
			t.Fatalf("defaultWorkDownloadsDir() = %q, want %q", resolvedDir, wantDownloads)
		}
		env.srv.osHooks.workDownloads = defaultWorkDownloadsDir
	} else {
		// Some Windows machines redirect FOLDERID_Downloads to a fixed path that does
		// not expand %USERPROFILE%. Exercise the fallback resolver against isolatedHome
		// so the test never mutates the host's real redirected Downloads folder.
		t.Logf("host FOLDERID_Downloads (%q) is redirected outside %%USERPROFILE%% (%q); exercising fallback path", resolvedDir, isolatedHome)
		env.srv.osHooks.workDownloads = func() (string, error) {
			return resolveWindowsWorkDownloadsDir(
				func() (string, error) { return "", windows.ERROR_FILE_NOT_FOUND },
				userHomeDownloadsDir,
			)
		}
	}
	work, _ := publishWorkForDownloadTest(t, env.ts.URL, "win-missing-downloads", "note.md", []byte("win ok"))
	downloadURL := "/api/v1/works/" + work.ID + "/versions/1/download"
	revealURL := downloadURL + "/reveal"

	// Read-only resolution must return os.ErrNotExist and must not create Downloads.
	if _, err := env.srv.resolveWorkDownloadRoot(false); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("resolveWorkDownloadRoot(false) err = %v, want os.ErrNotExist", err)
	}
	if _, err := os.Stat(wantDownloads); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("resolveWorkDownloadRoot(false) unexpectedly created %q (stat err=%v)", wantDownloads, err)
	}
	rec := doLocalRequest(t, env.handler, http.MethodPost, revealURL, `{"index":0}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("reveal with missing Downloads: expected 404, got %d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(wantDownloads); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("reveal unexpectedly created %q (stat err=%v)", wantDownloads, err)
	}

	// Download must auto-create Downloads and save the file cleanly.
	savedPath, index := decodeWorkDownloadResponse(t, doLocalRequest(t, env.handler, http.MethodPost, downloadURL, "", nil))
	if index != 0 {
		t.Fatalf("expected index 0, got %d", index)
	}
	if !procutil.SamePath(savedPath, filepath.Join(wantDownloads, "note.md")) {
		t.Fatalf("savedPath = %q, want %q", savedPath, filepath.Join(wantDownloads, "note.md"))
	}
	if got, err := os.ReadFile(savedPath); err != nil || string(got) != "win ok" {
		t.Fatalf("saved file mismatch: %q err=%v", string(got), err)
	}

	// Subsequent reveal succeeds and points at the saved file.
	var revealed string
	env.srv.osHooks.revealFile = func(path string) error {
		revealed = path
		return nil
	}
	rec = doLocalRequest(t, env.handler, http.MethodPost, revealURL, `{"index":0}`,
		map[string]string{"Content-Type": "application/json"})
	if rec.Code != http.StatusOK {
		t.Fatalf("reveal after download: expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !procutil.SamePath(revealed, savedPath) {
		t.Fatalf("revealed = %q, want %q", revealed, savedPath)
	}
}
