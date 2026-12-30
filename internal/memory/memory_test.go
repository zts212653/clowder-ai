package memory

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func must(t *testing.T, ok bool, f string, a ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(f, a...)
	}
}
func openSvc(t *testing.T, dir string, opts ...Option) *Service {
	svc, err := NewService(dir, opts...)
	must(t, err == nil, "NewService: %v", err)
	t.Cleanup(func() { _ = svc.Close() })
	return svc
}
func mcpRaw(svc *Service, actor Actor, remote, origin, method string, params any) (int, map[string]any) {
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	req := httptest.NewRequest("POST", "/api/v1/memory/mcp", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if remote == "" {
		remote = "127.0.0.1:54321"
	}
	req.RemoteAddr = remote
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	svc.ServeMCP(rec, req, actor)
	resp := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	return rec.Code, resp
}
func tool(t *testing.T, svc *Service, actor Actor, name string, args any) (string, bool) {
	code, resp := mcpRaw(svc, actor, "", "", "tools/call", map[string]any{"name": name, "arguments": args})
	must(t, code == 200 && resp["error"] == nil, "%s: %d %v", name, code, resp)
	res := resp["result"].(map[string]any)
	isErr, _ := res["isError"].(bool)
	return res["content"].([]any)[0].(map[string]any)["text"].(string), isErr
}
func save(t *testing.T, svc *Service, a Actor, in Input) Memory {
	m, err := svc.Save(context.Background(), a, in)
	must(t, err == nil, "save: %v", err)
	return m
}
func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if cond() {
			return
		}
	}
}
func TestMCPAccessScopesPrivacyAndManualCRUD(t *testing.T) {
	t.Parallel()
	dir, ctx := t.TempDir(), context.Background()
	svc := openSvc(t, dir)
	st, err := svc.Status(ctx)
	must(t, err == nil && !svc.WorkerRunning() && st.Config == DefaultConfig(), "defaults %+v %v", st, err)
	_, list := mcpRaw(svc, Actor{}, "", "", "tools/list", nil)
	tools := list["result"].(map[string]any)["tools"].([]any)
	must(t, len(tools) == 4 && tools[0].(map[string]any)["name"] == "memory_search" && tools[1].(map[string]any)["name"] == "memory_save" && tools[2].(map[string]any)["name"] == "memory_forget" && tools[3].(map[string]any)["name"] == "memory_context", "tools %v", tools)
	projA, projB := filepath.Join(dir, "pa"), filepath.Join(dir, "pb")
	a, b := Actor{Agent: "agent-a", Project: projA}, Actor{Agent: "agent-b", Project: projB}
	text, isErr := tool(t, svc, a, "memory_save", map[string]any{"text": "项目约定: 使用 SQLite", "scope": "project"})
	var saved Memory
	_ = json.Unmarshal([]byte(text), &saved)
	must(t, !isErr && saved.Scope == ScopeProject && saved.ProjectID == procutil.PathKey(projA), "save %v %s", isErr, text)
	_, extErr := tool(t, svc, Actor{}, "memory_save", map[string]any{"text": "外部项目", "scope": "project"})
	_, forgeErr := tool(t, svc, a, "memory_save", map[string]any{"text": "越权", "project": projB})
	must(t, extErr && forgeErr, "scope denial failed %v %v", extErr, forgeErr)
	_, forgetErr := tool(t, svc, b, "memory_forget", map[string]any{"id": saved.ID})
	agentItem := save(t, svc, Actor{Agent: "agent-a"}, Input{Text: "成员专属事实", Scope: ScopeAgent})
	leaked := !forgetErr
	for _, other := range []Actor{b, {}} {
		text, _ = tool(t, svc, other, "memory_search", map[string]any{"query": "项目约定 成员专属"})
		leaked = leaked || strings.Contains(text, saved.ID) || strings.Contains(text, agentItem.ID)
	}
	must(t, !leaked, "scope isolation leaked")
	_, isErr = tool(t, svc, Actor{}, "memory_save", map[string]any{"text": "外部共享全局事实"})
	must(t, !isErr, "external global save failed")
	_, err = svc.Save(ctx, a, Input{Text: "api key: sk-live-supersecret123456"})
	updErr := svc.UpdateItem(ctx, saved.ID, "token: sk-live-supersecret123456", KindFact)
	must(t, errors.Is(err, ErrInvalid) && errors.Is(updErr, ErrInvalid) && !strings.Contains(sanitizeEvent(Event{UserText: "token: sk-live-abcdef1234"}).UserText, "sk-live"), "secret/privacy %v %v", err, updErr)
	for _, tc := range []struct {
		text string
		ok   bool
	}{
		{"构建命令使用 CGO_ENABLED=0 GOOS=windows go build ./cmd/clowder", true}, {"项目约定：不要把 token 写入日志文件，每小时 token 预算保持在 32000", true},
		{"基线提交为 c0d1a585e86f1653ce89facd3ca750a8821852f1", true},
		{"OPENAI_API_KEY=sk-1234567890abcdef", false}, {"DB_PASSWORD=mysecretvalue", false}, {"token=abc12345", false}, {"opaque token aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6uX9aB2", false},
	} {
		must(t, safe(tc.text) == tc.ok, "secret classification %q", tc.text)
	}
	_, _ = svc.Save(ctx, Actor{Project: projA}, Input{Text: "界面项目条目", Scope: ScopeProject})
	items, err := svc.ListItems(ctx, "界面", "")
	must(t, err == nil && len(items) == 1 && svc.UpdateItem(ctx, items[0].ID, "界面修改条目", KindReference) == nil && svc.DeleteItem(ctx, items[0].ID) == nil, "manual CRUD %v %+v", err, items)
	_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60})
	_, dreamErr := svc.Dream(ctx)
	must(t, errors.Is(err, ErrAgentRequired) && errors.Is(dreamErr, ErrAgentRequired), "validation %v %v", err, dreamErr)
	code, _ := mcpRaw(svc, a, "10.0.0.9:1234", "", "ping", nil)
	code2, _ := mcpRaw(svc, a, "", "https://evil.example.com", "ping", nil)
	must(t, code == 403 && code2 == 403, "loopback/origin %d %d", code, code2)
}
func TestAutoExtractionDreamRollbackAndFence(t *testing.T) {
	t.Parallel()
	dir, ctx := t.TempDir(), context.Background()
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "p")}
	const leak = "sk-live-abcdef123456"
	var mu sync.Mutex
	extCalls, dreamCalls := 0, 0
	var lastAgent, lastUser, lastSystem, proposal string
	var events chan<- Event
	var nowMs atomic.Int64
	nowMs.Store(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	comp := func(_ context.Context, agentID, system, user string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if system == dreamSystem {
			dreamCalls++
			if proposal != "" {
				return proposal, nil
			}
			return mockDuplicateProposals(user, "SQLite", "Redis", "alpha"), nil
		}
		extCalls++
		lastAgent, lastUser, lastSystem = agentID, user, system
		return `{"summary":"整理摘要","facts":[{"text":"项目使用独立 memory.db","kind":"fact"},{"text":"api key: ` + leak + `"}]}`, nil
	}
	svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp), WithNow(func() time.Time { return time.UnixMilli(nowMs.Load()) }), withTickInterval(50*time.Millisecond))
	lst := func(q string) []ItemView {
		l, _ := svc.ListItems(ctx, q, ScopeProject)
		return l
	}
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil && svc.WorkerRunning(), "enable worker %v", err)
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", UserText: "记住 token: " + leak}
	time.Sleep(80 * time.Millisecond)
	nowMs.Add((11 * time.Minute).Milliseconds())
	waitFor(t, func() bool { return len(lst("")) > 0 })
	mu.Lock()
	gotExt, gotAgent, gotUser, gotSystem := extCalls, lastAgent, lastUser, lastSystem
	mu.Unlock()
	must(t, gotExt == 1 && gotAgent == "agent-a" && gotSystem == extractSystemZh && strings.Contains(gotUser, `"userMessages"`) && !strings.Contains(gotUser, leak) && strings.Contains(gotUser, "[redacted]"), "redaction %d %s %s", gotExt, gotAgent, gotUser)
	raw, _ := os.ReadFile(filepath.Join(dir, "memory.db"))
	must(t, !bytes.Contains(raw, []byte(leak)), "secret in db")
	events <- Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "dm", UserText: "私聊"}
	events <- Event{Kind: "archive", TopicID: "topic-1"}
	time.Sleep(150 * time.Millisecond)
	mu.Lock()
	must(t, extCalls == gotExt && dreamCalls == 0, "DM/archive called model")
	mu.Unlock()
	_, err = svc.SetConfig(ctx, Config{DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil && !svc.WorkerRunning(), "disable worker %v", err)
	save(t, svc, actor, Input{Text: "数据库使用 SQLite", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "数据库使用SQLite。", Scope: ScopeProject})
	runs, err := svc.Dream(ctx)
	must(t, err == nil && len(runs) > 0 && strings.Contains(runs[0].Summary, "去重合并"), "dream %v %+v", err, runs)
	must(t, len(lst("SQLite")) == 1, "dream duplicate %+v", lst("SQLite"))
	rbRes, err := svc.RollbackDream(ctx, runs[0].ID)
	must(t, err == nil && rbRes.Restored == 1 && rbRes.Skipped == 0 && rbRes.RolledBack && len(lst("SQLite")) == 2, "dream duplicate/rollback %v %+v %+v", err, rbRes, lst("SQLite"))
	m5 := save(t, svc, actor, Input{Text: "缓存使用 Redis 集群", Scope: ScopeProject})
	m6 := save(t, svc, actor, Input{Text: "缓存使用Redis集群。", Scope: ScopeProject})
	runs, _ = svc.Dream(ctx)
	active := lst("Redis")
	dupID := m6.ID
	must(t, len(active) == 1, "redis dream %+v", active)
	if active[0].ID == m6.ID {
		dupID = m5.ID
	}
	must(t, svc.DeleteItem(ctx, dupID) == nil, "forget dup")
	rbRes, err = svc.RollbackDream(ctx, runs[0].ID)
	must(t, err == nil && rbRes.Skipped == 1 && rbRes.RolledBack, "rollback after forget %v %+v", err, rbRes)
	active = lst("Redis")
	must(t, len(active) == 1 && active[0].ID != dupID, "rollback revived forgotten %+v", active)
	dup1 := save(t, svc, actor, Input{Text: "部署使用 Docker Compose。", Scope: ScopeProject})
	dup2 := save(t, svc, actor, Input{Text: "部署使用 Docker Compose。", Scope: ScopeProject})
	must(t, dup1.ID == dup2.ID && dup2.Version > dup1.Version, "dedup %+v %+v", dup1, dup2)
	keyOld := save(t, svc, actor, Input{Text: "部署端口: 8081", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	keyNew := save(t, svc, actor, Input{Text: "部署端口: 8082", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	// Same-key differing text must not auto-overwrite/archive or auto-record a correction.
	must(t, keyOld.ID != keyNew.ID && keyOld.Archived == "" && keyNew.Archived == "", "same-key saves must stay as two active rows %+v %+v", keyOld, keyNew)
	beforeDream, _ := svc.ListDreams(ctx)
	for _, r := range beforeDream {
		must(t, r.Reason != "correction", "save must not record correction dream %+v", r)
	}
	must(t, len(lst("8081")) == 1 && lst("8081")[0].ID == keyOld.ID && len(lst("8082")) == 1 && lst("8082")[0].ID == keyNew.ID, "both same-key values stay searchable %+v %+v", lst("8081"), lst("8082"))
	semOld := save(t, svc, actor, Input{Text: "生产数据库是 PostgreSQL 15", Scope: ScopeProject})
	semNew := save(t, svc, actor, Input{Text: "线上库采用 PostgreSQL 15 版本", Scope: ScopeProject})
	mu.Lock()
	proposal = `{"proposals":[{"older":"` + semOld.ID + `","newer":"` + semNew.ID + `","reason":"duplicate"}]}`
	mu.Unlock()
	runs, err = svc.Dream(ctx)
	must(t, err == nil && len(runs) > 0 && strings.Contains(runs[0].Summary, "去重合并") && len(lst("PostgreSQL")) == 1, "completer dream %v %+v", err, runs)
	rbRes, err = svc.RollbackDream(ctx, runs[0].ID)
	must(t, err == nil && rbRes.Restored >= 1 && rbRes.RolledBack && len(lst("PostgreSQL")) == 2, "completer rollback %v %+v %+v", err, rbRes, lst("PostgreSQL"))
	mu.Lock()
	proposal = ""
	mu.Unlock()
	_, err = svc.SetConfig(ctx, Config{DreamEnabled: true, DreamIntervalMinutes: 1, AgentID: "agent-a"})
	must(t, err == nil && svc.WorkerRunning(), "dream worker %v", err)
	time.Sleep(100 * time.Millisecond)
	// Advance clock slightly so new entries have updated > lastDreamAt without tripping the 1m auto-dream interval yet.
	nowMs.Add((10 * time.Second).Milliseconds())
	save(t, svc, actor, Input{Text: "自动整理 alpha 词条", Scope: ScopeProject})
	save(t, svc, actor, Input{Text: "自动整理 alpha词条", Scope: ScopeProject})
	nowMs.Add((2 * time.Minute).Milliseconds())
	waitFor(t, func() bool { return len(lst("alpha")) == 1 })
	must(t, len(lst("alpha")) == 1, "auto dream %+v", lst("alpha"))
}

const legacyV1Schema = `
CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','agent')), owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL, archived TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL, strength INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.strength')) STORED);
CREATE INDEX timeline ON memories(scope,owner,archived,updated DESC); CREATE INDEX recent ON memories(archived,updated DESC); CREATE INDEX forgotten ON memories(scope,owner,fingerprint) WHERE archived='forgotten'; CREATE UNIQUE INDEX active_fact ON memories(scope,owner,kind,fingerprint) WHERE archived=''; CREATE INDEX keyed_fact ON memories(scope,owner,kind,json_extract(payload,'$.key')) WHERE archived='' AND json_extract(payload,'$.key') IS NOT NULL;
CREATE VIRTUAL TABLE memories_fts USING fts5(tokens,tokenize='unicode61'); CREATE TABLE memory_embeddings (memory_id TEXT PRIMARY KEY REFERENCES memories(id), sparse BLOB NOT NULL, model TEXT NOT NULL DEFAULT '', dense BLOB);
CREATE TABLE memory_entities (memory_id TEXT REFERENCES memories(id), entity TEXT, PRIMARY KEY(memory_id,entity)) WITHOUT ROWID; CREATE INDEX mentions ON memory_entities(entity,memory_id); CREATE TABLE memory_edges (memory_id TEXT REFERENCES memories(id), src TEXT, dst TEXT, weight INTEGER NOT NULL, PRIMARY KEY(memory_id,src,dst)) WITHOUT ROWID;
CREATE TABLE revoked (scope TEXT, owner TEXT, PRIMARY KEY(scope,owner)); CREATE TABLE actors (agent TEXT, project TEXT, PRIMARY KEY(agent,project)); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL, payload TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'queued', created INTEGER NOT NULL); CREATE INDEX pending ON jobs(state,due); CREATE TABLE budget (bucket TEXT PRIMARY KEY, tokens INTEGER NOT NULL);
CREATE TABLE dream_runs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', changes TEXT NOT NULL, rolled_back INTEGER NOT NULL DEFAULT 0); CREATE INDEX dream_history ON dream_runs(at DESC);
PRAGMA user_version=1;`

func legacyPayload(id, owner, text, archived string, updated, version int64) string {
	b, _ := json.Marshal(map[string]any{"id": id, "scope": ScopeProject, "owner": owner, "kind": KindFact, "text": text, "projectId": owner, "tags": []string{"legacy"}, "entities": []string{"sqlite"}, "topic": "legacy-topic", "updated": updated, "updatedAt": nowRFC3339(updated), "version": version, "archived": archived, "strength": 2, "source": "manual", "observation": 1})
	return string(b)
}
func seedLegacyV1(t *testing.T, dir string) string {
	t.Helper()
	oldProj := filepath.Join(dir, "legacy")
	db, err := sql.Open("sqlite", filepath.Join(dir, "memory.db"))
	must(t, err == nil, "old open: %v", err)
	changes, _ := json.Marshal([]map[string]any{{"before": json.RawMessage(legacyPayload("legacy-2", oldProj, "旧库去重条目", "", 1700000000001, 2)), "after": json.RawMessage(legacyPayload("legacy-2", oldProj, "旧库去重条目", "duplicate", 1700000000001, 3)), "action": "duplicate"}})
	sqlText := legacyV1Schema + fmt.Sprintf(`INSERT INTO memories(id,scope,owner,kind,text,fingerprint,archived,updated,version,payload) VALUES('legacy-1','project','%s','fact','旧库记忆 SQLite 数据','%s','',1700000000000,1,'%s'),('legacy-2','project','%s','fact','旧库去重条目','%s','duplicate',1700000000001,3,'%s'); INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('legacy-run','project','%s',1700000000001,'manual','旧做梦记录','%s',0); INSERT INTO revoked(scope,owner) VALUES('project','%s'); INSERT INTO settings(key,value) VALUES('config','{"enabled":true,"providerBindingID":"provkey:legacy:key1","model":"legacy-model","hourlyTokens":32000,"dailyTokens":180000}');`,
		oldProj, fingerprint("旧库记忆 SQLite 数据"), legacyPayload("legacy-1", oldProj, "旧库记忆 SQLite 数据", "", 1700000000000, 1),
		oldProj, fingerprint("旧库去重条目"), legacyPayload("legacy-2", oldProj, "旧库去重条目", "duplicate", 1700000000001, 3),
		oldProj, strings.ReplaceAll(string(changes), "'", "''"), oldProj)
	_, err = db.Exec(sqlText)
	must(t, err == nil, "seed v1: %v", err)
	must(t, db.Close() == nil, "close old db")
	return oldProj
}
func TestWALAndV1Upgrade(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := openStore(t.TempDir())
	must(t, err == nil, "open store: %v", err)
	var journal, freshTables string
	_ = st.db.QueryRow("PRAGMA journal_mode").Scan(&journal)
	_ = st.db.QueryRow(`SELECT group_concat(name, ',') FROM (SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%' ORDER BY name)`).Scan(&freshTables)
	must(t, strings.EqualFold(journal, "wal") && st.db.Stats().MaxOpenConnections == 1 && freshTables == "dream_runs,memories,memories_fts,settings", "wal %q tables %s", journal, freshTables)
	_ = st.Close()
	oldDir := t.TempDir()
	oldProj := seedLegacyV1(t, oldDir)
	svc := openSvc(t, oldDir)
	status, err := svc.Status(ctx)
	must(t, err == nil && status.Config == (Config{DreamIntervalMinutes: 60}), "upgrade config %v %+v", err, status)
	var tables, settingCount, fts int
	var rawCfg string
	_ = svc.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%'`).Scan(&tables)
	_ = svc.db.QueryRow(`SELECT count(*) FROM settings`).Scan(&settingCount)
	_ = svc.db.QueryRow(`SELECT value FROM settings WHERE key='config'`).Scan(&rawCfg)
	_ = svc.db.QueryRow(`SELECT count(*) FROM memories_fts WHERE memories_fts MATCH 'SQLite'`).Scan(&fts)
	must(t, tables == 4 && settingCount == 1 && fts >= 1 && !strings.Contains(rawCfg, "provider") && !strings.Contains(rawCfg, "model") && !strings.Contains(rawCfg, "hourlyTokens") && !strings.Contains(rawCfg, "dailyTokens") && !strings.Contains(rawCfg, "revoked"), "upgrade cleanup tables=%d settings=%d fts=%d cfg=%s", tables, settingCount, fts, rawCfg)
	list, err := svc.Search(ctx, Actor{Project: oldProj}, Query{Query: "SQLite", Limit: 10})
	must(t, err == nil && len(list) == 1 && list[0].ID == "legacy-1" && list[0].Updated == 1700000000000 && list[0].Version == 1, "legacy search %v %+v", err, list)
	runs, err := svc.ListDreams(ctx)
	must(t, err == nil && len(runs) == 1 && runs[0].ID == "legacy-run", "legacy dreams %v %+v", err, runs)
	rbRes, err := svc.RollbackDream(ctx, "legacy-run")
	must(t, err == nil && rbRes.Restored == 1 && rbRes.Skipped == 0 && rbRes.RolledBack, "legacy rollback %v %+v", err, rbRes)
	list, err = svc.Search(ctx, Actor{Project: oldProj}, Query{Query: "旧库去重条目", Limit: 10})
	must(t, err == nil && len(list) == 1 && list[0].ID == "legacy-2" && list[0].Archived == "", "legacy rollback %v %+v", err, list)
	_, err = svc.Save(ctx, Actor{Project: oldProj}, Input{Text: "升级后新记忆", Scope: ScopeProject})
	must(t, err == nil, "upgrade save: %v", err)
}
func TestServiceCloseSerializesConfigAndReportsClosed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, err := NewService(t.TempDir())
	must(t, err == nil, "open service: %v", err)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = svc.Close()
	}()
	wg.Wait()
	must(t, !svc.WorkerRunning(), "worker restarted after close")
	_, statusErr := svc.Status(ctx)
	_, configErr := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, statusErr != nil && configErr != nil, "closed service reported usable: %v %v", statusErr, configErr)
}
func TestMigrationFailureRetriesAndDegrades(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	oldDir := t.TempDir()
	seedLegacyV1(t, oldDir)
	raw, err := sql.Open("sqlite", filepath.Join(oldDir, "memory.db"))
	must(t, err == nil, "raw open: %v", err)
	_, err = raw.Exec(`CREATE TABLE memories_fp (x INTEGER)`)
	must(t, err == nil, "conflict fixture: %v", err)
	_ = raw.Close()
	svc, err := NewService(oldDir)
	must(t, err != nil && svc != nil, "expected migration failure, got %v", err)
	_, statusErr := svc.Status(ctx)
	_, searchErr := svc.Search(ctx, Actor{}, Query{Query: "x", Limit: 1})
	_, saveErr := svc.Save(ctx, Actor{}, Input{Text: "x"})
	must(t, statusErr != nil && searchErr != nil && saveErr != nil && svc.Close() == nil, "degraded failures %v %v %v", statusErr, searchErr, saveErr)
	raw, _ = sql.Open("sqlite", filepath.Join(oldDir, "memory.db"))
	var version int
	_ = raw.QueryRow("PRAGMA user_version").Scan(&version)
	_, dropErr := raw.Exec("DROP TABLE memories_fp")
	_ = raw.Close()
	must(t, version == 1 && dropErr == nil, "failed migration mutated db: version=%d drop=%v", version, dropErr)
	fixed := openSvc(t, oldDir)
	list, err := fixed.Search(ctx, Actor{Project: filepath.Join(oldDir, "legacy")}, Query{Query: "SQLite", Limit: 10})
	must(t, err == nil && len(list) == 1 && list[0].ID == "legacy-1", "retry search %v %+v", err, list)
}

func searchIDs(t *testing.T, svc *Service, actor Actor, q Query) []string {
	t.Helper()
	mems, err := svc.Search(context.Background(), actor, q)
	must(t, err == nil, "search %q: %v", q.Query, err)
	ids := make([]string, 0, len(mems))
	for _, m := range mems {
		ids = append(ids, m.ID)
	}
	return ids
}

func TestSearchCJKMultiTermRecallAndRanking(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var nowMs atomic.Int64
	nowMs.Store(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	svc := openSvc(t, t.TempDir(), WithNow(func() time.Time { return time.UnixMilli(nowMs.Add(1)) }))
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "pa")}
	both := save(t, svc, actor, Input{Text: "用户偏好用 Go 写后端，在数据库迁移时严禁随意新建多余的 SQLite 表。", Scope: ScopeProject})
	onlyDB := save(t, svc, actor, Input{Text: "数据库规范补充说明", Scope: ScopeProject})
	onlyMove := save(t, svc, actor, Input{Text: "迁移流程整理", Scope: ScopeProject})
	onlySQLite := save(t, svc, actor, Input{Text: "使用 SQLite 存储", Scope: ScopeProject})
	must(t, both.ID != onlyDB.ID && onlyDB.ID != onlyMove.ID && onlyMove.ID != onlySQLite.ID, "distinct fixtures")

	got := searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 3 && got[0] == both.ID && got[1] == onlyMove.ID && got[2] == onlyDB.ID, "multi-term order %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 1})
	must(t, len(got) == 1 && got[0] == both.ID, "limit1 %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "数据库 数据库 迁移", Limit: 1})
	must(t, len(got) == 1 && got[0] == both.ID, "duplicate terms %v", got)

	got = searchIDs(t, svc, actor, Query{Query: "SQLite 迁移", Limit: 10})
	must(t, len(got) == 3 && got[0] == both.ID && got[1] == onlySQLite.ID && got[2] == onlyMove.ID, "mixed order %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "SQLite 迁移", Limit: 1})
	must(t, len(got) == 1 && got[0] == both.ID, "mixed limit1 %v", got)

	got = searchIDs(t, svc, actor, Query{Query: "sqlite", Limit: 10})
	must(t, len(got) == 2 && got[0] == onlySQLite.ID && got[1] == both.ID, "english case %v", got)

	got = searchIDs(t, svc, actor, Query{Query: `"数据库" "迁移"`, Limit: 1})
	must(t, len(got) == 1 && got[0] == both.ID, "quoted terms %v", got)
	got = searchIDs(t, svc, actor, Query{Query: `SQLite "迁移`, Limit: 1})
	must(t, len(got) == 1 && got[0] == both.ID, "mixed quote %v", got)

	got = searchIDs(t, svc, actor, Query{Query: "   ", Limit: 10})
	must(t, len(got) == 4 && got[0] == onlySQLite.ID && got[1] == onlyMove.ID && got[2] == onlyDB.ID && got[3] == both.ID, "empty query %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "，。", Limit: 10})
	must(t, len(got) == 0, "punctuation only %v", got)

	items, err := svc.ListItems(ctx, "数据库 迁移", ScopeProject)
	must(t, err == nil && len(items) == 1 && items[0].ID == both.ID, "list items AND %v %+v", err, items)

	text, isErr := tool(t, svc, actor, "memory_search", map[string]any{"query": "数据库 迁移", "limit": 1})
	var hits []Memory
	_ = json.Unmarshal([]byte(text), &hits)
	must(t, !isErr && len(hits) == 1 && hits[0].ID == both.ID, "mcp search %v %s", isErr, text)
}

func TestSearchAndListItemsIgnorePayloadMetadata(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const collidingUpdatedMs int64 = 1797895288081
	svc := openSvc(t, t.TempDir(), WithNow(func() time.Time { return time.UnixMilli(collidingUpdatedMs) }))
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "proj-8081-path")}

	unrelated := save(t, svc, actor, Input{Text: "数据库使用 SQLite", Scope: ScopeProject})
	keyed := save(t, svc, actor, Input{Text: "部署端口: 8082", Kind: KindRule, Scope: ScopeProject, Key: "deploy.port"})
	must(t, unrelated.Updated == collidingUpdatedMs && keyed.Updated == collidingUpdatedMs, "expected fixed colliding timestamp")

	for _, noise := range []string{"8081", "1797895288081", "updated", "version", "projectId", "proj-8081-path", unrelated.ID[:8]} {
		items, err := svc.ListItems(ctx, noise, ScopeProject)
		must(t, err == nil && len(items) == 0, "ListItems(%q) leaked payload metadata: %v %+v", noise, err, items)
		hits, err := svc.Search(ctx, actor, Query{Query: noise, Scope: ScopeProject, Limit: 10})
		must(t, err == nil && len(hits) == 0, "Search(%q) leaked payload metadata: %v %+v", noise, err, hits)
	}

	for _, want := range []string{"deploy.port", "DEPLOY.PORT", "8082"} {
		items, err := svc.ListItems(ctx, want, ScopeProject)
		must(t, err == nil && len(items) == 1 && items[0].ID == keyed.ID, "ListItems(%q) = %v %+v", want, err, items)
		hits, err := svc.Search(ctx, actor, Query{Query: want, Scope: ScopeProject, Limit: 10})
		must(t, err == nil && len(hits) == 1 && hits[0].ID == keyed.ID, "Search(%q) = %v %+v", want, err, hits)
	}
}

func TestMCPToolDescriptionGuidesChineseSpacing(t *testing.T) {
	t.Parallel()
	svc := openSvc(t, t.TempDir())
	_, list := mcpRaw(svc, Actor{}, "", "", "tools/list", nil)
	tools := list["result"].(map[string]any)["tools"].([]any)
	desc, _ := tools[0].(map[string]any)["description"].(string)
	must(t, strings.Contains(desc, "中文关键词可用空格分隔"), "memory_search description %q", desc)
}

func TestSearchCJKKeepsVisibilityAndArchiveIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	svc := openSvc(t, dir)
	projA, projB := filepath.Join(dir, "pa"), filepath.Join(dir, "pb")
	a := Actor{Agent: "agent-a", Project: projA}
	b := Actor{Agent: "agent-b", Project: projB}
	otherInA := Actor{Agent: "agent-b", Project: projA}

	projMem := save(t, svc, a, Input{Text: "团队采用数据库迁移工具管理结构变更", Scope: ScopeProject})
	otherProjMem := save(t, svc, b, Input{Text: "团队采用数据库迁移工具管理结构变更", Scope: ScopeProject})
	agentMem := save(t, svc, Actor{Agent: "agent-a"}, Input{Text: "数据库 迁移 专属成员记录", Scope: ScopeAgent})

	got := searchIDs(t, svc, a, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 2 && (got[0] == projMem.ID || got[0] == agentMem.ID) && (got[1] == projMem.ID || got[1] == agentMem.ID), "agent-a visible %v", got)
	got = searchIDs(t, svc, otherInA, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 1 && got[0] == projMem.ID, "agent-b in project a %v", got)
	got = searchIDs(t, svc, b, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 1 && got[0] == otherProjMem.ID, "project b isolation %v", got)
	got = searchIDs(t, svc, Actor{Agent: "agent-b"}, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 0, "unbound actor leaked %v", got)

	oldRule := save(t, svc, a, Input{Text: "数据库 迁移 规则旧版", Kind: KindRule, Scope: ScopeProject, Key: "db.migration"})
	newRule := save(t, svc, a, Input{Text: "数据库 迁移 规则新版", Kind: KindRule, Scope: ScopeProject, Key: "db.migration"})
	got = searchIDs(t, svc, a, Query{Query: "数据库 迁移", Limit: 10})
	// Same-key differing text stays as two active rows until a reviewed merge draft decides.
	must(t, containsID(got, oldRule.ID) && containsID(got, newRule.ID) && containsID(got, projMem.ID) && containsID(got, agentMem.ID), "same-key rows must both stay visibly active %v old=%v new=%v", got, oldRule.ID, newRule.ID)

	must(t, svc.Forget(ctx, a, projMem.ID) == nil, "forget project memory")
	got = searchIDs(t, svc, a, Query{Query: "数据库 迁移", Limit: 10})
	must(t, !containsID(got, projMem.ID) && containsID(got, newRule.ID) && containsID(got, agentMem.ID), "forgotten leaked %v", got)
}

