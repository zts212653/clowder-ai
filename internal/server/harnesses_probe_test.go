package server

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newIsolatedHarnessServer(t *testing.T) (*Server, *engine.Engine, string, string) {
	t.Helper()
	tmp := t.TempDir()
	homeDir, binDir := filepath.Join(tmp, "home"), filepath.Join(tmp, "bin")
	for _, d := range []string{homeDir, binDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for k, v := range map[string]string{
		"PATH": binDir, "HOME": homeDir, "USERPROFILE": homeDir,
		"XDG_DATA_HOME": filepath.Join(homeDir, ".local", "share"), "XDG_CONFIG_HOME": filepath.Join(homeDir, ".config"),
		"APPDATA": filepath.Join(homeDir, "AppData", "Roaming"), "LOCALAPPDATA": filepath.Join(homeDir, "AppData", "Local"),
	} {
		t.Setenv(k, v)
	}
	for _, k := range strings.Fields("CODEX_HOME CLAUDE_CONFIG_DIR GROK_HOME KIMI_SHARE_DIR GEMINI_CLI_HOME DSH_HOME DSH_DESKTOP_ROOT GROK_BIN_DIR KIMI_INSTALL_DIR NVM_DIR NVM_HOME NVM_SYMLINK FNM_DIR PNPM_HOME VOLTA_HOME NPM_CONFIG_PREFIX PI_CODING_AGENT_DIR ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY DEEPSEEK_API_KEY KIMI_API_KEY MOONSHOT_API_KEY XAI_API_KEY") {
		t.Setenv(k, "")
	}
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	return New(st, eng, reg), eng, homeDir, binDir
}

func fetchHarnessesHTTP(t *testing.T, srv *Server, url string) ([]runtime.DetectedHarness, time.Duration) {
	t.Helper()
	t0 := time.Now()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s status=%d body=%s", url, rec.Code, rec.Body.String())
	}
	var resp struct {
		Harnesses []runtime.DetectedHarness `json:"harnesses"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode %s: %v", url, err)
	}
	return resp.Harnesses, time.Since(t0)
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesSlowProbeDoesNotBlockHTTP(t *testing.T) {
	srv, _, homeDir, binDir := newIsolatedHarnessServer(t)

	// Seed a devin credential file so checkDevinAuth also hits the 10s slow binary.
	credPath := runtime.DevinCredPath()
	if credPath == "" {
		credPath = filepath.Join(homeDir, ".local", "share", "devin", "credentials.toml")
	}
	if err := os.MkdirAll(filepath.Dir(credPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(credPath, []byte("api_key = \"test-key\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ext, slowScript := "", "#!/bin/sh\nexec \"/bin/sleep\" 10\n"
	if goruntime.GOOS != "windows" {
		if p, err := exec.LookPath("sleep"); err == nil && p != "" {
			slowScript = "#!/bin/sh\nexec \"" + p + "\" 10\n"
		}
	} else {
		ext, slowScript = ".cmd", "@echo off\r\n%SystemRoot%\\System32\\ping.exe -n 11 127.0.0.1 >nul\r\n"
	}
	if err := os.WriteFile(filepath.Join(binDir, "devin"+ext), []byte(slowScript), 0o755); err != nil {
		t.Fatal(err)
	}

	maxDur := 300 * time.Millisecond
	if goruntime.GOOS == "windows" {
		maxDur = 800 * time.Millisecond
	}
	for _, url := range []string{"/api/v1/harnesses", "/api/v1/harnesses?refresh=1"} {
		list, elapsed := fetchHarnessesHTTP(t, srv, url)
		if elapsed >= maxDur {
			t.Fatalf("GET %s blocked for %v while 10s slow CLI was probing (want <%v)", url, elapsed, maxDur)
		}
		var devin runtime.DetectedHarness
		for _, h := range list {
			if h.ID == "devin" {
				devin = h
			}
		}
		if !devin.Installed || len(devin.ModelOptions) == 0 || devin.AuthStatus == runtime.AuthStateLoggedOut {
			t.Fatalf("GET %s returned degraded devin skeleton: %+v", url, devin)
		}
	}

	tClose := time.Now()
	if err := srv.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if closeDur := time.Since(tClose); closeDur >= 3*time.Second {
		t.Fatalf("Close took %v to reap slow probe", closeDur)
	}
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesConcurrentSingleflightAndAgentsChanged(t *testing.T) {
	srv, eng, _, _ := newIsolatedHarnessServer(t)
	defer srv.Close()

	var detectCalls atomic.Int32
	started, release := make(chan struct{}, 1), make(chan struct{})
	srv.harnessState.detectFn = func(ctx context.Context) []runtime.DetectedHarness {
		detectCalls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-ctx.Done():
			return nil
		}
		return []runtime.DetectedHarness{{ID: "claude", Installed: true, Version: "v9.9.9", Models: []string{"claude-live"}, ModelOptions: []runtime.ModelOption{{ID: "claude-live"}}, ModelsSource: "live", AuthStatus: runtime.AuthStateLoggedIn}}
	}

	evCh, unsub := eng.Broker().Subscribe("*")
	defer unsub()

	const n = 12
	var wg sync.WaitGroup
	t0 := time.Now()
	for i := 0; i < n; i++ {
		wg.Add(1)
		url := "/api/v1/harnesses"
		if i%2 == 1 {
			url = "/api/v1/harnesses?refresh=1"
		}
		go func(u string) {
			defer wg.Done()
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
			if rec.Code != http.StatusOK {
				t.Errorf("GET %s status=%d", u, rec.Code)
			}
		}(url)
	}
	wg.Wait()
	if dur := time.Since(t0); dur >= 3*time.Second {
		t.Fatalf("%d concurrent requests blocked for %v", n, dur)
	}
	<-started
	if got := detectCalls.Load(); got != 1 {
		t.Fatalf("singleflight triggered %d probes across %d requests, want 1", got, n)
	}

	close(release)
	select {
	case ev := <-evCh:
		if ev.Type != "agents_changed" {
			t.Fatalf("expected agents_changed broadcast, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for agents_changed broadcast")
	}

	warm, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	if len(warm) != 1 || warm[0].Version != "v9.9.9" || warm[0].ModelsSource != "live" || detectCalls.Load() != 1 {
		t.Fatalf("warm cache mismatch (calls=%d): %+v", detectCalls.Load(), warm)
	}
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesAllBuiltinSpecsAuthAndModelsComplete(t *testing.T) {
	srv, _, _, _ := newIsolatedHarnessServer(t)
	defer srv.Close()

	specs := runtime.BuiltinSpecs()
	if len(specs) < 10 {
		t.Fatalf("expected >=10 builtin specs, got %d", len(specs))
	}
	srv.harnessState.detectFn = func(context.Context) []runtime.DetectedHarness {
		out := make([]runtime.DetectedHarness, len(specs))
		for i, sp := range specs {
			modelID := sp.ID + "-live-model"
			out[i] = runtime.DetectedHarness{
				ID: sp.ID, Label: sp.Label, Binary: sp.Binary, Installed: true, Version: "v1.0.0",
				Models: []string{modelID}, ModelOptions: []runtime.ModelOption{{ID: modelID, Label: modelID}},
				ModelsSource: "live", AuthStatus: runtime.AuthStateLoggedIn,
			}
		}
		return out
	}

	// Cold request returns complete skeleton for all builtin specs; after background probe, cache has all live auth+models.
	cold, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	if len(cold) < len(specs) {
		t.Fatalf("cold skeleton count=%d, want >=%d", len(cold), len(specs))
	}
	srv.lifecycle.bgWG.Wait()

	warm, _ := fetchHarnessesHTTP(t, srv, "/api/v1/harnesses")
	byID := make(map[string]runtime.DetectedHarness, len(warm))
	for _, h := range warm {
		byID[h.ID] = h
	}
	for _, sp := range specs {
		h, ok := byID[sp.ID]
		if !ok || !h.Installed || h.AuthStatus != runtime.AuthStateLoggedIn || h.ModelsSource != "live" || len(h.ModelOptions) == 0 {
			t.Fatalf("builtin CLI %q incomplete after probe: %+v", sp.ID, h)
		}
	}
}

func serveFakeJSONRPC(handle func(method string) string) int {
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(sc.Bytes(), &req) != nil || len(req.ID) == 0 {
			continue
		}
		if req.Method == "initialize" {
			_, _ = os.Stdout.WriteString(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,"result":{"protocolVersion":1}}` + "\n")
			continue
		}
		if body := handle(req.Method); body != "" {
			_, _ = os.Stdout.WriteString(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,` + body + "}\n")
		}
	}
	return 0
}

// runManagedProbeCLIHelper acts as a cross-platform fake agy/codex CLI
// intercepted in TestMain before IsolateTestHome overrides HOME.
func runManagedProbeCLIHelper(cli string) int {
	args := os.Args[1:]
	home := os.Getenv("HOME")
	if home == "" {
		home = os.Getenv("USERPROFILE")
	}
	switch cli {
	case "agy":
		if len(args) >= 2 && args[0] == "login" && args[1] == "--status" {
			tokPath := filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
			if raw, err := os.ReadFile(tokPath); err == nil && strings.Contains(string(raw), "vault-agy-tok") {
				_, _ = os.Stdout.WriteString("Signed in as vault-agy@example.com (Google OAuth).\n")
				return 0
			}
			_, _ = os.Stdout.WriteString("Not signed in.\n")
			return 1
		}
		if len(args) >= 1 && args[0] == "acp" {
			var gdir string
			for i := 0; i+1 < len(args); i++ {
				if args[i] == "--gemini-dir" {
					gdir = args[i+1]
				}
			}
			hasTok := gdir != "" && func() bool {
				raw, err := os.ReadFile(filepath.Join(gdir, "antigravity-cli", "antigravity-oauth-token"))
				return err == nil && strings.Contains(string(raw), "vault-agy-tok")
			}()
			return serveFakeJSONRPC(func(method string) string {
				if method != "session/new" {
					return ""
				}
				if !hasTok {
					return `"error":{"code":-32000,"message":"not signed in"}`
				}
				return `"result":{"sessionId":"s1","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini Neon"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]}]}`
			})
		}
	case "codex":
		codexHome := os.Getenv("CODEX_HOME")
		if codexHome == "" {
			codexHome = filepath.Join(home, ".codex")
		}
		raw, _ := os.ReadFile(filepath.Join(codexHome, "auth.json"))
		hasTok := strings.Contains(string(raw), "vault-codex-tok")
		unknownTok := strings.Contains(string(raw), "unknown-codex-tok")
		if len(args) >= 2 && args[0] == "login" && args[1] == "status" {
			if hasTok {
				_, _ = os.Stdout.WriteString("Logged in using ChatGPT\n")
				return 0
			}
			if unknownTok {
				return 1 // silent failure -> AuthStateUnknown
			}
			_, _ = os.Stdout.WriteString("Not logged in\n")
			return 1
		}
		if len(args) >= 1 && args[0] == "app-server" {
			return serveFakeJSONRPC(func(method string) string {
				if method == "config/read" {
					return `"result":{"config":{}}`
				}
				if method != "model/list" {
					return ""
				}
				modelID := "gpt-default-logged-out"
				if hasTok {
					modelID = "gpt-vault-account-model"
				}
				return `"result":{"data":[{"id":"` + modelID + `","model":"` + modelID + `","displayName":"` + modelID + `","isDefault":true}]}`
			})
		}
	}
	return 1
}

func writeHelperCLIWrapper(t *testing.T, dir, cli string) {
	t.Helper()
	if goruntime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		body := "@echo off\r\nset GO_WANT_MANAGED_PROBE_CLI=" + cli + "\r\n\"" + exe + "\" %*\r\n"
		if err := os.WriteFile(filepath.Join(dir, cli+".cmd"), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		return
	}
	// Pure POSIX sh avoids exec'ing the ~65MB -race test binary repeatedly on Unix.
	var body string
	switch cli {
	case "agy":
		body = `#!/bin/sh
