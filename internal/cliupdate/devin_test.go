package cliupdate

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type devinTransport struct{ base string }

func (d devinTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	req, err := http.NewRequestWithContext(r.Context(), r.Method, d.base+r.URL.RequestURI(), r.Body)
	if err != nil {
		return nil, err
	}
	req.Host = r.URL.Host
	return http.DefaultTransport.RoundTrip(req)
}

func TestDevinUpgrade(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		marker, suffix, host, script, extra string
		badHash                             bool
	}{
		{"irm-iex", "", "static.devin.ai", "https://cli.devin.ai/install.ps1", "", false},
		{"irm-iex-enterprise", "-enterprise", "static.devinenterprise.com", "https://cli.devinenterprise.com/install.ps1", "", false},
		{"irm-iex-windsurfcom", "-windsurfcom", "static.windsurf.com", "https://static.windsurf.com/cli/setup-windsurfcom.ps1", "", false},
		{"irm-iex", "", "static.devin.ai", "https://cli.devin.ai/install.ps1", "../escape", false},
		{"irm-iex", "", "static.devin.ai", "https://cli.devin.ai/install.ps1", "", true},
	} {
		t.Run(tc.marker+tc.extra, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "AppData/Local/devin/cli")
			bin := filepath.Join(root, "bin/devin.exe")
			helper := filepath.Join(root, "libexec/devin-telemetry.exe")
			mustWriteFile(t, bin, "3000.17.19")
			mustWriteFile(t, helper, "old")
			mustWriteFile(t, root+"/distribution", tc.marker)
			_, plan := DetectInstallPlan(t.Context(), builtinSpecDefs()["devin"], bin, "")
			if plan == nil || plan.CommandString() != "irm "+tc.script+" | iex" {
				t.Fatalf("fallback: %+v", plan)
			}
			var buf bytes.Buffer
			z := zip.NewWriter(&buf)
			for _, name := range []string{"bin/devin.exe", "libexec/devin-telemetry.exe", tc.extra} {
				if name == "" {
					continue
				}
				w, e := z.Create(name)
				if e != nil {
					t.Fatal(e)
				}
				fmt.Fprint(w, "3000.17.20")
			}
			if e := z.Close(); e != nil {
				t.Fatal(e)
			}
			hash := sha256.Sum256(buf.Bytes())
			if tc.badHash {
				hash[0] ^= 1
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/current/manifest" + tc.suffix + ".json":
					if r.Host != tc.host {
						t.Errorf("manifest host %q, want %q", r.Host, tc.host)
					}
					fmt.Fprintf(w, `{"version":"3000.17.20","platforms":{"x86_64-pc-windows":{"url":"https://static.devin.ai/cli/bundle.zip","sha256":"%x"},"aarch64-pc-windows":{"url":"https://static.devin.ai/cli/bundle.zip","sha256":"%x"}}}`, hash, hash)
				case "/cli/bundle.zip":
					w.Write(buf.Bytes())
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			m := NewManager(Options{HTTPClient: &http.Client{Transport: devinTransport{srv.URL}}})
			m.resolveBinFn = func(Spec) (string, bool) { return bin, true }
			m.probeVersionFn = func(context.Context, string, []string) (string, int, error) {
				b, e := os.ReadFile(bin)
				return "devin " + string(b), 0, e
			}
			st, e := m.UpdateOne(context.Background(), "devin", true)
			b, _ := os.ReadFile(bin)
			h, _ := os.ReadFile(helper)
			if tc.badHash || tc.extra != "" {
				if e == nil || string(b) != "3000.17.19" || string(h) != "old" {
					t.Fatalf("unsafe update: %s %s %v", b, h, e)
				}
			} else if e != nil || st.Version != "3000.17.20" || st.Latest != st.Version || string(h) != st.Version {
				t.Fatalf("%+v %v", st, e)
			}
		})
	}
}

func TestDevinRollback(t *testing.T) {
	t.Parallel()
	root, stage := t.TempDir(), t.TempDir()
	mustWriteFile(t, root+"/helper", "old")
	mustWriteFile(t, stage+"/helper", "new")
	if replaceDevinFiles(root, stage, []string{"helper", "missing"}) == nil {
		t.Fatal("accepted missing entry")
	}
	if b, _ := os.ReadFile(root + "/helper"); string(b) != "old" {
		t.Fatal("failed rollback")
	}
}