func containsID(ids []string, want string) bool {
	for _, id := range ids {
		if id == want {
			return true
		}
	}
	return false
}

func TestSearchCJKPersistsAcrossReopenAndCRUD(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	svc, err := NewService(dir)
	must(t, err == nil, "new service: %v", err)
	actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "pa")}
	var version int
	_ = svc.db.QueryRow("PRAGMA user_version").Scan(&version)
	must(t, version == 4, "schema version %d", version)
	saved := save(t, svc, actor, Input{Text: "数据库迁移前的检查清单", Scope: ScopeProject})
	must(t, svc.Close() == nil, "close service")

	svc = openSvc(t, dir)
	got := searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 1 && got[0] == saved.ID, "reopen search %v", got)
	must(t, svc.UpdateItem(ctx, saved.ID, "缓存策略调整记录", KindFact) == nil, "update item")
	got = searchIDs(t, svc, actor, Query{Query: "数据库 迁移", Limit: 10})
	must(t, len(got) == 0, "stale FTS hit after update %v", got)
	got = searchIDs(t, svc, actor, Query{Query: "缓存 策略", Limit: 10})
	must(t, len(got) == 1 && got[0] == saved.ID, "updated text search %v", got)
	must(t, svc.Forget(ctx, actor, saved.ID) == nil, "forget item")
	got = searchIDs(t, svc, actor, Query{Query: "缓存 策略", Limit: 10})
	must(t, len(got) == 0, "forgotten item still searchable %v", got)
}