has_tok() {
  [ -f "$1" ] || return 1
  while IFS= read -r l || [ -n "$l" ]; do
    case "$l" in *vault-agy-tok*) return 0;; esac
  done < "$1"
  return 1
}
extract_id() {
  rest="${1#*\"id\":}"
  [ "$rest" = "$1" ] && return 1
  rest="${rest%%,*}"
  rest="${rest%%\}*}"
  printf '%s' "$rest"
}
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  if has_tok "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then
    printf 'Signed in as vault-agy@example.com (Google OAuth).\n'
    exit 0
  fi
  printf 'Not signed in.\n'
  exit 1
fi
if [ "$1" = "acp" ]; then
  gdir=""
  shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "--gemini-dir" ] && [ $# -ge 2 ]; then gdir="$2"; shift 2; continue; fi
    shift
  done
  ok=0
  [ -n "$gdir" ] && has_tok "$gdir/antigravity-cli/antigravity-oauth-token" && ok=1
  while IFS= read -r line; do
    id="$(extract_id "$line")" || continue
    case "$line" in
      *'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\n' "$id" ;;
      *'"session/new"'*)
        if [ "$ok" = "1" ]; then
          printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1","configOptions":[{"id":"model","category":"model","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini Neon"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"}]},{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"high"}]}]}}\n' "$id"
        else
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"not signed in"}}\n' "$id"
        fi ;;
    esac
  done
  exit 0
