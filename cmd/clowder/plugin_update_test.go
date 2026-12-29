package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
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

func TestPluginCheckCLINonCheckableOutput(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "test.db")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			return
		case "/api/v1/plugins/check-updates":
			json.NewEncoder(w).Encode(map[string]any{
				"updates": []plugins.UpdateCheckItem{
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
	if !strings.Contains(text, "manual-one") || !strings.Contains(text, "无法自动检查，请重新安装") {
		t.Fatalf("expected non-checkable plugin to keep reinstall hint, got:\n%s", text)
	}
}

func TestPluginCLIFlagsAfterPositional(t *testing.T) {
	t.Parallel()
	src := t.TempDir()
	for _, id := range []string{"alpha", "beta"} {
		dir := filepath.Join(src, "plugins", id)
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		manifest := fmt.Sprintf(`{"schemaVersion":1,"id":%[1]q,"binary":{"name":%[1]q},"runtime":{"protocol":"acp"},"version":"1.0.0","name":%[1]q}`, id)
		if err := os.WriteFile(filepath.Join(dir, plugins.ManifestFileName), []byte(manifest), 0644); err != nil {
			t.Fatal(err)
		}
	}
	db, fallback := filepath.Join(t.TempDir(), "test.db"), filepath.Join(t.TempDir(), "fallback.db")
	installed := func(path string) string {
		var ids []string
		for _, p := range plugins.NewManager(plugins.DefaultPluginsDir(path), nil).Reload() {
			ids = append(ids, fmt.Sprintf("%s:%t", p.ID, p.Enabled))
		}
		return strings.Join(ids, " ")
	}
	for _, step := range []struct {
		args []string
		want string
	}{
		{[]string{"install", src, "--only", "beta", "--data", db}, "beta:true"},
		{[]string{"disable", "beta", "--data", db}, "beta:false"},
		{[]string{"enable", "beta", "--data=" + db}, "beta:true"},
		{[]string{"install", src, "--path", "plugins/alpha", "--data", db}, "alpha:true beta:true"},
		{[]string{"update", "--data", db, "alpha", "--json"}, "alpha:true beta:true"},
		{[]string{"remove", "beta", "--data", db}, "alpha:true"},
	} {
		var out bytes.Buffer
		if err := runPluginCLI(step.args, fallback, &out); err != nil {
			t.Fatalf("plugin %v: %v", step.args, err)
		}
		if got := installed(db); got != step.want {
			t.Fatalf("plugin %v: installed = %q, want %q", step.args, got, step.want)
		}
		if step.args[0] == "update" && !json.Valid(out.Bytes()) {
			t.Fatalf("plugin %v ignored --json:\n%s", step.args, out.String())
		}
	}
	for _, args := range [][]string{
		{"install", src, "--onyl", "beta", "--data", db},
		{"remove", "alpha", "--dta", db},
	} {
		if err := runPluginCLI(args, db, io.Discard); err == nil {
			t.Fatalf("plugin %v must reject the unknown flag", args)
		}
	}
	if got := installed(db); got != "alpha:true" {
		t.Fatalf("rejected commands changed plugins: %q", got)
	}
	if got := installed(fallback); got != "" {
		t.Fatalf("commands touched the default data path: %q", got)
	}
}

func TestPluginDiscoverCLIInstalledAndUpdateStatus(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "test.db")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			return
		case "/api/v1/plugins/discover":
			json.NewEncoder(w).Encode(plugins.DiscoverResponse{
				Topic:  plugins.DiscoverTopic,
				Source: "catalog",
				Plugins: []plugins.DiscoveredPlugin{
					{ID: "demo-outdated", Name: "Demo Outdated", Version: "1.6.10", Repo: "acme/demo-outdated", Installed: true, InstalledVersion: "1.6.8"},
					{ID: "demo-current", Name: "Demo Current", Version: "1.6.10", Repo: "acme/demo-current", Installed: true, InstalledVersion: "1.6.10"},
					{ID: "demo-nover", Name: "Demo NoVer", Version: "1.0.0", Repo: "acme/demo-nover", Installed: true},
					{ID: "demo-fresh", Name: "Demo Fresh", Version: "2.0.0", Repo: "acme/demo-fresh"},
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
	if err := runPluginDiscoverCLI(nil, db, &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	wantByID := map[string]string{
		"demo-outdated": "[可更新 v1.6.8 → v1.6.10]",
		"demo-current":  "[已安装 v1.6.10]",
		"demo-nover":    "[已安装]",
	}
	seen := map[string]bool{}
	for _, line := range lines {
		for id, want := range wantByID {
			if strings.HasPrefix(line, id) {
				seen[id] = true
				if !strings.Contains(line, want) {
					t.Fatalf("line for %s = %q, want substring %q", id, line, want)
				}
			}
		}
		if strings.HasPrefix(line, "demo-fresh") {
			seen["demo-fresh"] = true
			if strings.Contains(line, "[已安装") || strings.Contains(line, "[可更新") {
				t.Fatalf("uninstalled plugin must not show installed/update badge: %q", line)
			}
		}
	}
	for _, id := range []string{"demo-outdated", "demo-current", "demo-nover", "demo-fresh"} {
		if !seen[id] {
			t.Fatalf("missing output line for %s in:\n%s", id, out.String())
		}
	}
}