func TestBuiltinInstallPaths(t *testing.T) {
	home := t.TempDir()
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	t.Setenv("KIMI_INSTALL_DIR", filepath.Join(home, ".kimi-code"))
	paths := map[string][]string{
		"claude":      {".local/share/claude/versions/2.1.341", ".local/bin/claude.exe"},
		"codex":       {".codex/packages/standalone/current/codex", "AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"},
		"antigravity": {".local/bin/agy", "AppData/Local/agy/bin/agy.exe"},
		"pi":          {".pi/agent/bin/pi", ".pi/agent/bin/pi.exe"},
		"kimi":        {".kimi-code/bin/kimi", ".kimi-code/bin/kimi.exe"},
		"grok":        {".grok/bin/grok", ".grok/bin/grok.exe"},
		"opencode":    {".opencode/bin/opencode", ".opencode/bin/opencode.exe"},
		"devin":       {".local/share/devin/cli/_versions/3000.17.20/bin/devin", "AppData/Local/devin/cli/bin/devin.exe"},
		"copilot":     {".local/bin/copilot", ".copilot/bin/copilot.exe"},
		"cursor":      {".local/bin/cursor-agent", "AppData/Local/cursor-agent/cursor-agent.exe"},
		"trae":        {".local/bin/traecli", "AppData/Local/Programs/TraeCLI/bin/traex.exe"},
		"codearts":    {".codeartsdoer/installers/bin/codearts", ".codeartsdoer/installers/bin/codearts.exe"},
	}
	mustWriteFile(t, home+"/bin/npm", "")
	mustWriteFile(t, home+"/lib/npm.cmd", "")
	for _, sp := range BuiltinSpecs() {
		list := paths[sp.ID]
		if sp.ID == "deepseek" || sp.ID == "gemini" || sp.ID == "qwen" || sp.ID == "codebuddy" {
			list = []string{"lib/node_modules/" + sp.NPM[0] + "/bin/" + sp.Binary}
		}
		if len(list) == 0 {
			t.Errorf("missing paths for %s", sp.ID)
		}
		for _, rel := range list {
			bin := filepath.Join(home, rel)
			mustWriteFile(t, bin, "")
			_, p := DetectInstallPlan(context.Background(), sp, bin, "")
			if p == nil || p.Via == "unknown" || p.CommandString() == "" || len(p.Cmd) == 0 && p.UpgradeFn == nil {
				t.Errorf("%s: %+v", rel, p)
			}
		}
	}
	if !strings.Contains(strings.Join(buildInstallEnv(""), "\n"), "CODEX_NON_INTERACTIVE=1") {
		t.Fatal("interactive Codex install")
	}
}

func TestDevinUnixDistribution(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "xdg/devin/cli")
	version := filepath.Join(root, "_versions/3000.17.19")
	bin := filepath.Join(version, "bin/devin")
	mustWriteFile(t, bin, "stub")
	mustWriteFile(t, root+"/distribution", "curl-bash-enterprise")
	mustWriteFile(t, version+"/distribution", "curl-bash-windsurfcom")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "static.windsurf.com" || r.URL.Path != "/cli/current/manifest-windsurfcom.json" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, `{"version":"3000.17.20","platforms":{"x86_64-unknown-linux":{"url":"https://static.devin.ai/cli/3000.17.20/devin-3000.17.20-x86_64-unknown-linux.tar.gz","sha256":"a78743a1469192f4d747a6bda4b20781b86d1c7820a4f85012eccb0e11edec18"}}}`)
	}))
	defer srv.Close()
	_, p := DetectInstallPlan(context.Background(), builtinSpecDefs()["devin"], bin, "")
	if p == nil || p.CommandString() != "devin update" || p.LatestFn == nil {
		t.Fatal(p)
	}
	v, e := p.LatestFn(context.Background(), &http.Client{Transport: devinTransport{srv.URL}})
	if e != nil || v != "3000.17.20" {
		t.Fatal(v, e)
	}
}

func TestDevinFederal(t *testing.T) {
	t.Parallel()
	for _, marker := range []string{"irm-iex-federal", "curl-bash-federal"} {
		root := filepath.Join(t.TempDir(), "AppData/Local/devin/cli")
		bin := filepath.Join(root, "bin/devin.exe")
		if marker == "curl-bash-federal" {
			root = filepath.Join(root, "_versions/3000.17.19")
			bin = filepath.Join(root, "bin/devin")
		}
		mustWriteFile(t, bin, "stub")
		mustWriteFile(t, root+"/distribution", marker)
		_, p := DetectInstallPlan(t.Context(), builtinSpecDefs()["devin"], bin, "")
		if p == nil || p.LatestFn != nil || p.UpgradeFn != nil || len(p.Cmd) == 0 {
			t.Fatalf("%s: %+v", marker, p)
		}
	}
}

func TestDevinStandaloneBundleWithStaleBackup(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	bin := filepath.Join(root, "bin/devin.exe")
	mustWriteFile(t, bin, "old")
	// Non-empty directory keeps the legacy backup name unavailable on all OSes.
	mustWriteFile(t, bin+".old/locked", "busy")
	mustWriteFile(t, bin+".old.previous", "stale")
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	w, err := z.Create("bin/devin.exe")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprint(w, "new")
	if err = z.Close(); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(buf.Bytes()) }))
	defer srv.Close()
	asset := struct{ URL, SHA256 string }{srv.URL, fmt.Sprintf("%x", sha256.Sum256(buf.Bytes()))}
	m := devinManifest{Version: "3000.17.20", Platforms: map[string]struct{ URL, SHA256 string }{"x86_64-pc-windows": asset, "aarch64-pc-windows": asset}}
	if err = upgradeDevinWindows(t.Context(), srv.Client(), root, m, func(string, int) {}); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(bin); err != nil || string(b) != "new" {
		t.Fatal(string(b), err)
	}
	if _, err = os.Stat(bin + ".old.previous"); !os.IsNotExist(err) {
		t.Fatal("stale backup retained")
	}
}

func TestUnknownSizeDownloadRejectsOversizedResponse(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "536870913")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	dest := filepath.Join(t.TempDir(), "bundle.zip")
	if err := downloadFileWithSHA256(t.Context(), srv.Client(), srv.URL, dest, 0, "", nil); err == nil {
		t.Fatal("accepted oversized response")
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatal("created oversized file")
	}
}
