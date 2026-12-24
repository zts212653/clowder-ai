package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRunBrowserUninstallCLI(t *testing.T) {
	t.Parallel()
	t.Run("default keeps folder", func(t *testing.T) {
		var gotBody map[string]any
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/browser/uninstall" {
				t.Fatalf("unexpected path: %s", r.URL.Path)
			}
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"closedTabs":2,"folderRemoved":false,"status":{"extensionDir":"/tmp/ext"}}`))
		}))
		defer ts.Close()

		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--api", ts.URL}, t.TempDir()+"/db.sqlite", &out)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotBody["removeFolder"] != false {
			t.Fatalf("expected removeFolder=false by default, got %+v", gotBody)
		}
		if !strings.Contains(out.String(), "已完成卸载") || !strings.Contains(out.String(), "已保留本地扩展目录") {
			t.Fatalf("unexpected output: %q", out.String())
		}
	})

	t.Run("keep folder flag remains compatible", func(t *testing.T) {
		var gotBody map[string]any
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"closedTabs":0,"folderRemoved":false,"status":{"extensionDir":"/tmp/ext"}}`))
		}))
		defer ts.Close()

		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--keep-folder", "--api", ts.URL}, t.TempDir()+"/db.sqlite", &out)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotBody["removeFolder"] != false {
			t.Fatalf("expected removeFolder=false, got %+v", gotBody)
		}
		if !strings.Contains(out.String(), "已保留本地扩展目录") {
			t.Fatalf("unexpected output: %q", out.String())
		}
	})

	t.Run("remove folder deletes folder explicitly", func(t *testing.T) {
		var gotBody map[string]any
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/browser/uninstall" {
				t.Fatalf("unexpected path: %s", r.URL.Path)
			}
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"closedTabs":2,"folderRemoved":true,"status":{"extensionDir":"/tmp/ext"}}`))
		}))
		defer ts.Close()

		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--remove-folder", "--api", ts.URL}, t.TempDir()+"/db.sqlite", &out)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotBody["removeFolder"] != true {
			t.Fatalf("expected removeFolder=true, got %+v", gotBody)
		}
		if !strings.Contains(out.String(), "已完成卸载") || !strings.Contains(out.String(), "删除了扩展目录") {
			t.Fatalf("unexpected output: %q", out.String())
		}
	})

	t.Run("conflicting remove-folder and keep-folder returns error", func(t *testing.T) {
		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--remove-folder", "--keep-folder"}, t.TempDir()+"/db.sqlite", &out)
		if err == nil || !strings.Contains(err.Error(), "--remove-folder") || !strings.Contains(err.Error(), "--keep-folder") {
			t.Fatalf("expected conflicting flags error, got %v", err)
		}
	})

	t.Run("folder removal failure with --remove-folder returns clear error", func(t *testing.T) {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"closedTabs":1,"folderRemoved":false,"folderRemoveError":"permission denied","status":{"extensionDir":"/tmp/ext"}}`))
		}))
		defer ts.Close()

		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--remove-folder", "--api", ts.URL}, t.TempDir()+"/db.sqlite", &out)
		if err == nil {
			t.Fatalf("expected error when folder removal fails, stdout=%q", out.String())
		}
		msg := err.Error()
		if !strings.Contains(msg, "permission denied") || !strings.Contains(msg, "/tmp/ext") || !strings.Contains(msg, "手动清理") {
			t.Fatalf("unexpected error message: %q", msg)
		}
		if out.Len() != 0 {
			t.Fatalf("should not print success line on folder removal failure, got %q", out.String())
		}
	})

	t.Run("http error returns status code", func(t *testing.T) {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "boom", http.StatusInternalServerError)
		}))
		defer ts.Close()

		var out bytes.Buffer
		err := runBrowserUninstallCLI([]string{"--api", ts.URL}, t.TempDir()+"/db.sqlite", &out)
		if err == nil || !strings.Contains(err.Error(), "500") {
			t.Fatalf("expected HTTP 500 error, got %v", err)
		}
	})
}
