package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestRunWorkPublishPrefersFromLocalOnLoopback(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	filePath := filepath.Join(dir, "sample.mp4")
	if err := os.WriteFile(filePath, []byte("0123456789abcdef"), 0o600); err != nil {
		t.Fatal(err)
	}

	var gotLocal, gotMultipart int
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/works/from-local":
			gotLocal++
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"work":    map[string]any{"id": "w1", "slug": "s1", "title": "t1", "kind": "media"},
				"version": map[string]any{"version": 1},
			})
		case "/api/v1/works":
			gotMultipart++
			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	var out bytes.Buffer
	if err := runWorkPublishCLI([]string{"--api", ts.URL, "--slug", "s1", "--silent", filePath}, "", &out); err != nil {
		t.Fatalf("runWorkPublishCLI: %v", err)
	}
	if gotLocal != 1 || gotMultipart != 0 {
		t.Fatalf("expected from-local only, got local=%d multipart=%d", gotLocal, gotMultipart)
	}
}

func TestRunWorkPublishFallbackOnlyOnMissingRoute404(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	filePath := filepath.Join(dir, "sample.mp4")
	if err := os.WriteFile(filePath, []byte("0123456789abcdef"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Case 1: plain 404 (old daemon missing /from-local) falls back to multipart.
	var gotMultipart int
	oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/works/from-local":
			http.NotFound(w, r)
		case "/api/v1/works":
			gotMultipart++
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"work":    map[string]any{"id": "w2", "slug": "s2", "title": "t2", "kind": "media"},
				"version": map[string]any{"version": 1},
			})
		}
	}))
	defer oldSrv.Close()
	var out bytes.Buffer
	if err := runWorkPublishCLI([]string{"--api", oldSrv.URL, "--slug", "s2", "--silent", filePath}, "", &out); err != nil {
		t.Fatalf("old daemon fallback failed: %v", err)
	}
	if gotMultipart != 1 {
		t.Fatalf("expected multipart fallback on plain 404, got %d", gotMultipart)
	}

	// Case 2: business error (404 code=not_found, 403, 413, 507) must NOT fall back.
	for _, tc := range []struct {
		status int
		code   string
	}{
		{http.StatusNotFound, "not_found"},
		{http.StatusForbidden, "permission_denied"},
		{http.StatusRequestEntityTooLarge, "file_too_large"},
		{http.StatusInsufficientStorage, "insufficient_storage"},
	} {
		var fb int
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/works" {
				fb++
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(tc.status)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "rejected", "code": tc.code})
		}))
		err := runWorkPublishCLI([]string{"--api", srv.URL, "--silent", filePath}, "", &out)
		srv.Close()
		if err == nil {
			t.Fatalf("status=%d code=%s: expected error", tc.status, tc.code)
		}
		if fb != 0 {
			t.Fatalf("status=%d code=%s: must NOT fall back to multipart (got %d)", tc.status, tc.code, fb)
		}
	}
}