func TestSearchCJKAtScaleTwoThousandMemories(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	actor, err := normalizeActor(Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "scale")})
	must(t, err == nil, "normalize actor: %v", err)
	target := "用户偏好用 Go 写后端，在数据库迁移时严禁随意新建多余的 SQLite 表。"
	err = svc.write(ctx, func(tx *sql.Tx) error {
		for i := 0; i < 2000; i++ {
			text := fmt.Sprintf("第%d条工程记录：服务部署采用容器编排，配置管理与灰度发布流程说明。", i)
			if i == 17 {
				text = target
			}
			if _, err := svc.saveTx(ctx, tx, actor, Memory{Text: text, Scope: ScopeProject}, false); err != nil {
				return err
			}
		}
		return nil
	})
	must(t, err == nil, "seed 2000 memories: %v", err)
	start := time.Now()
	res, err := svc.Search(ctx, actor, Query{Query: "数据库 迁移", Limit: 10})
	elapsed := time.Since(start)
	must(t, err == nil && len(res) > 0 && res[0].Text == target, "scale search %v len=%d", err, len(res))
	t.Logf("2000-memory CJK multi-term search: hits=%d elapsed=%v", len(res), elapsed)
}

func TestSummarySubscription(t *testing.T) {
	t.Parallel()
	var events chan<- Event
	prompts := make(chan string, 8)
	svc := openSvc(t, t.TempDir(), WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(func(_ context.Context, _, _, user string) (string, error) { prompts <- user; return "{}", nil }))
	send := func(channel, msg string) {
		select {
		case events <- Event{Kind: "turn", AgentID: "agent-a", Channel: channel, UserText: msg}:
		default:
		}
	}
	for _, dream := range []bool{false, false, true} {
		set := func(enabled bool) {
			_, err := svc.SetConfig(context.Background(), Config{Enabled: enabled, DreamEnabled: dream, AgentID: "agent-a", DreamIntervalMinutes: 60})
			if err != nil {
				t.Fatal(err)
			}
		}
		set(false)
		send("public", "disabled")
		if events != nil {
			t.Fatal("still subscribed while disabled")
		}
		set(true)
		send("dm", "private")
		send("public", "fresh"+strings.Repeat("。", defaultExtractMaxChars))
		select {
		case prompt := <-prompts:
			if !strings.Contains(prompt, "fresh") || strings.Contains(prompt, "disabled") || strings.Contains(prompt, "private") {
				t.Fatal(prompt)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("missing fresh turn")
		}
	}
}

func TestWorkerIdlePollBudgetAndPromptShutdown(t *testing.T) {
	t.Parallel()
	must(t, defaultWorkerTickInterval >= 30*time.Second && defaultWorkerTickInterval <= 60*time.Second,
		"defaultWorkerTickInterval=%v must stay in [30s, 60s]", defaultWorkerTickInterval)

	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		var nowCalls atomic.Int32
		svc, err := NewService(dir, WithNow(func() time.Time {
			nowCalls.Add(1)
			return time.Now()
		}))
		must(t, err == nil, "NewService: %v", err)
		defer func() { _ = svc.Close() }()

		_, err = svc.SetConfig(context.Background(), Config{
			DreamEnabled:         true,
			DreamIntervalMinutes: 60,
			AgentID:              "agent-a",
		})
		must(t, err == nil && svc.WorkerRunning(), "enable dream worker: %v", err)

		// Wait until the worker goroutine settles in its select loop.
		synctest.Wait()
		baseline := nowCalls.Load()

		// Over 29 virtual seconds, default 30-60s tick must fire 0 times (catches regression back to 1s).
		time.Sleep(29 * time.Second)
		synctest.Wait()
		delta29 := nowCalls.Load() - baseline
		must(t, delta29 == 0, "worker polled %d times within 29s (default interval %v)", delta29, defaultWorkerTickInterval)

		// Over 60 virtual seconds total, default 30-60s tick must fire 1..2 times (30s -> 2, 60s -> 1).
		time.Sleep(31 * time.Second)
		synctest.Wait()
		delta60 := nowCalls.Load() - baseline
		must(t, delta60 >= 1 && delta60 <= 2, "worker polled %d times over 60s (expected 1..2 for 30-60s interval)", delta60)

		// Closing must wake ctx.Done() immediately in virtual time without waiting for the next tick.
		start := time.Now()
		must(t, svc.Close() == nil, "close service")
		elapsed := time.Since(start)
		must(t, !svc.WorkerRunning() && elapsed < 100*time.Millisecond, "slow shutdown: running=%v elapsed=%v", svc.WorkerRunning(), elapsed)
	})
}

