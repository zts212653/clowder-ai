package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type writeContractEnv struct {
	srv       *Server
	st        *store.Store
	eng       *engine.Engine
	libMgr    *library.Manager
	acctMgr   *accounts.Manager
	homeDir   string
	projDir   string
	project   store.Project
	agent     store.Agent
	topic     store.Topic
	schedule  store.Schedule
	approval  store.Approval
	ingress   store.IngressSource
	memItemID string
}

func newWriteContractEnv(t *testing.T) *writeContractEnv {
	t.Helper()
	homeDir := t.TempDir()
	projDir := filepath.Join(homeDir, "repo-alpha")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(homeDir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("clowder", "http://127.0.0.1:3030", dbPath)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })

	libMgr := library.NewManager(filepath.Join(homeDir, "library"), library.Options{
		HomeDir:     homeDir,
		DisablePATH: true,
	})
	srv.SetLibraryManager(libMgr)

	acctMgr := accounts.NewManager(filepath.Join(homeDir, "vault.json"))
	srv.SetAccountsManager(acctMgr)

	compMgr := companion.NewManager(filepath.Join(homeDir, "companion"), st, eng, reg)
	srv.SetCompanionManager(compMgr)
	srv.SetMemoryDir(filepath.Join(homeDir, "memory"))

	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	srv.osHooks.detectBrowsers = func() []browser.BrowserInfo { return nil }
	srv.updateState.cliMgr = cliupdate.NewManager(cliupdate.Options{
		Specs: []cliupdate.Spec{
			{
				ID:            "qa-cli",
				Label:         "QA CLI",
				Binary:        "qa-cli-missing-bin",
				InstallHint:   "qa-cli-missing-bin",
				NativeSource:  "example.com",
				NativeInstall: func(context.Context, *http.Client, func(string, int)) error { return nil },
			},
		},
		OnChange: srv.publishCLIUpdateState,
	})

	ctx := context.Background()
	proj, err := st.EnsureProject(ctx, "Alpha", projDir)
	if err != nil {
		t.Fatal(err)
	}
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:          "agent-alpha",
		Name:        "alpha",
		DisplayName: "Alpha Cat",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:       "Contract Topic",
		Status:      store.TopicIdle,
		LeadAgentID: ag.ID,
	}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "Daily Check",
		CronExpr:     "0 9 * * *",
		Timezone:     "UTC",
		Prompt:       "check status",
		Enabled:      true,
		ProjectPaths: []string{projDir},
		TopicMode:    store.ScheduleTopicNew,
		AgentIDs:     []string{ag.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	apr, err := eng.CreateApproval(ctx, engine.CreateApprovalInput{
		TopicID:     tp.ID,
		FromAgentID: ag.ID,
		Kind:        store.ApprovalKindDecision,
		ActionType:  "decision.choice",
		Title:       "Pick one",
		Options: []store.ApprovalOption{
			{ID: "a", Label: "A"},
			{ID: "b", Label: "B"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	src, err := st.CreateIngressSource(ctx, store.IngressSourceSecret{
		IngressSource: store.IngressSource{
			ID:          "hook-alpha",
			Name:        "Hook Alpha",
			Enabled:     true,
			DefaultMode: store.EventModeWake,
		},
		TokenHash: "sha256:dummy",
	})
	if err != nil {
		t.Fatal(err)
	}

	env := &writeContractEnv{
		srv:      srv,
		st:       st,
		eng:      eng,
		libMgr:   libMgr,
		acctMgr:  acctMgr,
		homeDir:  homeDir,
		projDir:  projDir,
		project:  proj,
		agent:    ag,
		topic:    tp,
		schedule: sc,
		approval: apr,
		ingress:  src,
	}

	recMem := env.do(ctx, http.MethodPost, "/api/v1/memory/items", `{"kind":"fact","scope":"global","text":"initial fact"}`)
	if recMem.Code != http.StatusCreated && recMem.Code != http.StatusOK {
		t.Fatalf("seed memory item: status=%d body=%s", recMem.Code, recMem.Body.String())
	}
	recMemList := env.do(ctx, http.MethodGet, "/api/v1/memory/items", "")
	if recMemList.Code != http.StatusOK {
		t.Fatalf("list memory items: status=%d body=%s", recMemList.Code, recMemList.Body.String())
	}
	var memResp struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recMemList.Body.Bytes(), &memResp); err != nil {
		t.Fatalf("decode memory items: %v", err)
	}
	if len(memResp.Items) == 0 || memResp.Items[0].ID == "" {
		t.Fatalf("seed memory item returned empty list: %s", recMemList.Body.String())
	}
	env.memItemID = memResp.Items[0].ID

	return env
}

func (e *writeContractEnv) do(ctx context.Context, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if ctx != nil {
		req = req.WithContext(ctx)
	}
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req)
	return rec
}

// TestWriteContractMalformedJSONMatrix verifies that core POST/PATCH/PUT write
// endpoints never silently ignore malformed or trailing JSON bodies (regression guard for #199).
func TestWriteContractMalformedJSONMatrix(t *testing.T) {
	t.Parallel()
	env := newWriteContractEnv(t)

	endpoints := []struct {
		name   string
		method string
		path   string
	}{
		// Topics
		{"create topic", http.MethodPost, "/api/v1/topics"},
		{"update topic", http.MethodPatch, "/api/v1/topics/" + env.topic.ID},
		{"post message", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/messages"},
		{"retry agent", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/retry"},
		{"queue handoff", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/handoff"},
		{"spawn subtopic", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/spawn"},
		{"set topic title", http.MethodPut, "/api/v1/topics/" + env.topic.ID + "/title"},
		{"set topic projects", http.MethodPut, "/api/v1/topics/" + env.topic.ID + "/projects"},
		{"topic auto-archive", http.MethodPut, "/api/v1/topics/auto-archive"},
		// Projects
		{"create project", http.MethodPost, "/api/v1/projects"},
		{"topic groups", http.MethodPost, "/api/v1/projects/" + env.project.ID + "/topic-groups"},
		// Agents
		{"create agent", http.MethodPost, "/api/v1/agents"},
		{"update agent", http.MethodPatch, "/api/v1/agents/" + env.agent.ID},
		{"update agent profile", http.MethodPatch, "/api/v1/agents/" + env.agent.ID + "/profile"},
		{"reorder agents", http.MethodPut, "/api/v1/agents/order"},
		// Schedules
		{"create schedule", http.MethodPost, "/api/v1/schedules"},
		{"update schedule", http.MethodPatch, "/api/v1/schedules/" + env.schedule.ID},
		{"run schedule now", http.MethodPost, "/api/v1/schedules/" + env.schedule.ID + "/run"},
		{"preview schedule", http.MethodPost, "/api/v1/schedules/preview"},
		// Approvals
		{"create approval", http.MethodPost, "/api/v1/approvals"},
		{"resolve approval", http.MethodPost, "/api/v1/approvals/" + env.approval.ID + "/resolve"},
		// Library
		{"create instr set", http.MethodPost, "/api/v1/library/instructions/sets"},
		{"upsert mcp", http.MethodPost, "/api/v1/library/mcp"},
		{"set skill mode", http.MethodPut, "/api/v1/library/skills/mode"},
		{"import skills", http.MethodPost, "/api/v1/library/skills/import"},
		{"add library project", http.MethodPost, "/api/v1/library/projects"},
		// Accounts
		{"switch account", http.MethodPost, "/api/v1/accounts/switch"},
		{"add account", http.MethodPost, "/api/v1/accounts/add"},
		{"auto-switch account", http.MethodPost, "/api/v1/accounts/auto-switch"},
		{"create api provider", http.MethodPost, "/api/v1/accounts/providers"},
		// Ingress
		{"create ingress source", http.MethodPost, "/api/v1/ingress/sources"},
		{"update ingress source", http.MethodPatch, "/api/v1/ingress/sources/" + env.ingress.ID},
		{"local event", http.MethodPost, "/api/v1/local/events"},
		// Memory
		{"memory config", http.MethodPut, "/api/v1/memory/config"},
		{"memory create item", http.MethodPost, "/api/v1/memory/items"},
		{"memory update item", http.MethodPut, "/api/v1/memory/items/" + env.memItemID},
		// CLI updates
		{"cli auto-check", http.MethodPut, "/api/v1/cli-updates/auto-check"},
		{"cli dismiss", http.MethodPost, "/api/v1/cli-updates/dismiss"},
		{"cli upgrade-all", http.MethodPost, "/api/v1/cli-updates/upgrade-all"},
		{"cli upgrade one", http.MethodPost, "/api/v1/cli-updates/qa-cli/upgrade"},
		{"cli install one", http.MethodPost, "/api/v1/cli-updates/qa-cli/install"},
		// System & Built-in MCP
		{"system restart", http.MethodPost, "/api/v1/system/restart"},
		{"ui style", http.MethodPut, "/api/v1/ui-style"},
		{"user profile", http.MethodPut, "/api/v1/user-profile"},
		{"update channel", http.MethodPut, "/api/v1/update/channel"},
		{"companion config", http.MethodPatch, "/api/v1/companion/config"},
		{"browser uninstall", http.MethodPost, "/api/v1/browser/uninstall"},
		{"web-search uninstall", http.MethodPost, "/api/v1/web-search/uninstall"},
	}

	payloads := []struct {
		label string
		body  string
	}{
		{"truncated", `{"broken":`},
		{"trailing", `{} {"extra":1}`},
	}

	for _, ep := range endpoints {
		for _, p := range payloads {
			t.Run(ep.name+"/"+p.label, func(t *testing.T) {
				rec := env.do(context.Background(), ep.method, ep.path, p.body)
				if rec.Code != http.StatusBadRequest {
					t.Fatalf("%s %s (%s): status = %d, want 400; body=%s",
						ep.method, ep.path, p.label, rec.Code, rec.Body.String())
				}
			})
		}
	}
}

// TestWriteContractFailClosedValidationMatrix verifies the Fail-Closed contract:
// non-empty invalid enum values and dangling agentId/topicId/projectId references
// must be rejected with 400 or 404 (regression guard for #160/#229/#244).
func TestWriteContractFailClosedValidationMatrix(t *testing.T) {
	t.Parallel()
	env := newWriteContractEnv(t)

	cases := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		// Dangling agent/topic/project IDs
		{"create topic dangling leadAgentId", http.MethodPost, "/api/v1/topics", `{"title":"t","leadAgentId":"ghost-agent"}`},
		{"create topic dangling preferredAgentIds", http.MethodPost, "/api/v1/topics", `{"title":"t","preferredAgentIds":["ghost-agent"]}`},
		{"create topic dangling sourceTopicId", http.MethodPost, "/api/v1/topics", `{"title":"t","sourceTopicId":"ghost-topic"}`},
		{"create topic invalid agentEffort", http.MethodPost, "/api/v1/topics", `{"title":"t","agentEfforts":{"` + env.agent.ID + `":"ultra-turbo"}}`},
		{"patch topic dangling leadAgentId", http.MethodPatch, "/api/v1/topics/" + env.topic.ID, `{"leadAgentId":"ghost-agent"}`},
		{"patch topic invalid status", http.MethodPatch, "/api/v1/topics/" + env.topic.ID, `{"status":"nonexistent_status"}`},
		{"patch topic invalid agentEffort", http.MethodPatch, "/api/v1/topics/" + env.topic.ID, `{"agentEfforts":{"` + env.agent.ID + `":"bogus"}}`},
		{"post message dangling topic", http.MethodPost, "/api/v1/topics/ghost-topic/messages", `{"content":"hi"}`},
		{"post message invalid delivery", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/messages", `{"content":"hi","delivery":"teleport"}`},
		{"retry dangling agent", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/retry", `{"agentId":"ghost-agent"}`},
		{"handoff dangling target", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/handoff", `{"fromAgentId":"` + env.agent.ID + `","targets":["ghost-agent"]}`},
		{"handoff invalid effort", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/handoff", `{"fromAgentId":"` + env.agent.ID + `","targets":["` + env.agent.ID + `"],"effort":"impossible"}`},
		// Schedules
		{"create schedule dangling agentId", http.MethodPost, "/api/v1/schedules", `{"name":"s","cronExpr":"0 9 * * *","prompt":"p","topicMode":"new","agentIds":["ghost-agent"]}`},
		{"create schedule dangling topicId", http.MethodPost, "/api/v1/schedules", `{"name":"s","cronExpr":"0 9 * * *","prompt":"p","topicMode":"reuse","topicId":"ghost-topic","agentIds":["` + env.agent.ID + `"]}`},
		{"create schedule invalid topicMode", http.MethodPost, "/api/v1/schedules", `{"name":"s","cronExpr":"0 9 * * *","prompt":"p","topicMode":"mars","agentIds":["` + env.agent.ID + `"]}`},
		{"patch schedule invalid topicMode", http.MethodPatch, "/api/v1/schedules/" + env.schedule.ID, `{"topicMode":"mars"}`},
		{"create schedule invalid cron", http.MethodPost, "/api/v1/schedules", `{"name":"s","cronExpr":"not-a-cron","prompt":"p","agentIds":["` + env.agent.ID + `"]}`},
		{"patch schedule dangling agentId", http.MethodPatch, "/api/v1/schedules/" + env.schedule.ID, `{"agentIds":["ghost-agent"]}`},
		// Approvals
		{"create approval dangling topicId", http.MethodPost, "/api/v1/approvals", `{"topicId":"ghost-topic","fromAgentId":"` + env.agent.ID + `","kind":"decision","actionType":"decision.choice","title":"x","options":[{"id":"a","label":"a"}]}`},
		{"create approval invalid kind", http.MethodPost, "/api/v1/approvals", `{"topicId":"` + env.topic.ID + `","fromAgentId":"` + env.agent.ID + `","kind":"bogus","actionType":"decision.choice","title":"x"}`},
		{"create schedule approval invalid topicMode", http.MethodPost, "/api/v1/approvals", `{"topicId":"` + env.topic.ID + `","fromAgentId":"` + env.agent.ID + `","kind":"action","actionType":"schedule.create","title":"x","payload":{"name":"probe","cronExpr":"0 9 * * *","prompt":"p","topicMode":"typo"}}`},
		{"resolve approval invalid decision", http.MethodPost, "/api/v1/approvals/" + env.approval.ID + "/resolve", `{"decision":"maybe"}`},
		// Agents
		{"create agent invalid adapter", http.MethodPost, "/api/v1/agents", `{"name":"x","adapter":"nonexistent-adapter"}`},
		{"patch agent invalid adapter", http.MethodPatch, "/api/v1/agents/" + env.agent.ID, `{"adapter":"nonexistent-adapter"}`},
		{"patch agent invalid svg avatar", http.MethodPatch, "/api/v1/agents/" + env.agent.ID, `{"avatar":"data:image/svg+xml,<svg/>"}`},
		// Ingress
		{"create ingress invalid defaultMode", http.MethodPost, "/api/v1/ingress/sources", `{"id":"bad-mode","name":"Bad","defaultMode":"explode"}`},
		{"create ingress dangling defaultTopicId", http.MethodPost, "/api/v1/ingress/sources", `{"id":"bad-topic","name":"Bad","defaultTopicId":"ghost-topic"}`},
		{"create ingress dangling defaultProjectId", http.MethodPost, "/api/v1/ingress/sources", `{"id":"bad-proj","name":"Bad","defaultProjectId":"ghost-proj"}`},
		{"create ingress dangling defaultTargets", http.MethodPost, "/api/v1/ingress/sources", `{"id":"bad-target","name":"Bad","defaultTargets":["ghost-agent"]}`},
		{"local event invalid mode", http.MethodPost, "/api/v1/local/events", `{"title":"ev","mode":"teleport"}`},
		{"local event dangling topicId", http.MethodPost, "/api/v1/local/events", `{"title":"ev","topicId":"ghost-topic"}`},
		{"local event dangling target", http.MethodPost, "/api/v1/local/events", `{"topicId":"` + env.topic.ID + `","title":"ev","mode":"wake","targets":["ghost-agent"]}`},
		// Library
		{"library skill invalid mode", http.MethodPut, "/api/v1/library/skills/mode", `{"mode":"invalid-mode"}`},
		// Memory
		{"memory create invalid kind", http.MethodPost, "/api/v1/memory/items", `{"kind":"bogus_kind","scope":"global","text":"hello"}`},
		{"memory create invalid scope", http.MethodPost, "/api/v1/memory/items", `{"kind":"fact","scope":"galaxy","text":"hello"}`},
		// CLI updates / System / UI
		{"cli upgrade unknown id", http.MethodPost, "/api/v1/cli-updates/unknown-cli-xyz/upgrade", `{}`},
		{"cli install unknown id", http.MethodPost, "/api/v1/cli-updates/unknown-cli-xyz/install", `{}`},
		{"system restart invalid mode", http.MethodPost, "/api/v1/system/restart", `{"mode":"teleport"}`},
		{"ui style invalid", http.MethodPut, "/api/v1/ui-style", `{"style":"baroque"}`},
		{"user profile invalid avatar", http.MethodPut, "/api/v1/user-profile", `{"avatar":"data:image/svg+xml,<svg/>"}`},
		{"update channel invalid", http.MethodPut, "/api/v1/update/channel", `{"channel":"nightly-mars"}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := env.do(context.Background(), tc.method, tc.path, tc.body)
			if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
				t.Fatalf("%s (%s %s): status = %d, want 400 or 404; body=%s",
					tc.name, tc.method, tc.path, rec.Code, rec.Body.String())
			}
		})
	}
}

// TestWriteContractCanceledContextReturns499 verifies that store-backed write
// endpoints return 499 (never 500 or request.5xx log noise) when the caller
// context is already canceled (regression guard for #247).
func TestWriteContractCanceledContextReturns499(t *testing.T) {
	var logBuf bytes.Buffer
	restore := applog.SetOutputForTest(&logBuf)
	defer restore()

	env := newWriteContractEnv(t)

	cases := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"create project", http.MethodPost, "/api/v1/projects", `{"name":"Canceled","path":"` + filepath.ToSlash(env.projDir) + `"}`},
		{"create topic", http.MethodPost, "/api/v1/topics", `{"title":"Canceled Topic"}`},
		{"patch topic", http.MethodPatch, "/api/v1/topics/" + env.topic.ID, `{"title":"Renamed"}`},
		{"post message", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/messages", `{"content":"canceled"}`},
		{"retry agent", http.MethodPost, "/api/v1/topics/" + env.topic.ID + "/retry", `{"agentId":"` + env.agent.ID + `"}`},
		{"create approval", http.MethodPost, "/api/v1/approvals", `{"topicId":"` + env.topic.ID + `","kind":"decision","actionType":"decision.choice","title":"x"}`},
		{"local event", http.MethodPost, "/api/v1/local/events", `{"title":"canceled"}`},
		{"create agent", http.MethodPost, "/api/v1/agents", `{"name":"canceled-cat","adapter":"mock"}`},
		{"patch agent", http.MethodPatch, "/api/v1/agents/" + env.agent.ID, `{"displayName":"Canceled"}`},
		{"create schedule", http.MethodPost, "/api/v1/schedules", `{"name":"Canceled Sched","cronExpr":"0 9 * * *","prompt":"ping","agentIds":["` + env.agent.ID + `"]}`},
		{"patch schedule", http.MethodPatch, "/api/v1/schedules/" + env.schedule.ID, `{"name":"Renamed"}`},
		{"create ingress source", http.MethodPost, "/api/v1/ingress/sources", `{"id":"canceled-src","name":"Canceled"}`},
		{"delete topic", http.MethodDelete, "/api/v1/topics/" + env.topic.ID, ``},
		{"delete schedule", http.MethodDelete, "/api/v1/schedules/" + env.schedule.ID, ``},
		{"delete ingress source", http.MethodDelete, "/api/v1/ingress/sources/" + env.ingress.ID, ``},
		{"memory create item", http.MethodPost, "/api/v1/memory/items", `{"kind":"fact","scope":"global","text":"canceled"}`},
		{"cli auto-check", http.MethodPut, "/api/v1/cli-updates/auto-check", `{"enabled":true}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logBuf.Reset()
			canceledCtx, cancel := context.WithCancel(context.Background())
			cancel()

			rec := env.do(canceledCtx, tc.method, tc.path, tc.body)
			if rec.Code != statusClientClosedRequest {
				t.Fatalf("%s (%s %s): status = %d, want 499; body=%s",
					tc.name, tc.method, tc.path, rec.Code, rec.Body.String())
			}
			if strings.Contains(logBuf.String(), "request.5xx") {
				t.Fatalf("%s logged request.5xx on canceled request: %s", tc.name, logBuf.String())
			}
		})
	}
}

// TestWriteContract5xxRedactsHostPathsAndSQLiteInternals verifies that real
// 5xx failures across write endpoints never leak host absolute paths or SQLite
// internals in the HTTP response body (regression guard for #195/#241).
func TestWriteContract5xxRedactsHostPathsAndSQLiteInternals(t *testing.T) {
	t.Parallel()
	env := newWriteContractEnv(t)

	// Close the underlying SQLite database to force real store 5xx errors.
	if err := env.st.Close(); err != nil {
		t.Fatal(err)
	}

	endpoints := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"create topic", http.MethodPost, "/api/v1/topics", `{"title":"After Close"}`},
		{"patch topic", http.MethodPatch, "/api/v1/topics/" + env.topic.ID, `{"title":"After Close"}`},
		{"create agent", http.MethodPost, "/api/v1/agents", `{"name":"after-close","adapter":"mock"}`},
		{"create schedule", http.MethodPost, "/api/v1/schedules", `{"name":"s","cronExpr":"0 9 * * *","prompt":"p","agentIds":["` + env.agent.ID + `"]}`},
		{"create ingress", http.MethodPost, "/api/v1/ingress/sources", `{"id":"after-close","name":"After Close"}`},
		{"cli auto-check", http.MethodPut, "/api/v1/cli-updates/auto-check", `{"enabled":true}`},
	}

	forbidden := []string{env.homeDir, "sql:", "SQLITE_", "database is closed", "database is locked"}
	for _, ep := range endpoints {
		t.Run(ep.name, func(t *testing.T) {
			rec := env.do(context.Background(), ep.method, ep.path, ep.body)
			if rec.Code < http.StatusInternalServerError {
				t.Fatalf("%s: expected 5xx after DB close, got %d body=%s", ep.name, rec.Code, rec.Body.String())
			}
			body := rec.Body.String()
			for _, bad := range forbidden {
				if strings.Contains(body, bad) {
					t.Fatalf("%s: 5xx response leaked %q: %s", ep.name, bad, body)
				}
			}
		})
	}
}

// TestDeleteAndUninstallNoFalseSuccessContracts adds targeted regressions for
// the Task 4 false-success audit fixes across DELETE/uninstall handlers.
func TestDeleteAndUninstallNoFalseSuccessContracts(t *testing.T) {
	t.Parallel()

	t.Run("browser uninstall propagates library MCP deletion failure instead of returning 200", func(t *testing.T) {
		env := newWriteContractEnv(t)
		if rec := env.do(context.Background(), http.MethodPost, "/api/v1/browser/enable-mcp", `{"openGuide":false}`); rec.Code != http.StatusOK {
			t.Fatalf("enable-mcp: %d %s", rec.Code, rec.Body.String())
		}
		libFile := filepath.Join(env.homeDir, "library", "library.json")
		if err := os.Remove(libFile); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(libFile, 0o755); err != nil {
			t.Fatal(err)
		}
		rec := env.do(context.Background(), http.MethodPost, "/api/v1/browser/uninstall", `{}`)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("browser uninstall with broken library: status = %d, want 500; body=%s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), env.homeDir) {
			t.Fatalf("browser uninstall 500 leaked host path: %s", rec.Body.String())
		}
	})

	t.Run("web-search uninstall propagates store SetSetting failure on resetConfig", func(t *testing.T) {
		env := newWriteContractEnv(t)
		if err := env.st.Close(); err != nil {
			t.Fatal(err)
		}
		rec := env.do(context.Background(), http.MethodPost, "/api/v1/web-search/uninstall", `{"resetConfig":true}`)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("web-search uninstall with closed DB: status = %d, want 500; body=%s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "sql:") {
			t.Fatalf("web-search uninstall 500 leaked sql error: %s", rec.Body.String())
		}
	})

	t.Run("delete attachment fails loudly instead of returning 204 when file removal fails", func(t *testing.T) {
		env := newWriteContractEnv(t)
		stagingDir, err := env.eng.StagingAttachmentsDir()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(stagingDir, 0o755); err != nil {
			t.Fatal(err)
		}
		attID := "att_filelocked1"
		attFile := filepath.Join(stagingDir, attID+"__locked.txt")
		if err := os.WriteFile(attFile, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		env.srv.osHooks.removeAttachment = func(p string) error {
			return &os.PathError{Op: "remove", Path: p, Err: os.ErrPermission}
		}
		rec := env.do(context.Background(), http.MethodDelete, "/api/v1/attachments/"+attID, "")
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("delete attachment when remove fails: status = %d, want 500; body=%s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), env.homeDir) {
			t.Fatalf("delete attachment 500 leaked host path: %s", rec.Body.String())
		}
	})

	t.Run("post message with invalid delivery fails before committing staged attachments", func(t *testing.T) {
		env := newWriteContractEnv(t)
		stagingDir, err := env.eng.StagingAttachmentsDir()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(stagingDir, 0o755); err != nil {
			t.Fatal(err)
		}
		attID := "att_precheck1"
		stagedFile := filepath.Join(stagingDir, attID+"__note.txt")
		if err := os.WriteFile(stagedFile, []byte("keep in staging"), 0o600); err != nil {
			t.Fatal(err)
		}
		rec := env.do(context.Background(), http.MethodPost, "/api/v1/topics/"+env.topic.ID+"/messages",
			`{"content":"hi","delivery":"invalid","attachmentIds":["`+attID+`"]}`)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid delivery with attachment: status=%d want 400 body=%s", rec.Code, rec.Body.String())
		}
		if _, err := os.Stat(stagedFile); err != nil {
			t.Fatalf("staged attachment should remain intact on 400 invalid delivery, stat err=%v", err)
		}
		topicDir, err := env.eng.TopicAttachmentsDir(env.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(topicDir, attID+"__note.txt")); !os.IsNotExist(err) {
			t.Fatalf("attachment should not be moved to topic dir on 400 invalid delivery")
		}
	})

	t.Run("delete topic attachment returns 500 when DB reference check fails instead of 204", func(t *testing.T) {
		env := newWriteContractEnv(t)
		topicDir, err := env.eng.TopicAttachmentsDir(env.topic.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(topicDir, 0o755); err != nil {
			t.Fatal(err)
		}
		attID := "att_dbclosed1"
		attFile := filepath.Join(topicDir, attID+"__x.txt")
		if err := os.WriteFile(attFile, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := env.st.Close(); err != nil {
			t.Fatal(err)
		}
		rec := env.do(context.Background(), http.MethodDelete, "/api/v1/attachments/"+attID+"?topicId="+env.topic.ID, "")
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("delete attachment with closed DB: status=%d want 500 body=%s", rec.Code, rec.Body.String())
		}
		if _, err := os.Stat(attFile); err != nil {
			t.Fatalf("expected file to stay untouched when reference check errors, stat err=%v", err)
		}
	})

	t.Run("active handoff rejects invalid effort with 400 and never dispatches next agent", func(t *testing.T) {
		env := newWriteContractEnv(t)
		defer env.eng.Wait()
		if _, err := env.st.CreateAgent(context.Background(), store.Agent{
			ID: "agent-beta", Name: "beta", DisplayName: "Beta Cat", Adapter: "mock", Available: true,
		}); err != nil {
			t.Fatal(err)
		}
		var handoffCode int
		var handoffBody string
		betaCalled := false
		env.srv.runners.Register("mock", &runtime.MockRunner{
			Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == env.agent.ID {
					rec := env.do(context.Background(), http.MethodPost, "/api/v1/topics/"+env.topic.ID+"/handoff",
						`{"fromAgentId":"`+env.agent.ID+`","targets":["agent-beta"],"effort":"impossible"}`)
					handoffCode = rec.Code
					handoffBody = rec.Body.String()
				} else if req.AgentID == "agent-beta" {
					betaCalled = true
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			},
		})
		rec := env.do(context.Background(), http.MethodPost, "/api/v1/topics/"+env.topic.ID+"/messages", `{"content":"@alpha check"}`)
		if rec.Code != http.StatusCreated {
			t.Fatalf("post message: status=%d body=%s", rec.Code, rec.Body.String())
		}
		env.eng.Wait()
		if handoffCode != http.StatusBadRequest {
			t.Fatalf("active handoff invalid effort: status=%d want 400 body=%s", handoffCode, handoffBody)
		}
		if betaCalled {
			t.Fatalf("next agent should not have been dispatched for rejected invalid-effort handoff")
		}
	})

	t.Run("active handoff accepts adapter-declared Pi off effort and delivers it to next agent", func(t *testing.T) {
		env := newWriteContractEnv(t)
		defer env.eng.Wait()
		env.eng.SetAgentReadinessResolver(nil)
		if _, err := env.st.CreateAgent(context.Background(), store.Agent{
			ID: "agent-pi", Name: "pi-cat", DisplayName: "Pi Cat", Adapter: "pi", Available: true,
		}); err != nil {
			t.Fatal(err)
		}
		var handoffCode int
		var handoffBody string
		var receivedEffort string
		stub := &runtime.MockRunner{
			Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if req.AgentID == env.agent.ID {
					rec := env.do(context.Background(), http.MethodPost, "/api/v1/topics/"+env.topic.ID+"/handoff",
						`{"fromAgentId":"`+env.agent.ID+`","targets":["agent-pi"],"effort":"off"}`)
					handoffCode = rec.Code
					handoffBody = rec.Body.String()
				} else if req.AgentID == "agent-pi" {
					receivedEffort = req.ReasoningEffort
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			},
		}
		env.srv.runners.Register("mock", stub)
		env.srv.runners.Register("pi", stub)

		rec := env.do(context.Background(), http.MethodPost, "/api/v1/topics/"+env.topic.ID+"/messages", `{"content":"@alpha hand off to pi"}`)
		if rec.Code != http.StatusCreated {
			t.Fatalf("post message: status=%d body=%s", rec.Code, rec.Body.String())
		}
		env.eng.Wait()
		if handoffCode != http.StatusOK {
			t.Fatalf("active handoff Pi off effort: status=%d want 200 body=%s", handoffCode, handoffBody)
		}
		if receivedEffort != "off" {
			t.Fatalf("Pi next agent received effort=%q, want %q", receivedEffort, "off")
		}
	})

	t.Run("skill conflict resolve 500 redacts nested backup paths and sync problem errors", func(t *testing.T) {
		env := newWriteContractEnv(t)
		srcDir := filepath.Join(env.homeDir, "probe-skill")
		codexSkillDir := filepath.Join(env.homeDir, ".codex", "skills", "probe-skill")
		for _, d := range []string{srcDir, codexSkillDir} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(d, "SKILL.md"), []byte("# probe\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := env.libMgr.ImportSkills(context.Background(), srcDir, []string{"codex"}, false); err != nil {
			t.Fatalf("ImportSkills: %v", err)
		}
		// Break library.json persistence by turning library.json into a directory so Save fails with SkillResolveError on takeover.
		libJSON := filepath.Join(env.homeDir, "library", "library.json")
		// First remove library.json? No, resolve loads library.json first; instead make backups dir exist and test sanitize helper + live path.
		// Verify live resolve when library.json cannot be replaced via a read-only temp target or direct sanitizer check.
		_ = libJSON
		fields := sanitizeSkillResolveErrorFields(&library.SkillResolveError{
			Err: os.ErrPermission,
			Backups: []library.SkillBackup{
				{Agent: "codex", Agents: []string{"codex"}, Path: filepath.Join(env.homeDir, "library", "backups", "codex", "probe-skill")},
			},
			Results: []library.SkillConflictResolution{
				{Name: "probe-skill", Agents: []string{"codex"}, Status: "ok"},
			},
			Sync: library.SyncResult{
				Problems: []library.Problem{
					{
						Scope: env.homeDir,
						Kind:  "library",
						Item:  "save",
						Path:  filepath.Join(env.homeDir, "library", "library.json"),
						Error: "open " + filepath.Join(env.homeDir, "library", ".clowder-tmp") + ": permission denied",
					},
				},
			},
		})
		raw, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), env.homeDir) {
			t.Fatalf("sanitized SkillResolveError payload leaked host path: %s", string(raw))
		}
		if fields["backupCount"] != 1 {
			t.Fatalf("expected backupCount=1, got %v", fields["backupCount"])
		}
		if goruntime.GOOS != "windows" && os.Geteuid() != 0 {
			libRoot := filepath.Join(env.homeDir, "library")
			if err := os.MkdirAll(filepath.Join(libRoot, "backups"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(libRoot, 0o555); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.Chmod(libRoot, 0o755) }()
			rec := env.do(context.Background(), http.MethodPost, "/api/v1/library/skills/resolve-conflicts",
				`{"action":"takeover","items":[{"name":"probe-skill","agents":["codex"]}]}`)
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("live skill resolve failure: status=%d want 500 body=%s", rec.Code, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), env.homeDir) {
				t.Fatalf("live skill resolve 500 leaked host path: %s", rec.Body.String())
			}
		}
	})
}

func TestBatchTwoTargetEdges(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	t.Run("blank list still uses configured default", func(t *testing.T) {
		f := newFullLifecycleFixture(t, "")
		defer f.eng.Wait()
		s := f.do("PATCH", "/api/v1/ingress/sources/"+f.ingress.ID, `{"defaultTargets":["agent-backup"]}`)
		if s.Code != 200 {
			t.Fatal(s.Code, s.Body.String())
		}
		ag := f.backupAgent
		ag.Available = false
		if _, err := f.st.UpdateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
		for _, tokens := range []string{`[]`, `[""]`, `["  "]`} {
			b, err := f.st.ListMessages(ctx, f.topic.ID, 0)
			if err != nil {
				t.Fatal(err)
			}
			ev := f.do("POST", "/api/v1/local/events", `{"source":"lifecycle-hook","title":"test default","mode":"wake","targets":`+tokens+`}`)
			f.eng.Wait()
			a, err := f.st.ListMessages(ctx, f.topic.ID, 0)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("targets=%s status=%d messages=%d->%d body=%s", tokens, ev.Code, len(b), len(a), ev.Body.String())
			if ev.Code != 400 || len(a) != len(b) {
				t.Error("disabled default must not redirect")
			}
		}
	})
	t.Run("model explicitly without effort", func(t *testing.T) {
		f := newFullLifecycleFixture(t, "")
		defer f.eng.Wait()
		f.eng.SetAgentReadinessResolver(nil)
		ag := f.backupAgent
		ag.Adapter = "claude"
		ag.Model = "fast-no-effort"
		if _, err := f.st.UpdateAgent(ctx, ag); err != nil {
			t.Fatal(err)
		}
		f.srv.harnessState.mu.Lock()
		f.srv.harnessState.cache = []runtime.DetectedHarness{{ID: "claude", ModelsSource: "live", DefaultEffortLevels: []string{"low", "medium", "high", "max"}, ModelOptions: []runtime.ModelOption{{ID: "pro-persist", EffortLevels: []string{"low", "high", "persistent"}}, {ID: "fast-no-effort", EffortLevels: nil}}}}
		f.srv.harnessState.mu.Unlock()
		topic := f.do("PATCH", "/api/v1/topics/"+f.topic.ID, `{"agentEfforts":{"agent-backup":"high"}}`)
		t.Log("topic patch", topic.Code, topic.Body.String())
		if topic.Code != 400 {
			t.Fatal("expected unsupported effort to fail")
		}
		var code int
		var called bool
		stub := &runtime.MockRunner{Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == f.primaryAgent.ID {
				r := f.do("POST", "/api/v1/topics/"+f.topic.ID+"/handoff", `{"fromAgentId":"agent-primary","targets":["agent-backup"],"effort":"high"}`)
				code = r.Code
				t.Log("handoff", r.Code, r.Body.String())
			} else {
				called = true
				t.Log("received", req.AgentID, req.Model, req.ReasoningEffort)
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		}}
		f.srv.runners.Register("mock", stub)
		f.srv.runners.Register("claude", stub)
		r := f.do("POST", "/api/v1/topics/"+f.topic.ID+"/messages", `{"content":"@primary hi"}`)
		f.eng.Wait()
		if r.Code != 201 || code != 400 || called {
			t.Errorf("post=%d handoff=%d called=%v", r.Code, code, called)
		}
	})
}