fi
exit 1
`
	case "codex":
		body = `#!/bin/sh
ch="${CODEX_HOME:-$HOME/.codex}"
has_tok=0; unk_tok=0
if [ -f "$ch/auth.json" ]; then
  while IFS= read -r l || [ -n "$l" ]; do
    case "$l" in *vault-codex-tok*) has_tok=1;; esac
    case "$l" in *unknown-codex-tok*) unk_tok=1;; esac
  done < "$ch/auth.json"
fi
extract_id() {
  rest="${1#*\"id\":}"
  [ "$rest" = "$1" ] && return 1
  rest="${rest%%,*}"
  rest="${rest%%\}*}"
  printf '%s' "$rest"
}
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  [ "$has_tok" = "1" ] && { printf 'Logged in using ChatGPT\n'; exit 0; }
  [ "$unk_tok" = "1" ] && exit 1
  printf 'Not logged in\n'; exit 1
fi
if [ "$1" = "app-server" ]; then
  mid="gpt-default-logged-out"
  [ "$has_tok" = "1" ] && mid="gpt-vault-account-model"
  while IFS= read -r line; do
    id="$(extract_id "$line")" || continue
    case "$line" in
      *'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\n' "$id" ;;
      *'"model/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"data":[{"id":"%s","model":"%s","displayName":"%s","isDefault":true}]}}\n' "$id" "$mid" "$mid" "$mid" ;;
      *'"config/read"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"config":{}}}\n' "$id" ;;
    esac
  done
  exit 0