func TestMemoryMissingContextErrorsAndCrossProjectDenial(t *testing.T) {
	t.Parallel()
	dir, ctx := t.TempDir(), context.Background()
	svc := openSvc(t, dir)
	projA, projB := filepath.Join(dir, "pa"), filepath.Join(dir, "pb")

	_, err := svc.Save(ctx, Actor{}, Input{Text: "needs agent", Scope: ScopeAgent})
	must(t, errors.Is(err, ErrContextRequired) && !errors.Is(err, ErrDenied) && strings.Contains(err.Error(), "CLOWDER_AGENT_ID"), "agent missing err: %v", err)

	text, isErr := tool(t, svc, Actor{}, "memory_save", map[string]any{"text": "needs agent", "scope": "agent"})
	must(t, isErr && strings.Contains(text, "CLOWDER_AGENT_ID") && strings.Contains(text, "--agent") && !strings.Contains(text, "access denied"), "mcp agent missing: %s", text)

	cases := []struct {
		name  string
		actor Actor
		want  string
	}{
		{"no topic", Actor{Agent: "codex"}, "CLOWDER_TOPIC_ID"},
		{"topic not found", Actor{Agent: "codex", ProjectIssue: ProjectIssueTopicNotFound}, "topic not found"},
		{"topic unbound", Actor{Agent: "codex", ProjectIssue: ProjectIssueTopicNoProject}, "no bound project"},
	}
	for _, tc := range cases {
		_, err := svc.Save(ctx, tc.actor, Input{Text: "needs project", Scope: ScopeProject})
		must(t, errors.Is(err, ErrContextRequired) && !errors.Is(err, ErrDenied) && strings.Contains(err.Error(), tc.want), "%s save err: %v", tc.name, err)
		text, isErr := tool(t, svc, tc.actor, "memory_save", map[string]any{"text": "needs project", "scope": "project"})
		must(t, isErr && strings.Contains(text, tc.want) && !strings.Contains(text, "access denied"), "%s mcp err: %s", tc.name, text)
	}

	// ProjectIssue must not leak into memory_context identity JSON.
	ctxText, ctxErr := tool(t, svc, Actor{Agent: "codex", ProjectIssue: ProjectIssueTopicNoProject}, "memory_context", map[string]any{})
	must(t, !ctxErr && !strings.Contains(ctxText, "ProjectIssue") && !strings.Contains(ctxText, "topic_no_project"), "memory_context leaked internal field: %s", ctxText)

	// Forged cross-project requests must still return access denied.
	for _, actor := range []Actor{{Agent: "codex", Project: projA}, {Agent: "codex"}} {
		text, isErr := tool(t, svc, actor, "memory_save", map[string]any{"text": "forged", "scope": "project", "project": projB})
		must(t, isErr && strings.Contains(text, `"access denied"`), "forged project must be denied for %+v: %s", actor, text)
	}

	// Forget across scopes must still return ErrDenied without leaking scope existence.
	saved := save(t, svc, Actor{Agent: "codex", Project: projA}, Input{Text: "projA secret", Scope: ScopeProject})
	err = svc.Forget(ctx, Actor{Agent: "codex"}, saved.ID)
	must(t, errors.Is(err, ErrDenied) && !errors.Is(err, ErrContextRequired), "forget without project must stay ErrDenied: %v", err)
}

