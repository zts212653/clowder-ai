package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

func TestPluginUpdateJSON(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "test.db")
	pm := plugins.NewManager(plugins.DefaultPluginsDir(db), nil)
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, plugins.ManifestFileName), []byte(`{"schemaVersion":1,"id":"sample","binary":{"name":"sample"},"runtime":{"protocol":"acp"},"version":"1.0.0","name":"Sample"}`), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := pm.Install(context.Background(), plugins.InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"offline", "online"} {
		t.Run(mode, func(t *testing.T) {
			if mode == "online" {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/api/v1/health":
						return
					case "/api/v1/plugins/sample/update":
						p, result, err := pm.Update(r.Context(), "sample")
						if err != nil {
							t.Error(err)
						}
						json.NewEncoder(w).Encode(map[string]any{"plugin": p, "result": result})
					case "/api/v1/plugins/update-all":
						u, e, results := pm.UpdateAll(r.Context())
						json.NewEncoder(w).Encode(map[string]any{"updated": u, "errors": e, "results": results})
					case "/api/v1/plugins/check-updates":
						json.NewEncoder(w).Encode(map[string]any{"updates": pm.CheckUpdates(r.Context(), "")})
					default:
						http.NotFound(w, r)
					}
				}))
				defer srv.Close()
				if err := localserver.WriteState(db, localserver.State{Addr: srv.Listener.Addr().String(), PID: os.Getpid()}); err != nil {
					t.Fatal(err)
				}
				if runningPluginServerBase(db) == "" {
					t.Fatal("server not detected")
				}
			}
			var out bytes.Buffer
			if err := runPluginCheckCLI([]string{"--json"}, db, &out); err != nil {
				t.Fatal(err)
			}
			var checks []plugins.UpdateCheckItem
			if json.Unmarshal(out.Bytes(), &checks) != nil || len(checks) != 1 || !checks[0].Checkable {
				t.Fatal(out.String())
			}
			out.Reset()
			if err := runPluginUpdateCLI([]string{"sample", "--json"}, db, &out); err != nil {
				t.Fatal(err)
			}
			var single struct {
				ID     string
				Result plugins.PluginUpdateResult
			}
			if json.Unmarshal(out.Bytes(), &single) != nil || single.ID != "sample" || single.Result.Status != "unchanged" {
				t.Fatal(out.String())
			}
			out.Reset()
			if err := runPluginUpdateCLI([]string{"--all", "--json"}, db, &out); err != nil {
				t.Fatal(err)
			}
			var batch map[string]json.RawMessage
			if json.Unmarshal(out.Bytes(), &batch) != nil || batch["updated"] == nil || batch["errors"] == nil || !bytes.Contains(batch["results"], []byte("unchanged")) {
				t.Fatal(out.String())
			}
		})
	}
}

func TestPluginCheckCLIBundledOutput(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "test.db")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			return
		case "/api/v1/plugins/check-updates":
			json.NewEncoder(w).Encode(map[string]any{
				"updates": []plugins.UpdateCheckItem{
					{ID: "preinstalled", CurrentVersion: "1.1.0", SourceType: "bundled", Checkable: false, ChangeType: "none"},
					{ID: "manual-one", CurrentVersion: "0.9.0", SourceType: "manual", Checkable: false, ChangeType: "none"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	if err := localserver.WriteState(db, localserver.State{Addr: srv.Listener.Addr().String(), PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := runPluginCheckCLI(nil, db, &out); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	if !strings.Contains(text, "preinstalled") || !strings.Contains(text, "随安装包更新") {
		t.Fatalf("expected bundled plugin output to say 随安装包更新, got:\n%s", text)
	}
	for _, line := range strings.Split(text, "\n") {
		if strings.Contains(line, "preinstalled") && strings.Contains(line, "重新安装") {
			t.Fatalf("bundled plugin line must not suggest reinstall: %s", line)
		}
	}
	if !strings.Contains(text, "manual-one") || !strings.Contains(text, "无法自动检查，请重新安装") {
		t.Fatalf("expected non-bundled non-checkable plugin to keep reinstall hint, got:\n%s", text)
	}
}