fi
exit 1
`
	default:
		t.Fatalf("unsupported helper cli %q", cli)
	}
	if err := os.WriteFile(filepath.Join(dir, cli), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

// serial: mutates process PATH/HOME via newIsolatedHarnessServer
func TestHarnessesFallbackToManagedVaultAccounts(t *testing.T) {
	srv, _, _, binDir := newIsolatedHarnessServer(t)
	defer srv.Close()

	writeHelperCLIWrapper(t, binDir, "agy")
	writeHelperCLIWrapper(t, binDir, "codex")

	vaultPath := filepath.Join(t.TempDir(), "accounts.json")
	mgr := accounts.NewManager(vaultPath)
	srv.SetAccountsManager(mgr)

	// 1. Clean host with empty vault -> both logged_out; agy falls back to static models.
	if _, err := srv.getHarnesses(context.Background(), true); err != nil {
		t.Fatalf("getHarnesses (empty vault): %v", err)
	}
	m0 := srv.snapshotHarnessesMap()
	if m0["antigravity"].AuthStatus != runtime.AuthStateLoggedOut || m0["antigravity"].ModelsSource != "fallback" {
		t.Fatalf("empty vault antigravity = %+v, want logged_out + fallback", m0["antigravity"])
	}
	if m0["codex"].AuthStatus != runtime.AuthStateLoggedOut || len(m0["codex"].Models) == 0 || m0["codex"].Models[0] != "gpt-default-logged-out" {
		t.Fatalf("empty vault codex = %+v, want logged_out + default model", m0["codex"])
	}

	// 2. Managed account whose CheckAuth returns unknown must NOT be promoted via live models alone.
	unknownVault := `{"version":1,"accounts":[{"id":"codex-unknown","adapter":"codex","user":"u@example.com","source":"oauth","authKind":"oauth","inPool":true,"auth":{"tokens":{"access_token":"unknown-codex-tok","refresh_token":"r"}}}]}`
	if err := os.WriteFile(vaultPath, []byte(unknownVault), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.getHarnesses(context.Background(), true); err != nil {
		t.Fatalf("getHarnesses (unknown auth): %v", err)
	}
	if got := srv.snapshotHarnessesMap()["codex"]; got.AuthStatus != runtime.AuthStateLoggedOut {
		t.Fatalf("unknown-auth codex was mispromoted to %q (models=%v)", got.AuthStatus, got.Models)
	}

	// 3. Valid managed vault accounts (host HOME remains logged out).
	vaultData := `{"version":1,"accounts":[` +
		`{"id":"antigravity-vault1","adapter":"antigravity","user":"vault-agy@example.com","email":"vault-agy@example.com","source":"oauth","authKind":"oauth","inPool":true,"auth":{"access_token":"vault-agy-tok","id_token_email":"vault-agy@example.com"}},` +
		`{"id":"codex-vault1","adapter":"codex","user":"vault-codex@example.com","email":"vault-codex@example.com","source":"oauth","authKind":"oauth","inPool":true,"auth":{"tokens":{"access_token":"vault-codex-tok","refresh_token":"vault-codex-ref"}}},` +
		`{"id":"codex-vault2","adapter":"codex","user":"vault-codex2@example.com","email":"vault-codex2@example.com","source":"oauth","authKind":"oauth","inPool":true,"auth":{"tokens":{"access_token":"vault-codex-tok","refresh_token":"vault-codex-ref"}}}` +
		`]}`
	if err := os.WriteFile(vaultPath, []byte(vaultData), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := srv.getHarnesses(context.Background(), true); err != nil {
		t.Fatalf("getHarnesses (with vault): %v", err)
	}
	m1 := srv.snapshotHarnessesMap()
	agy := m1["antigravity"]
	if agy.AuthStatus != runtime.AuthStateLoggedIn || agy.ModelsSource != "live" || agy.DefaultModel != "gemini-4-neon" || len(agy.Models) != 2 {
		t.Fatalf("managed vault antigravity = %+v, want logged_in + live models", agy)
	}
	codex := m1["codex"]
	if codex.AuthStatus != runtime.AuthStateLoggedIn || codex.ModelsSource != "live" || len(codex.Models) != 1 || codex.Models[0] != "gpt-vault-account-model" {
		t.Fatalf("managed vault codex = %+v, want logged_in + vault account models", codex)
	}

	// 4. Readiness keeps unbound members unavailable while host is logged out, and bound members ready.
	eval := srv.EvaluateAgentsReadiness(context.Background(), []store.Agent{
		{ID: "unbound-agy", Adapter: "antigravity"},
		{ID: "bound-agy", Adapter: "antigravity", AccountID: "antigravity-vault1"},
	})
	if !eval[0].RuntimeUnavailable || eval[1].RuntimeUnavailable {
		t.Fatalf("readiness mismatch: unbound.unavail=%v bound.unavail=%v", eval[0].RuntimeUnavailable, eval[1].RuntimeUnavailable)
	}

	// 5. Host logged_in + fallback must NOT borrow another managed account's models.
	hostOnly := []runtime.DetectedHarness{{ID: "antigravity", Installed: true, Path: agy.Path, AuthStatus: runtime.AuthStateLoggedIn, AuthAccount: "host@example.com", ModelsSource: "fallback"}}
	srv.enrichHarnessesFromManagedAccounts(context.Background(), hostOnly)
	if hostOnly[0].ModelsSource != "fallback" || hostOnly[0].AuthAccount != "host@example.com" {
		t.Fatalf("host logged_in harness borrowed managed models: %+v", hostOnly[0])
	}

	// 6. Removing codex-vault1 preserves sibling codex-vault2 failure/quota state and resets stale cache models.
	sibling := store.Agent{ID: "sib", Adapter: "codex", AccountID: "codex-vault2"}
	srv.ReportAgentAuthFailure(sibling, "sibling auth err")
	srv.ReportAgentQuotaExhausted(sibling, "sibling quota")
	if err := mgr.Remove(context.Background(), "codex-vault1"); err != nil {
		t.Fatalf("Remove codex-vault1: %v", err)
	}
	if _, ok := srv.snapshotAuthFailures()[makeAuthFailureKey("codex", "codex-vault2")]; !ok {
		t.Fatal("removing codex-vault1 cleared sibling codex-vault2 auth failure")
	}
	if _, ok := srv.snapshotQuotaExhaustions(time.Now().UTC())[memberQuotaFailureKey(sibling)]; !ok {
		t.Fatal("removing codex-vault1 cleared sibling codex-vault2 quota cooldown")
	}
	// Superseding resets stale default/model catalog back to fallback skeleton while keeping Installed.
	srv.supersedeHarnessesProbeForAdapter("antigravity")
	resetAgy := srv.snapshotHarnessesMap()["antigravity"]
	if !resetAgy.Installed || resetAgy.ModelsSource != "fallback" || resetAgy.DefaultModel != "" {
		t.Fatalf("supersede left stale antigravity cache: %+v", resetAgy)
	}
	// Stale auto-provision binding for removed codex-vault1 must be rejected.
	if n := srv.maybeAutoProvisionAgentsWithAccounts(context.Background(), []string{"codex"}, map[string]string{"codex": "codex-vault1"}); n != 0 {
		t.Fatalf("stale removed account auto-provisioned %d agents, want 0", n)
	}
}