func mockDuplicateProposals(user string, markers ...string) string {
	var rows []struct {
		ID   string `json:"id"`
		Kind string `json:"kind"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(user), &rows); err != nil {
		return `{"proposals":[]}`
	}
	proposals := []proposal{}
	for _, marker := range markers {
		var matched []int
		for i, r := range rows {
			if strings.Contains(r.Text, marker) {
				matched = append(matched, i)
			}
		}
		if len(matched) >= 2 {
			// rows are newest-first: smaller index is newer, larger index is older.
			proposals = append(proposals, proposal{
				Older:  rows[matched[len(matched)-1]].ID,
				Newer:  rows[matched[0]].ID,
				Reason: "duplicate",
			})
		}
	}
	b, _ := json.Marshal(map[string]any{"proposals": proposals})
	return string(b)
}

func slowDream(ctx context.Context, _, _, user string) (string, error) {
	select {
	case <-time.After(75 * time.Second):
		return mockDuplicateProposals(user, "sample", "other"), nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func TestSlowDreamDoesNotOverlapIdleTick(t *testing.T) {
	t.Parallel()
	for _, first := range []string{"manual", "idle"} {
		t.Run(first, func(t *testing.T) {
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				var calls atomic.Int32
				svc := openSvc(t, dir, WithCompleter(func(ctx context.Context, agentID, system, input string) (string, error) {
					calls.Add(1)
					return slowDream(ctx, agentID, system, input)
				}))
				ctx := t.Context()
				// Keep two active rows after consolidation so the next tick must
				// recognize the committed scope even though it still has enough rows.
				for _, text := range []string{"sample pair", "sample-pair", "another fact"} {
					save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: text})
				}
				_, err := svc.SetConfig(ctx, Config{AgentID: "reviewer", DreamEnabled: true, DreamIntervalMinutes: 1})
				must(t, err == nil, "configure: %v", err)
				synctest.Wait()
				if first == "idle" {
					time.Sleep(time.Minute)
					synctest.Wait()
					must(t, calls.Load() == 1, "idle run did not start")
				}
				start := time.Now()
				_, err = svc.Dream(ctx)
				if first == "idle" {
					must(t, errors.Is(err, ErrDreamBusy) && time.Since(start) == 0, "overlap: %v after %v", err, time.Since(start))
				} else {
					must(t, err == nil, "manual run: %v", err)
				}
				time.Sleep(90 * time.Second)
				synctest.Wait()
				runs, err := svc.ListDreams(ctx)
				must(t, err == nil && len(runs) == 1 && calls.Load() == 1, "calls=%d runs=%+v err=%v", calls.Load(), runs, err)
				items, err := svc.ListItems(ctx, "", ScopeGlobal)
				must(t, err == nil && len(items) == 2, "active items: %+v %v", items, err)
			})
		})
	}
}

func TestSlowDreamRejectsEditsToEitherSide(t *testing.T) {
	t.Parallel()
	for _, side := range []string{"older", "newer"} {
		t.Run(side, func(t *testing.T) {
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				ctx := t.Context()
				svc := openSvc(t, dir, WithCompleter(slowDream))
				_, err := svc.SetConfig(ctx, Config{AgentID: "reviewer"})
				must(t, err == nil, "configure: %v", err)
				older := save(t, svc, Actor{}, Input{Text: "sample pair"})
				newer := save(t, svc, Actor{}, Input{Text: "sample-pair"})
				// A second pair would be archived first if the scope were partially applied.
				save(t, svc, Actor{}, Input{Text: "other pair"})
				save(t, svc, Actor{}, Input{Text: "other-pair"})
				id := older.ID
				if side == "newer" {
					id = newer.ID
				}
				edited := make(chan error, 1)
				time.AfterFunc(time.Minute, func() {
					edited <- svc.UpdateItem(ctx, id, "user revision", KindFact)
				})
				_, err = svc.Dream(ctx)
				must(t, <-edited == nil && errors.Is(err, ErrDreamConflict), "stale review: %v", err)
				runs, err := svc.ListDreams(ctx)
				must(t, err == nil && len(runs) == 0, "stale run logged: %v %v", runs, err)
				items, err := svc.ListItems(ctx, "", ScopeGlobal)
				must(t, err == nil && len(items) == 4, "partial archive: %v %v", items, err)

				runs, err = svc.Dream(ctx)
				must(t, err == nil && len(runs) == 1 && runs[0].Summary == "去重合并 1 条", "fresh run: %v %v", runs, err)
				items, err = svc.ListItems(ctx, "user revision", ScopeGlobal)
				must(t, err == nil && len(items) == 1 && items[0].ID == id, "lost user edit: %v %v", items, err)
			})
		})
	}
}

func TestDreamTimeoutBudgetCallerDeadlineCancelAndNoReplay(t *testing.T) {
	t.Parallel()
	must(t, DefaultExtractTimeout == 60*time.Second && DefaultDreamTimeout > DefaultExtractTimeout,
		"expected DefaultDreamTimeout (%v) > DefaultExtractTimeout (%v)", DefaultDreamTimeout, DefaultExtractTimeout)

	t.Run("slow_success_past_60s_within_default_dream_budget", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var extractRem, dreamRem time.Duration
			var events chan<- Event
			comp := func(ctx context.Context, _, system, user string) (string, error) {
				dl, ok := ctx.Deadline()
				must(t, ok, "expected deadline on %s call", system)
				rem := time.Until(dl)
				if system == extractSystemZh || system == extractSystemEn {
					extractRem = rem
					return `{"summary":"","facts":[]}`, nil
				}
				dreamRem = rem
				// Take 65s (> old 60s hard cutoff, < default 4m dream budget).
				select {
				case <-time.After(65 * time.Second):
					return mockDuplicateProposals(user, "Redis"), nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			}
			svc, err := NewService(dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
			must(t, err == nil, "NewService: %v", err)
			defer func() { _ = svc.Close() }()

			ctx := context.Background()
			_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "SetConfig: %v", err)

			actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-slow")}
			events <- Event{Kind: "turn", TopicID: "t1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", UserText: "hello"}
			synctest.Wait()
			time.Sleep(defaultExtractIdleWindow + defaultWorkerTickInterval)
			synctest.Wait()
			must(t, extractRem > 55*time.Second && extractRem <= DefaultExtractTimeout, "extract budget = %v", extractRem)

			save(t, svc, actor, Input{Text: "缓存使用 Redis 集群", Scope: ScopeProject})
			save(t, svc, actor, Input{Text: "缓存使用Redis集群。", Scope: ScopeProject})

			runs, err := svc.Dream(ctx)
			must(t, err == nil && len(runs) == 1 && strings.Contains(runs[0].Summary, "去重合并"), "slow dream failed: err=%v runs=%+v", err, runs)
			must(t, dreamRem > 3*time.Minute && dreamRem <= DefaultDreamTimeout, "dream budget = %v", dreamRem)
		})
	})

	t.Run("timeout_after_first_scope_does_not_replay_committed_scope", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			callsByText := map[string]int{}
			comp := func(ctx context.Context, _, _, user string) (string, error) {
				mu.Lock()
				switch {
				case strings.Contains(user, "SCOPE-A"):
					callsByText["A"]++
				case strings.Contains(user, "SCOPE-B"):
					callsByText["B"]++
				}
				mu.Unlock()
				if strings.Contains(user, "SCOPE-A") {
					select {
					case <-time.After(10 * time.Second):
						return mockDuplicateProposals(user, "SCOPE-A"), nil
					case <-ctx.Done():
						return "", ctx.Err()
					}
				}
				// Scope B exceeds the default dream budget.
				<-ctx.Done()
				return "", ctx.Err()
			}
			svc, err := NewService(dir, WithCompleter(comp), withDreamBudget(3, dreamMaxPromptRunes))
			must(t, err == nil, "NewService: %v", err)
			defer func() { _ = svc.Close() }()

			ctx := context.Background()
			_, err = svc.SetConfig(ctx, Config{DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "SetConfig: %v", err)

			// Scope A has newer timestamp so scopeGroups orders it first.
			projB := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-b")}
			save(t, svc, projB, Input{Text: "SCOPE-B 记忆一", Scope: ScopeProject})
			save(t, svc, projB, Input{Text: "SCOPE-B 记忆二", Scope: ScopeProject})
			time.Sleep(10 * time.Millisecond)
			projA := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-a")}
			save(t, svc, projA, Input{Text: "SCOPE-A 重复内容", Scope: ScopeProject})
			save(t, svc, projA, Input{Text: "SCOPE-A重复内容。", Scope: ScopeProject})

			start := time.Now()
			runs, err := svc.Dream(ctx)
			elapsed := time.Since(start)
			must(t, errors.Is(err, ErrDreamTimeout) && errors.Is(err, context.DeadlineExceeded), "expected ErrDreamTimeout, got %v", err)
			must(t, elapsed >= DefaultDreamTimeout-time.Second && elapsed <= DefaultDreamTimeout+time.Second, "unexpected elapsed %v", elapsed)
			must(t, len(runs) == 1 && strings.Contains(runs[0].Summary, "去重合并"), "committed scope A run missing: %+v", runs)

			mu.Lock()
			gotA, gotB := callsByText["A"], callsByText["B"]
			mu.Unlock()
			must(t, gotA == 1 && gotB == 1, "expected each scope called once without replay: A=%d B=%d", gotA, gotB)

			persistedRuns, err := svc.ListDreams(ctx)
			must(t, err == nil && len(persistedRuns) == 1 && persistedRuns[0].ID == runs[0].ID, "persisted runs=%+v err=%v", persistedRuns, err)
			itemsA, err := svc.ListItems(ctx, "SCOPE-A", ScopeProject)
			must(t, err == nil && len(itemsA) == 1, "scope A dedup not persisted: %+v %v", itemsA, err)
			itemsB, err := svc.ListItems(ctx, "SCOPE-B", ScopeProject)
			must(t, err == nil && len(itemsB) == 2, "scope B unexpectedly mutated: %+v %v", itemsB, err)
		})
	})

	t.Run("respects_shorter_caller_deadline_and_explicit_cancel", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			comp := func(ctx context.Context, _, _, _ string) (string, error) {
				<-ctx.Done()
				return "", ctx.Err()
			}
			svc, err := NewService(dir, WithCompleter(comp), withDreamBudget(3, dreamMaxPromptRunes))
			must(t, err == nil, "NewService: %v", err)
			defer func() { _ = svc.Close() }()

			ctx := context.Background()
			_, err = svc.SetConfig(ctx, Config{DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "SetConfig: %v", err)
			actor := Actor{Agent: "agent-a", Project: filepath.Join(dir, "proj-c")}
			save(t, svc, actor, Input{Text: "待整理条目一", Scope: ScopeProject})
			save(t, svc, actor, Input{Text: "待整理条目二", Scope: ScopeProject})

			// Shorter caller deadline (20s < 4m default) must be respected.
			shortCtx, shortCancel := context.WithTimeout(ctx, 20*time.Second)
			defer shortCancel()
			start := time.Now()
			_, err = svc.Dream(shortCtx)
			elapsed := time.Since(start)
			must(t, errors.Is(err, ErrDreamTimeout) && errors.Is(err, context.DeadlineExceeded), "short deadline err: %v", err)
			must(t, elapsed >= 19*time.Second && elapsed <= 21*time.Second, "short deadline elapsed=%v", elapsed)

			// Explicit caller cancel must return context.Canceled, not ErrDreamTimeout.
			cancelCtx, cancel := context.WithCancel(ctx)
			go func() {
				time.Sleep(5 * time.Second)
				cancel()
			}()
			start = time.Now()
			_, err = svc.Dream(cancelCtx)
			elapsed = time.Since(start)
			must(t, errors.Is(err, context.Canceled) && !errors.Is(err, ErrDreamTimeout), "cancel err: %v", err)
			must(t, elapsed >= 4*time.Second && elapsed <= 6*time.Second, "cancel elapsed=%v", elapsed)
		})
	})
}

func TestDreamTransparencyRelatedRedactionAndRollback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "proj")}

	// 1. Legacy key-correction dream still renders Related snapshot, preview, and restores.
	//    Saving two same-key rows no longer records a correction automatically (PR-5).
	oldRule := save(t, svc, actor, Input{Text: "旧规则：发布前跑全量测试", Kind: KindRule, Scope: ScopeProject, Key: "release.check"})
	newRule := save(t, svc, actor, Input{Text: "新规则：发布前跑单测和静态门禁", Kind: KindRule, Scope: ScopeProject, Key: "release.check"})
	legacyOld := oldRule
	legacyAfter := oldRule
	legacyAfter.Archived = "superseded"
	rel := newRule
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		if err := svc.put(ctx, tx, &legacyAfter); err != nil {
			return err
		}
		legacyChanges, _ := json.Marshal([]dreamChange{{Before: legacyOld, After: legacyAfter, Related: &rel, Action: "superseded"}})
		_, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('leg-key','project',?,1700000000001,'correction','冲突消解 1 条',?,0)", actor.Project, string(legacyChanges))
		return err
	}) == nil, "seed legacy key correction run")
	runs, err := svc.ListDreams(ctx)
	must(t, err == nil && len(runs) == 1, "list dreams %v %+v", err, runs)
	r := runs[0]
	must(t, r.Reason == "correction" && r.Scope == ScopeProject && r.ChangeCount == 1 && !r.PreviewHidden && strings.Contains(r.Preview, "旧规则"), "run view %+v", r)
	detail, err := svc.GetDreamDetail(ctx, r.ID)
	must(t, err == nil && len(detail.Changes) == 1, "detail %v %+v", err, detail)
	ch := detail.Changes[0]
	must(t, ch.Action == "superseded" && ch.Restorable && ch.Before != nil && ch.Before.ID == oldRule.ID && ch.Related != nil && ch.Related.ID == newRule.ID, "detail change %+v", ch)

	// 2. Forgetting Related hides Related text strictly while keeping Before readable.
	must(t, svc.DeleteItem(ctx, newRule.ID) == nil, "forget related")
	detail, err = svc.GetDreamDetail(ctx, r.ID)
	must(t, err == nil && detail.Changes[0].Related == nil && detail.Changes[0].RelatedUnavailable == "forgotten" && detail.Changes[0].Before != nil && detail.Changes[0].Restorable, "related redaction %+v", detail.Changes[0])

	// 3. Forgetting Before (via forgotten row with same fingerprint) hides both Preview and Detail Before.
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		forgotten := oldRule
		forgotten.ID = "forgotten-copy"
		forgotten.Archived = "forgotten"
		return svc.put(ctx, tx, &forgotten)
	}) == nil, "seed forgotten copy")
	runs, err = svc.ListDreams(ctx)
	must(t, err == nil && runs[0].PreviewHidden && runs[0].Preview == "", "preview hidden %+v", runs[0])
	detail, err = svc.GetDreamDetail(ctx, r.ID)
	must(t, err == nil && detail.Changes[0].Before == nil && detail.Changes[0].Unavailable == "forgotten" && !detail.Changes[0].Restorable, "before redaction %+v", detail.Changes[0])

	// 4. Rollback reports skipped count when blocked by forgotten fence.
	rb, err := svc.RollbackDream(ctx, r.ID)
	must(t, err == nil && rb.Restored == 0 && rb.Skipped == 1 && rb.RolledBack, "rollback skipped %v %+v", err, rb)

	// 5. Legacy dream JSON without related field degrades cleanly.
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		legacyOld := Memory{ID: "leg-old", Scope: ScopeGlobal, Kind: KindFact, Text: "早期规则正文内容", Version: 1, Updated: 1700000000000}
		legacyAfter := legacyOld
		legacyAfter.Archived = "superseded"
		if err := svc.put(ctx, tx, &legacyAfter); err != nil {
			return err
		}
		raw, _ := json.Marshal([]dreamChange{{Before: legacyOld, After: legacyAfter, Action: "superseded"}})
		_, err := tx.ExecContext(ctx, "INSERT INTO dream_runs(id,scope,owner,at,reason,summary,changes,rolled_back) VALUES('leg-run','global','',1700000000001,'correction','冲突消解 1 条',?,0)", string(raw))
		return err
	}) == nil, "seed legacy run")
	legDetail, err := svc.GetDreamDetail(ctx, "leg-run")
	must(t, err == nil && len(legDetail.Changes) == 1 && legDetail.Changes[0].Related == nil && legDetail.Changes[0].RelatedUnavailable == "" && legDetail.Changes[0].Before != nil && legDetail.Changes[0].Restorable, "legacy detail %+v", legDetail)

	// 6. Unknown dream returns ErrNotFound.
	_, err = svc.GetDreamDetail(ctx, "missing-dream-id")
	must(t, errors.Is(err, ErrNotFound), "missing detail err %v", err)

	// 7. Validate both sides in the write transaction before applying any edits.
	var run DreamRunView
	apply := func(edits ...dreamChange) error {
		return svc.write(ctx, func(tx *sql.Tx) error {
			if err := checkDreamSnapshot(ctx, tx, nil, edits); err != nil {
				return err
			}
			var e error
			run, _, _, e = svc.applyDreamTx(ctx, tx, ScopeProject, actor.Project, "idle", nil, edits)
			return e
		})
	}
	stale := save(t, svc, actor, Input{Text: "并发版本一", Scope: ScopeProject})
	must(t, svc.UpdateItem(ctx, stale.ID, "并发版本二", stale.Kind) == nil, "bump version")
	must(t, errors.Is(apply(dreamChange{Before: stale}), ErrDreamConflict), "stale version")
	older := save(t, svc, actor, Input{Text: "保留项失效测试-旧", Scope: ScopeProject})
	newer := save(t, svc, actor, Input{Text: "保留项失效测试-新", Scope: ScopeProject})
	must(t, svc.DeleteItem(ctx, newer.ID) == nil, "forget newer before commit")
	edit := dreamChange{Before: older, After: older, Related: &newer, Action: "duplicate"}
	edit.After.Archived = edit.Action
	must(t, errors.Is(apply(edit), ErrDreamConflict), "forgotten related")

	// 8. Once archived, a cannot be archived again or kept as another edit's target.
	a := save(t, svc, actor, Input{Text: "同批归档", Scope: ScopeProject})
	first := dreamChange{Before: a, After: a, Action: "duplicate"}
	first.After.Archived, edit.Related = first.Action, &a
	must(t, apply(first, first, edit) == nil, "apply batch")
	detail, err = svc.GetDreamDetail(ctx, run.ID)
	must(t, err == nil && len(detail.Changes) == 1 && detail.Changes[0].Before != nil && detail.Changes[0].Before.ID == a.ID, "unexpected changes %+v %v", detail, err)
	stillActive, err := svc.Search(ctx, actor, Query{Query: older.Text, Limit: 5})
	must(t, err == nil && len(stillActive) == 1 && stillActive[0].ID == older.ID, "older must stay active %+v %v", stillActive, err)

	// 9. recordDream does not leak raw Preview (SE P1-1), and ListDreams reports RestorableCount (SE P2-2).
	must(t, r.ChangeCount == 1 && r.RestorableCount == 1, "expected restorable count 1, got %+v", r)
	var directRun DreamRunView
	must(t, svc.write(ctx, func(tx *sql.Tx) error {
		var e error
		directRun, e = svc.recordDream(ctx, tx, ScopeProject, actor.Project, "manual", "去重合并 1 条", []dreamChange{{Before: oldRule, After: oldRule, Action: "duplicate"}})
		return e
	}) == nil, "recordDream direct")
	must(t, directRun.Preview == "", "recordDream must not return unredacted preview, got %q", directRun.Preview)
	listedAfter, err := svc.ListDreams(ctx)
	must(t, err == nil, "list dreams after direct %v", err)
	for _, lr := range listedAfter {
		if lr.ID == directRun.ID {
			must(t, lr.PreviewHidden && lr.Preview == "" && lr.RestorableCount == 0, "forgotten run should hide preview and report restorableCount=0: %+v", lr)
		}
	}
}

func TestExtractPromptContractsByLocale(t *testing.T) {
	t.Parallel()
	must(t, extractSystemZh != extractSystemEn, "zh and en extract prompts must differ")
	must(t, strings.Contains(extractSystemZh, "简体中文") && !strings.Contains(extractSystemZh, `"summary"`),
		"zh prompt must require Simplified Chinese and drop summary: %s", extractSystemZh)
	must(t, strings.Contains(extractSystemEn, "English") && !strings.Contains(extractSystemEn, `"summary"`),
		"en prompt must require English and drop summary: %s", extractSystemEn)
	must(t, strings.Contains(extractSystemZh, `{"facts":[]}`) && strings.Contains(extractSystemEn, `{"facts":[]}`),
		"both prompts must allow returning no facts")
	must(t, extractSystemFor(i18n.LocaleZhCN) == extractSystemZh && extractSystemFor(i18n.LocaleEn) == extractSystemEn,
		"extractSystemFor locale mapping broken")
}

func TestAutoExtractFollowsConfiguredLocale(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, tc := range []struct {
		name       string
		locale     func(context.Context) i18n.Locale
		wantSystem string
	}{
		{"default_zh", nil, extractSystemZh},
		{"explicit_en", func(context.Context) i18n.Locale { return i18n.LocaleEn }, extractSystemEn},
		{"empty_fallback_zh", func(context.Context) i18n.Locale { return "" }, extractSystemZh},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotSystem string
			var gotUser string
			comp := func(_ context.Context, agentID, system, user string) (string, error) {
				gotSystem, gotUser = system, user
				return `{"facts":[{"text":"提炼语言跟随界面语言","kind":"fact"}]}`, nil
			}
			opts := []Option{WithCompleter(comp)}
			if tc.locale != nil {
				opts = append(opts, WithLocale(tc.locale))
			}
			svc := openSvc(t, t.TempDir(), opts...)
			_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "set config: %v", err)
			actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "p-locale")}
			err = svc.handleTurn(ctx, svc.Store, comp, Event{
				Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project,
				Channel: "public", UserText: "记住：提炼语言要跟界面一致 token: abcdefghijklmnopqrstuvwxyz",
			})
			must(t, err == nil, "handleTurn: %v", err)
			must(t, gotSystem == tc.wantSystem && strings.Contains(gotUser, "提炼语言") && !strings.Contains(gotUser, "abcdefghijklmnopqrstuvwxyz"),
				"extract prompt locale mismatch: system=%q user=%q", gotSystem, gotUser)
			items, err := svc.ListItems(ctx, "提炼语言", ScopeProject)
			must(t, err == nil && len(items) == 1 && items[0].Kind == KindFact && items[0].Text == "提炼语言跟随界面语言",
				"fact not saved: %+v %v", items, err)
		})
	}
}

func TestAutoExtractIgnoresLegacySummaryAndSavesExplicitEpisode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var reply string
	comp := func(context.Context, string, string, string) (string, error) { return reply, nil }
	svc := openSvc(t, t.TempDir(), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config: %v", err)
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "p-summary")}
	run := func() {
		t.Helper()
		err := svc.handleTurn(ctx, svc.Store, comp, Event{
			Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project,
			Channel: "public", UserText: "这条消息只是任务流转汇报",
		})
		must(t, err == nil, "handleTurn: %v", err)
	}

	// Legacy models may still emit a summary; it must be silently ignored and never stored as an episode.
	reply = `{"summary":"该消息仅说明任务流转，没有值得长期记住的规则","facts":[]}`
	run()
	items, err := svc.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(items) == 0, "legacy summary stored as memory: %+v %v", items, err)

	// An explicitly structured episode fact remains accepted.
	reply = `{"summary":"元评价","facts":[{"text":"发布前必须实跑全量相关门禁","kind":"episode"}]}`
	run()
	items, err = svc.ListItems(ctx, "全量相关门禁", ScopeProject)
	must(t, err == nil && len(items) == 1 && items[0].Kind == KindEpisode && items[0].Text == "发布前必须实跑全量相关门禁",
		"explicit episode not saved: %+v %v", items, err)
}

func TestExtractionCapsFactsAtFourAndPromptsRejectNoise(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	// maxFacts is capped at 6 for batched extraction and prompts explicitly reject PR/stage/approval noise
	// and merge repeated phrasings of the same preference/rule.
	must(t, maxFacts == 6, "maxFacts should be 6, got %d", maxFacts)
	must(t, strings.Contains(extractSystemZh, "PR 流水") && strings.Contains(extractSystemZh, "阶段汇报") && strings.Contains(extractSystemZh, "临时审批等待"),
		"zh prompt must reject PR logs, stage reports and approval waits: %s", extractSystemZh)
	must(t, strings.Contains(extractSystemZh, "合并为 1 条") && strings.Contains(strings.ToLower(extractSystemEn), "merge multiple phrasings"),
		"both prompts must instruct merging duplicate preferences/rules")
	lowEn := strings.ToLower(extractSystemEn)
	must(t, strings.Contains(lowEn, "pr logs") && strings.Contains(lowEn, "stage reports") && strings.Contains(lowEn, "approval"),
		"en prompt must reject PR logs, stage reports and approval waits: %s", extractSystemEn)
	svc := openSvc(t, t.TempDir())
	a, err := parseAnalysis(`{"facts":[
		{"text":"事实一","kind":"fact"},
		{"text":"事实二","kind":"rule","key":"k2"},
		{"text":"事实三","kind":"preference"},
		{"text":"事实四","kind":"reference"},
		{"text":"事实五","kind":"episode"},
		{"text":"事实六","kind":"procedure"},
		{"text":"事实七","kind":"fact"}
	]}`)
	must(t, err == nil && len(a.Facts) == 6 && a.Facts[5].Text == "事实六", "maxFacts cap not applied: %+v %v", a.Facts, err)

	var reply string
	comp := func(context.Context, string, string, string) (string, error) { return reply, nil }
	svc = openSvc(t, t.TempDir(), WithCompleter(comp))
	_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config: %v", err)
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "p-pr")}
	reply = `{"facts":[
		{"text":"PR #1 已提","kind":"episode"},
		{"text":"阶段汇报二","kind":"fact"},
		{"text":"等待审批三","kind":"fact"},
		{"text":"真正长期规则四","kind":"rule","key":"release.rule"},
		{"text":"项目事实五","kind":"fact"},
		{"text":"项目流程六","kind":"procedure"},
		{"text":"超过上限的第七条","kind":"fact"}
	]}`
	err = svc.handleTurn(ctx, svc.Store, comp, Event{
		Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project,
		Channel: "public", UserText: "把全量相关门禁跑完再合",
	})
	must(t, err == nil, "handleTurn: %v", err)
	items, err := svc.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(items) == 5, "project facts: %+v %v", items, err)
	global, err := svc.ListItems(ctx, "", ScopeGlobal)
	must(t, err == nil && len(global) == 1 && global[0].Kind == KindRule, "global rule: %+v %v", global, err)
	for _, it := range items {
		must(t, it.Text != "超过上限的第七条", "seventh fact must be dropped by maxFacts: %+v", items)
	}
}

func TestHandleTurnAttributesProjectlessLocalUserEventToOrganizer(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const fact = "周报模板位于文档目录"
	comp := func(_ context.Context, agentID, _, user string) (string, error) {
		if agentID != "agent-organizer" {
			t.Errorf("extractor agent = %q, want organizer", agentID)
		}
		if !strings.Contains(user, fact) {
			t.Errorf("extractor input missing user text: %s", user)
		}
		return `{"facts":[{"text":"周报模板位于文档目录","kind":"fact"}]}`, nil
	}
	svc := openSvc(t, t.TempDir(), WithCompleter(comp))
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-organizer"})
	must(t, err == nil, "set config: %v", err)

	// A local user public message in a topic with no bound project: AgentID and Project are
	// both empty (memory_hook emits no agent identity for user input).
	err = svc.handleTurn(ctx, svc.Store, comp, Event{
		Kind: "turn", TopicID: "topic-1", AgentID: "", Project: "", Channel: "public",
		MessageID: "msg-1", UserText: fact,
	})
	must(t, err == nil, "handleTurn: %v", err)

	// Stored under the organizer's agent scope: visible to the organizer, invisible to others.
	owner := Actor{Agent: "agent-organizer"}
	other := Actor{Agent: "agent-other"}
	items, err := svc.ListItems(ctx, "", ScopeAgent)
	must(t, err == nil, "list agent scope: %v", err)
	must(t, len(items) == 1 && items[0].Text == "周报模板位于文档目录" && items[0].Scope == ScopeAgent && items[0].AgentID == "agent-organizer" && items[0].ProjectID == "",
		"projectless user event must be owned by organizer: %+v %v", items, err)
	got := searchIDs(t, svc, owner, Query{Query: "周报", Limit: 10})
	must(t, len(got) == 1 && got[0] == items[0].ID, "organizer should read own item: %v", got)
	got = searchIDs(t, svc, other, Query{Query: "周报", Limit: 10})
	must(t, len(got) == 0, "other agent must not read organizer-owned memory: %v", got)
	// Another agent identity can never be granted the organizer-owned row via a forged owner.
	forged := Actor{Agent: "agent-other", Project: ""}
	got = searchIDs(t, svc, forged, Query{Query: "周报", Limit: 10})
	must(t, len(got) == 0, "forged actor must not read organizer-owned memory: %v", got)
}

func TestHandleTurnRejectedAfterDisableOrAgentSwitchDuringExtraction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var svc *Service
	completer := func(context.Context, string, string, string) (string, error) {
		// Simulate config changing while the model call is in flight.
		_, _ = svc.SetConfig(ctx, Config{Enabled: false, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		return `{"facts":[{"text":"停用后在途写入","kind":"fact"}]}`, nil
	}
	svc = openSvc(t, t.TempDir(), WithCompleter(completer))
	_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config enable: %v", err)
	actor := Actor{Agent: "agent-a", Project: filepath.Join(t.TempDir(), "p-off")}
	ev := Event{Kind: "turn", TopicID: "topic-1", AgentID: actor.Agent, Project: actor.Project, Channel: "public", UserText: "记住部署端口 9090"}
	must(t, svc.handleTurn(ctx, svc.Store, completer, ev) == nil, "handleTurn disabled path")
	items, err := svc.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(items) == 0, "in-flight write must be dropped after disable: %+v %v", items, err)

	// Switch to another agent while extraction is in flight -> also dropped.
	switchCompleter := func(context.Context, string, string, string) (string, error) {
		_, _ = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-b"})
		return `{"facts":[{"text":"换猫后在途写入","kind":"fact"}]}`, nil
	}
	_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
	must(t, err == nil, "set config agent-a: %v", err)
	must(t, svc.handleTurn(ctx, svc.Store, switchCompleter, ev) == nil, "handleTurn switched path")
	items, err = svc.ListItems(ctx, "", ScopeProject)
	must(t, err == nil && len(items) == 0, "in-flight write must be dropped after agent switch: %+v %v", items, err)
}

func TestHandleTurnGlobalScopeAndForgottenRules(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	a, b := Actor{Project: t.TempDir()}, Actor{Project: t.TempDir()}
	svc := openSvc(t, t.TempDir())
	_, err := svc.SetConfig(ctx, Config{Enabled: true, AgentID: "organizer", DreamIntervalMinutes: 60})
	must(t, err == nil, "config: %v", err)
	for _, scope := range []string{ScopeGlobal, ScopeProject} {
		m := save(t, svc, a, Input{Scope: scope, Kind: KindRule, Text: "retired" + scope})
		if scope == ScopeProject {
			must(t, len(searchIDs(t, svc, b, Query{Query: m.Text})) == 0, "project rule leaked")
		}
		if err := svc.Forget(ctx, a, m.ID); err != nil {
			t.Fatal(err)
		}
	}
	comp := func(context.Context, string, string, string) (string, error) {
		return `{"facts":[{"kind":"rule","text":"retiredglobal"},{"kind":"rule","text":"retiredproject"},{"kind":"rule","text":"portableRule"}]}`, nil
	}
	err = svc.handleTurn(ctx, svc.Store, comp, Event{Kind: "turn", Channel: "public", Project: a.Project, UserText: "retiredglobal retiredproject portableRule"})
	must(t, err == nil, "turn: %v", err)
	rows, err := svc.ListItems(ctx, "", ScopeGlobal)
	must(t, err == nil && len(rows) == 1 && rows[0].Text == "portableRule", "global: %+v %v", rows, err)
	must(t, len(searchIDs(t, svc, b, Query{Query: "portableRule"})) == 1, "missing cross-project rule")
	save(t, svc, a, Input{Scope: ScopeGlobal, Kind: KindRule, Text: "retiredglobal"})
	must(t, len(searchIDs(t, svc, b, Query{Query: "retiredglobal"})) == 1, "explicit save blocked")
}

func TestMemoryAutomationOffSkipsExtraction(t *testing.T) {
	t.Parallel()
	ctx, dir := context.Background(), t.TempDir()
	comp := func(context.Context, string, string, string) (string, error) {
		t.Error("unexpected model call")
		return "", nil
	}
	svc := openSvc(t, dir, WithCompleter(comp))
	check := func() {
		t.Helper()
		must(t, !svc.WorkerRunning(), "worker running with automation off")
		if err := svc.handleTurn(ctx, svc.Store, comp, Event{Kind: "turn", Channel: "public", UserText: "remember this"}); err != nil {
			t.Fatal(err)
		}
	}
	check()
	for _, on := range []bool{true, false} {
		if _, err := svc.SetConfig(ctx, Config{Enabled: on, DreamEnabled: on, AgentID: "organizer", DreamIntervalMinutes: 60}); err != nil {
			t.Fatal(err)
		}
	}
	check()
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	svc = openSvc(t, dir, WithCompleter(comp))
	check()
}

func TestHandleTurnProjectlessGlobalKinds(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, kind := range []string{KindRule, KindProfile, KindPreference} {
		t.Run(kind, func(t *testing.T) {
			svc := openSvc(t, t.TempDir())
			owner := Actor{Agent: "organizer"}
			_, err := svc.SetConfig(ctx, Config{Enabled: true, AgentID: owner.Agent, DreamIntervalMinutes: 60})
			must(t, err == nil, "config: %v", err)
			old := save(t, svc, owner, Input{Scope: ScopeAgent, Kind: kind, Text: "retired detail"})
			if err := svc.Forget(ctx, owner, old.ID); err != nil {
				t.Fatal(err)
			}
			comp := func(context.Context, string, string, string) (string, error) {
				return fmt.Sprintf(`{"facts":[{"kind":%q,"text":"retired detail"},{"kind":%q,"text":"current detail"}]}`, kind, kind), nil
			}
			err = svc.handleTurn(ctx, svc.Store, comp, Event{Kind: "turn", Channel: "public", UserText: "retired detail and current detail"})
			must(t, err == nil, "turn: %v", err)
			rows, err := svc.ListItems(ctx, "", ScopeGlobal)
			must(t, err == nil && len(rows) == 1 && rows[0].Text == "current detail" && rows[0].Kind == kind, "global: %+v %v", rows, err)
		})
	}
}
