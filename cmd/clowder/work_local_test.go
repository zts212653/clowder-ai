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

func TestIsLoopbackAPIURL(t *testing.T) {
	t.Parallel()
	cases := []struct {
		url  string
		want bool
	}{
		{"", false},
		{"http://", false},
		{"http://localhost:3030", true},
		{"http://127.0.0.1:3030", true},
		{"http://[::1]:3030", true},
		{"http://192.168.1.5:3030", false},
		{"https://example.com", false},
	}
	for _, tc := range cases {
		if got := isLoopbackAPIURL(tc.url); got != tc.want {
			t.Fatalf("isLoopbackAPIURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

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

func TestRunWorkPublishFallbackMatrix(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	filePath := filepath.Join(dir, "sample.mp4")
	if err := os.WriteFile(filePath, []byte("0123456789abcdef"), 0o600); err != nil {
		t.Fatal(err)
	}

	writeCreated := func(w http.ResponseWriter, id string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"work":    map[string]any{"id": id, "slug": id, "title": id, "kind": "media"},
			"version": map[string]any{"version": 1},
		})
	}

	// 1. Real old http.ServeMux returning 405 Method Not Allowed (text/plain) for POST /api/v1/works/from-local.
	var gotMuxMultipart int
	oldMux := http.NewServeMux()
	oldMux.HandleFunc("GET /api/v1/works/{id}", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	oldMux.HandleFunc("POST /api/v1/works", func(w http.ResponseWriter, r *http.Request) {
		gotMuxMultipart++
		writeCreated(w, "mux-405")
	})
	oldMuxSrv := httptest.NewServer(oldMux)
	defer oldMuxSrv.Close()
	var out bytes.Buffer
	if err := runWorkPublishCLI([]string{"--api", oldMuxSrv.URL, "--silent", filePath}, "", &out); err != nil {
		t.Fatalf("old ServeMux 405 fallback failed: %v", err)
	}
	if gotMuxMultipart != 1 {
		t.Fatalf("expected multipart fallback on ServeMux 405, got %d", gotMuxMultipart)
	}

	// 2. Plain text 404 ("404 page not found") falls back.
	var gotText404 int
	text404Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/works/from-local" {
			http.NotFound(w, r)
			return
		}
		gotText404++
		writeCreated(w, "text-404")
	}))
	defer text404Srv.Close()
	if err := runWorkPublishCLI([]string{"--api", text404Srv.URL, "--silent", filePath}, "", &out); err != nil {
		t.Fatalf("plain 404 fallback failed: %v", err)
	}
	if gotText404 != 1 {
		t.Fatalf("expected multipart fallback on plain 404, got %d", gotText404)
	}

	// 3. Exact JSON {"error":"api route not found"} (no code) falls back.
	var gotJSON404 int
	json404Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/works/from-local" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"api route not found"}`))
			return
		}
		gotJSON404++
		writeCreated(w, "json-404")
	}))
	defer json404Srv.Close()
	if err := runWorkPublishCLI([]string{"--api", json404Srv.URL, "--silent", filePath}, "", &out); err != nil {
		t.Fatalf("api route not found JSON 404 fallback failed: %v", err)
	}
	if gotJSON404 != 1 {
		t.Fatalf("expected multipart fallback on exact JSON 404, got %d", gotJSON404)
	}

	// 4. Business JSON errors (including codeless 404/405 and coded errors) must NOT fall back.
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"codeless-404-business", http.StatusNotFound, `{"error":"topic not found"}`},
		{"codeless-405-business", http.StatusMethodNotAllowed, `{"error":"operation disabled"}`},
		{"coded-404", http.StatusNotFound, `{"error":"missing","code":"not_found"}`},
		{"coded-403", http.StatusForbidden, `{"error":"denied","code":"permission_denied"}`},
		{"coded-413", http.StatusRequestEntityTooLarge, `{"error":"too large","code":"file_too_large"}`},
		{"coded-507", http.StatusInsufficientStorage, `{"error":"full","code":"insufficient_storage"}`},
	} {
		var fb int
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/v1/works" {
				fb++
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		err := runWorkPublishCLI([]string{"--api", srv.URL, "--silent", filePath}, "", &out)
		srv.Close()
		if err == nil {
			t.Fatalf("%s: expected error", tc.name)
		}
		if fb != 0 {
			t.Fatalf("%s: must NOT fall back to multipart (got %d)", tc.name, fb)
		}
	}
}
