package server

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func setupFieldLimitServer(t *testing.T) (*Server, string) {
	t.Helper()
	srv, st, eng, dbPath := newTestServer(t, store.Agent{
		ID: "codex", Name: "yanyan", DisplayName: "砚砚", Adapter: "mock", Available: true,
	})
	tmp := filepath.Dir(dbPath)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)
	srv.SetLibraryManager(library.NewManager(filepath.Join(tmp, "library"), library.Options{
		HomeDir: filepath.Join(tmp, "home"), DisablePATH: true,
	}))
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, srv.runners))
	return srv, tmp
}

func assertFieldLimitRejected(t *testing.T, rec *httptest.ResponseRecorder, field string) {
	t.Helper()
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request for %s, got %d: %s", field, rec.Code, rec.Body.String())
	}
	var payload map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &payload)
	if !strings.Contains(payload["error"], field) || !strings.Contains(payload["error"], "exceeds maximum length") {
		t.Fatalf("expected error mentioning %q and limit, got: %s", field, rec.Body.String())
	}
}

func TestFieldLengthLimitsCompanionAndLibrary(t *testing.T) {
	t.Parallel()
	srv, tmp := setupFieldLimitServer(t)
	h := srv.Handler()

	exactTitle := strings.Repeat("猫", store.MaxTitleRunes)
	overTitle := strings.Repeat("猫", store.MaxTitleRunes+1)
	exactSummary := strings.Repeat("摘", store.MaxSummaryRunes)
	overSummary := strings.Repeat("摘", store.MaxSummaryRunes+1)
	exactPrompt := strings.Repeat("规", store.MaxPromptRunes)
	overPrompt := strings.Repeat("规", store.MaxPromptRunes+1)
	overContent := strings.Repeat("x", store.MaxContentBytes+1)

	var createdMem companion.Memory
	postJSON(t, h, "/api/v1/companion/memories", map[string]any{"title": exactTitle, "prompt": exactPrompt}, http.StatusCreated, &createdMem)
	patchJSON(t, h, "/api/v1/companion/memories/"+createdMem.ID, map[string]any{"title": exactTitle}, nil)

	var createdLoop companion.OpenLoop
	postJSON(t, h, "/api/v1/companion/loops", map[string]any{"title": exactTitle, "desc": exactSummary, "whenLabel": exactTitle}, http.StatusCreated, &createdLoop)
	patchJSON(t, h, "/api/v1/companion/loops/"+createdLoop.ID, map[string]any{"title": exactTitle}, nil)

	var setResp struct {
		Set library.InstrSet `json:"set"`
	}
	postJSON(t, h, "/api/v1/library/instructions/sets", map[string]any{"name": exactTitle, "text": "hello", "on": true}, http.StatusCreated, &setResp)
	putJSON(t, h, "/api/v1/library/instructions/sets/"+setResp.Set.ID, map[string]any{"name": exactTitle}, nil)

	projDir := filepath.Join(tmp, "proj")
	_ = os.MkdirAll(projDir, 0o755)

	for _, tc := range []struct {
		method, path string
		body         map[string]any
		field        string
	}{
		{http.MethodPost, "/api/v1/companion/memories", map[string]any{"title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/companion/memories", map[string]any{"title": "ok", "prompt": overPrompt}, "prompt"},
		{http.MethodPatch, "/api/v1/companion/memories/" + createdMem.ID, map[string]any{"title": overTitle}, "title"},
		{http.MethodPatch, "/api/v1/companion/memories/" + createdMem.ID, map[string]any{"prompt": overPrompt}, "prompt"},
		{http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": "ok", "desc": overSummary}, "desc"},
		{http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": "ok", "whenLabel": overTitle}, "whenLabel"},
		{http.MethodPatch, "/api/v1/companion/loops/" + createdLoop.ID, map[string]any{"title": overTitle}, "title"},
		{http.MethodPatch, "/api/v1/companion/loops/" + createdLoop.ID, map[string]any{"desc": overSummary}, "desc"},
		{http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{"name": overTitle, "on": true}, "name"},
		{http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{"name": "ok", "text": overContent, "on": true}, "text"},
		{http.MethodPut, "/api/v1/library/instructions/sets/" + setResp.Set.ID, map[string]any{"name": overTitle}, "name"},
		{http.MethodPut, "/api/v1/library/instructions/sets/" + setResp.Set.ID, map[string]any{"text": overContent}, "text"},
		{http.MethodPost, "/api/v1/library/mcp", map[string]any{"name": "demo-mcp", "transport": "stdio", "command": "echo", "note": overSummary}, "note"},
		{http.MethodPut, "/api/v1/library/projects/instructions", map[string]any{"dir": projDir, "instr": overContent, "agents": []string{"codex"}}, "instr"},
	} {
		assertFieldLimitRejected(t, doReq(t, h, tc.method, tc.path, tc.body), tc.field)
	}
}

func TestFieldLengthLimitsTopicsProjectsAgentsWorksApprovalsSchedules(t *testing.T) {
	t.Parallel()
	srv, tmp := setupFieldLimitServer(t)
	h := srv.Handler()

	exactTitle := strings.Repeat("标", store.MaxTitleRunes)
	overTitle := strings.Repeat("标", store.MaxTitleRunes+1)
	exactSummary := strings.Repeat("目", store.MaxSummaryRunes)
	overSummary := strings.Repeat("目", store.MaxSummaryRunes+1)
	overPrompt := strings.Repeat("摘", store.MaxPromptRunes+1)

	projDir := filepath.Join(tmp, "repo-a")
	_ = os.MkdirAll(projDir, 0o755)
	assertFieldLimitRejected(t, doReq(t, h, http.MethodPost, "/api/v1/projects", map[string]any{"name": overTitle, "path": projDir}), "name")
	postJSON(t, h, "/api/v1/projects", map[string]any{"name": exactTitle, "path": projDir}, http.StatusCreated, nil)

	var tp, normalTopic store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{"title": exactTitle, "leadAgentId": "codex", "endlessMode": true, "endlessGoal": exactSummary}, http.StatusCreated, &tp)
	patchJSON(t, h, "/api/v1/topics/"+tp.ID, map[string]any{"title": exactTitle}, nil)
	postJSON(t, h, "/api/v1/topics", map[string]any{"title": "normal"}, http.StatusCreated, &normalTopic)

	var ag store.Agent
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": exactTitle, "displayName": exactTitle, "adapter": "mock", "customName": true, "available": true}, http.StatusCreated, &ag)

	// Regression for #2579: realistic raster avatar data URL (>200 runes, <=MaxAgentAvatarBytes)
	// passes POST/PATCH and survives GET /api/v1/agents, while oversized/SVG/corrupt payloads return 400.
	validLargeAvatar := makeTestPNGDataURLWithMinLen(t, 24*1024)
	patchJSON(t, h, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": validLargeAvatar}, nil)
	postJSON(t, h, "/api/v1/agents", map[string]any{"name": "avatar-upload-cat", "adapter": "mock", "customName": true, "avatar": validLargeAvatar}, http.StatusCreated, nil)
	if listRec := getJSON(t, h, "/api/v1/agents", nil); !strings.Contains(listRec.Body.String(), validLargeAvatar) {
		t.Fatalf("GET /api/v1/agents did not preserve raster avatar data URL")
	}
	oversizedAvatar := makeTestPNGDataURLWithMinLen(t, store.MaxAgentAvatarBytes+128)
	for _, badAvatar := range []string{
		"data:image/svg+xml,<svg onload=alert(1)>",
		"DATA:IMAGE/SVG+XML,<svg/>",
		"data:image/png;base64,not-valid-base64!!!",
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
	} {
		doJSON(t, h, http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": badAvatar}, http.StatusBadRequest, nil)
	}

	uploadWork := func(title, note string) *httptest.ResponseRecorder {
		return postMultipart(t, h, "/api/v1/works", map[string]string{"title": title, "note": note}, []multipartFile{{name: "demo.txt", data: []byte("hello work")}})
	}
	assertFieldLimitRejected(t, uploadWork(overTitle, ""), "title")
	assertFieldLimitRejected(t, uploadWork("ok", overSummary), "note")
	recWork := uploadWork(exactTitle, exactSummary)
	if recWork.Code != http.StatusCreated {
		t.Fatalf("exact boundary work publish failed: %d %s", recWork.Code, recWork.Body.String())
	}
	var pub workPublication
	mustDecodeJSON(t, recWork.Body.Bytes(), &pub)

	var sched store.Schedule
	postJSON(t, h, "/api/v1/schedules", map[string]any{"name": exactTitle, "cronExpr": "0 9 * * *", "prompt": "ping"}, http.StatusCreated, &sched)

	for _, tc := range []struct {
		method, path string
		body         map[string]any
		field        string
	}{
		{http.MethodPost, "/api/v1/topics", map[string]any{"title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/topics", map[string]any{"title": "ok", "leadAgentId": "codex", "endlessMode": true, "endlessGoal": overSummary}, "endlessGoal"},
		{http.MethodPatch, "/api/v1/topics/" + tp.ID, map[string]any{"title": overTitle}, "title"},
		{http.MethodPatch, "/api/v1/topics/" + tp.ID, map[string]any{"statusNote": overSummary}, "statusNote"},
		{http.MethodPatch, "/api/v1/topics/" + tp.ID, map[string]any{"endlessGoal": overSummary}, "endlessGoal"},
		{http.MethodPut, "/api/v1/topics/" + tp.ID + "/title", map[string]any{"title": overTitle}, "title"},
		{http.MethodPut, "/api/v1/topics/" + tp.ID + "/endless-goal", map[string]any{"goal": overSummary}, "goal"},
		{http.MethodPost, "/api/v1/topics/" + tp.ID + "/spawn", map[string]any{"title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/agents", map[string]any{"name": overTitle, "adapter": "mock", "customName": true}, "name"},
		{http.MethodPatch, "/api/v1/agents/" + ag.ID, map[string]any{"displayName": overTitle}, "displayName"},
		{http.MethodPatch, "/api/v1/agents/" + ag.ID, map[string]any{"avatar": overTitle}, "avatar"},
		{http.MethodPatch, "/api/v1/agents/" + ag.ID, map[string]any{"avatar": oversizedAvatar}, "avatar"},
		{http.MethodPatch, "/api/v1/works/" + pub.Work.ID, map[string]any{"title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/approvals", map[string]any{"topicId": normalTopic.ID, "kind": "decision", "title": overTitle}, "title"},
		{http.MethodPost, "/api/v1/approvals", map[string]any{"topicId": normalTopic.ID, "kind": "decision", "title": "ok", "summary": overPrompt}, "summary"},
		{http.MethodPost, "/api/v1/schedules", map[string]any{"name": overTitle, "cronExpr": "0 9 * * *", "prompt": "ping"}, "name"},
		{http.MethodPost, "/api/v1/schedules", map[string]any{"name": "daily", "cronExpr": "0 9 * * *", "prompt": strings.Repeat("p", store.MaxSchedulePromptBytes+1)}, "prompt"},
		{http.MethodPatch, "/api/v1/schedules/" + sched.ID, map[string]any{"name": overTitle}, "name"},
		{http.MethodPost, "/api/v1/ingress/sources", map[string]any{"id": "gh-hook", "name": overTitle}, "name"},
	} {
		assertFieldLimitRejected(t, doReq(t, h, tc.method, tc.path, tc.body), tc.field)
	}
}

func TestListEndpointsClipHistoricalOversizedRecords(t *testing.T) {
	t.Parallel()
	srv, tmp := setupFieldLimitServer(t)
	h := srv.Handler()
	huge := strings.Repeat("A", 128*1024)

	// 1. Library instruction set
	libJSONPath := filepath.Join(tmp, "library", "library.json")
	_ = os.MkdirAll(filepath.Dir(libJSONPath), 0o755)
	libPayload, _ := json.Marshal(library.Library{
		Version: 1, SkillMode: "link",
		Instructions: library.Instructions{
			Agents: []string{},
			Sets: []library.InstrSet{
				{ID: library.DefaultSetID, Name: "默认全局指令", On: true},
				{ID: "legacy1", Name: huge, On: true},
			},
		},
	})
	if err := os.WriteFile(libJSONPath, libPayload, 0o644); err != nil {
		t.Fatal(err)
	}
	var libView library.View
	if rec := getJSON(t, h, "/api/v1/library", &libView); rec.Body.Len() >= len(huge) {
		t.Fatalf("GET /api/v1/library not clipped: %d bytes", rec.Body.Len())
	}
	foundLegacy := false
	for _, s := range libView.InstrSets {
		if s.ID == "legacy1" {
			foundLegacy = true
			if !s.Truncated || utf8.RuneCountInString(s.Name) > store.MaxTitleRunes+1 {
				t.Fatalf("legacy1 not clipped: truncated=%v runes=%d", s.Truncated, utf8.RuneCountInString(s.Name))
			}
		} else if s.Truncated {
			t.Fatalf("normal set %q unexpectedly truncated", s.ID)
		}
	}
	if !foundLegacy {
		t.Fatal("legacy1 missing from library view")
	}

	// 2. Companion memory & loop
	compDir := filepath.Join(tmp, "companion")
	_ = os.MkdirAll(compDir, 0o755)
	memBytes, _ := json.Marshal([]companion.Memory{{ID: "mem_legacy", Title: huge, Prompt: "p", MaxChars: 160, VisibleAgents: []string{"*"}, SortOrder: 1}})
	loopBytes, _ := json.Marshal([]companion.OpenLoop{{ID: "loop_legacy", Title: huge, Desc: huge, Status: "pending"}})
	_ = os.WriteFile(filepath.Join(compDir, "memories.json"), memBytes, 0o644)
	_ = os.WriteFile(filepath.Join(compDir, "loops.json"), loopBytes, 0o644)
	var snap companion.Snapshot
	if rec := getJSON(t, h, "/api/v1/companion", &snap); rec.Body.Len() >= len(huge) {
		t.Fatalf("GET /api/v1/companion not clipped: %d bytes", rec.Body.Len())
	}
	if len(snap.Memories) == 0 || !snap.Memories[0].Truncated || utf8.RuneCountInString(snap.Memories[0].Title) > store.MaxTitleRunes+1 ||
		len(snap.Loops) == 0 || !snap.Loops[0].Truncated || utf8.RuneCountInString(snap.Loops[0].Title) > store.MaxTitleRunes+1 {
		t.Fatalf("legacy companion items not clipped: %+v", snap)
	}

	// 3. SQLite topic row
	rawDB, err := sql.Open("sqlite", filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	if _, err := rawDB.Exec(`
		INSERT INTO topics (
			id, title, title_source, external_key, schedule_id, status, status_note, needs_reply_note,
			last_read_seq, lead_agent_id, endless_mode, endless_rounds, endless_goal, endless_goal_source,
			source_topic_id, source_message_id, spawn_depth, return_topic_id, return_agent_id,
			preferred_agent_ids_json, agent_efforts_json, pinned, sort_order, archived_at, dm_count_used,
			created_at, updated_at, last_activity_at
		) VALUES (
			'tp_legacy', ?, 'manual', '', '', 'idle', '', '',
			0, '', 0, 0, '', '',
			'', '', 0, '', '',
			'[]', '{}', 0, 0, '', 0,
			'2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
		)`, huge); err != nil {
		t.Fatal(err)
	}
	var topicsResp struct {
		Topics []store.Topic `json:"topics"`
	}
	if rec := getJSON(t, h, "/api/v1/topics", &topicsResp); rec.Body.Len() >= len(huge) {
		t.Fatalf("GET /api/v1/topics not clipped: %d bytes", rec.Body.Len())
	}
	foundTopic := false
	for _, tp := range topicsResp.Topics {
		if tp.ID == "tp_legacy" {
			foundTopic = true
			if !tp.Truncated || utf8.RuneCountInString(tp.Title) > store.MaxTitleRunes+1 {
				t.Fatalf("legacy topic not clipped: truncated=%v runes=%d", tp.Truncated, utf8.RuneCountInString(tp.Title))
			}
		}
	}
	if !foundTopic {
		t.Fatal("tp_legacy missing from GET /api/v1/topics")
	}
}

func makeTestPNGDataURLWithMinLen(t *testing.T, minDataURLLen int) string {
	t.Helper()
	basePNG, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==")
	if err != nil {
		t.Fatalf("decode base png: %v", err)
	}
	const iendLen = 12
	padBytes := (minDataURLLen * 3 / 4) + 32
	var buf bytes.Buffer
	buf.Write(basePNG[:len(basePNG)-iendLen])
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(padBytes))
	buf.Write(lenBuf[:])
	buf.WriteString("tEXt")
	buf.Write(bytes.Repeat([]byte("a"), padBytes))
	buf.Write([]byte{0, 0, 0, 0})
	buf.Write(basePNG[len(basePNG)-iendLen:])
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}
