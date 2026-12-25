package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/companion"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func setupFieldLimitServer(t *testing.T) (*Server, *store.Store, string, func(method, path string, body any) *httptest.ResponseRecorder) {
	t.Helper()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "yanyan",
		DisplayName: "砚砚",
		Adapter:     "mock",
		Available:   true,
	})

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:0", "clowder", dbPath)
	srv := New(st, eng, reg)
	libDir := filepath.Join(tmp, "library")
	lib := library.NewManager(libDir, library.Options{HomeDir: filepath.Join(tmp, "home"), DisablePATH: true})
	srv.SetLibraryManager(lib)
	srv.SetCompanionManager(companion.NewManager(filepath.Join(tmp, "companion"), st, eng, reg))
	t.Cleanup(func() { _ = srv.Close() })

	doJSON := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatalf("encode json: %v", err)
			}
		}
		req := httptest.NewRequest(method, path, &buf)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}
	return srv, st, tmp, doJSON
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
	_, _, tmp, doJSON := setupFieldLimitServer(t)

	exactTitle := strings.Repeat("猫", store.MaxTitleRunes)
	overTitle := strings.Repeat("猫", store.MaxTitleRunes+1)
	exactSummary := strings.Repeat("摘", store.MaxSummaryRunes)
	overSummary := strings.Repeat("摘", store.MaxSummaryRunes+1)
	exactPrompt := strings.Repeat("规", store.MaxPromptRunes)
	overPrompt := strings.Repeat("规", store.MaxPromptRunes+1)
	overContent := strings.Repeat("x", store.MaxContentBytes+1)

	// --- Companion Memories ---
	rec := doJSON(http.MethodPost, "/api/v1/companion/memories", map[string]any{
		"title":  exactTitle,
		"prompt": exactPrompt,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary companion memory failed: %d %s", rec.Code, rec.Body.String())
	}
	var createdMem companion.Memory
	_ = json.Unmarshal(rec.Body.Bytes(), &createdMem)

	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/companion/memories", map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/companion/memories", map[string]any{"title": "ok", "prompt": overPrompt}), "prompt")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/companion/memories/"+createdMem.ID, map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/companion/memories/"+createdMem.ID, map[string]any{"prompt": overPrompt}), "prompt")
	if rec := doJSON(http.MethodPatch, "/api/v1/companion/memories/"+createdMem.ID, map[string]any{"title": exactTitle}); rec.Code != http.StatusOK {
		t.Fatalf("exact boundary companion memory PATCH failed: %d %s", rec.Code, rec.Body.String())
	}

	// --- Companion Loops ---
	rec = doJSON(http.MethodPost, "/api/v1/companion/loops", map[string]any{
		"title":     exactTitle,
		"desc":      exactSummary,
		"whenLabel": exactTitle,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary companion loop failed: %d %s", rec.Code, rec.Body.String())
	}
	var createdLoop companion.OpenLoop
	_ = json.Unmarshal(rec.Body.Bytes(), &createdLoop)

	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": "ok", "desc": overSummary}), "desc")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/companion/loops", map[string]any{"title": "ok", "whenLabel": overTitle}), "whenLabel")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/companion/loops/"+createdLoop.ID, map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/companion/loops/"+createdLoop.ID, map[string]any{"desc": overSummary}), "desc")
	if rec := doJSON(http.MethodPatch, "/api/v1/companion/loops/"+createdLoop.ID, map[string]any{"title": exactTitle}); rec.Code != http.StatusOK {
		t.Fatalf("exact boundary companion loop PATCH failed: %d %s", rec.Code, rec.Body.String())
	}

	// --- Library Instruction Sets & MCP & Project Instructions ---
	rec = doJSON(http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{
		"name": exactTitle,
		"text": "hello",
		"on":   true,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary library instruction set failed: %d %s", rec.Code, rec.Body.String())
	}
	var setResp struct {
		Set library.InstrSet `json:"set"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &setResp)

	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{"name": overTitle, "on": true}), "name")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/library/instructions/sets", map[string]any{"name": "ok", "text": overContent, "on": true}), "text")
	assertFieldLimitRejected(t, doJSON(http.MethodPut, "/api/v1/library/instructions/sets/"+setResp.Set.ID, map[string]any{"name": overTitle}), "name")
	assertFieldLimitRejected(t, doJSON(http.MethodPut, "/api/v1/library/instructions/sets/"+setResp.Set.ID, map[string]any{"text": overContent}), "text")
	if rec := doJSON(http.MethodPut, "/api/v1/library/instructions/sets/"+setResp.Set.ID, map[string]any{"name": exactTitle}); rec.Code != http.StatusOK {
		t.Fatalf("exact boundary library instruction set PUT failed: %d %s", rec.Code, rec.Body.String())
	}

	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/library/mcp", map[string]any{
		"name":      "demo-mcp",
		"transport": "stdio",
		"command":   "echo",
		"note":      overSummary,
	}), "note")

	projDir := filepath.Join(tmp, "proj")
	_ = os.MkdirAll(projDir, 0o755)
	assertFieldLimitRejected(t, doJSON(http.MethodPut, "/api/v1/library/projects/instructions", map[string]any{
		"dir":    projDir,
		"instr":  overContent,
		"agents": []string{"codex"},
	}), "instr")
}

func TestFieldLengthLimitsTopicsProjectsAgentsWorksApprovalsSchedules(t *testing.T) {
	t.Parallel()
	srv, _, tmp, doJSON := setupFieldLimitServer(t)

	exactTitle := strings.Repeat("标", store.MaxTitleRunes)
	overTitle := strings.Repeat("标", store.MaxTitleRunes+1)
	exactSummary := strings.Repeat("目", store.MaxSummaryRunes)
	overSummary := strings.Repeat("目", store.MaxSummaryRunes+1)
	overPrompt := strings.Repeat("摘", store.MaxPromptRunes+1)

	// --- Projects ---
	projDir := filepath.Join(tmp, "repo-a")
	_ = os.MkdirAll(projDir, 0o755)
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/projects", map[string]any{"name": overTitle, "path": projDir}), "name")
	if rec := doJSON(http.MethodPost, "/api/v1/projects", map[string]any{"name": exactTitle, "path": projDir}); rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary project create failed: %d %s", rec.Code, rec.Body.String())
	}

	// --- Topics (POST / PATCH / PUT title / PUT endless-goal / POST spawn) ---
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/topics", map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
		"title":       "ok",
		"leadAgentId": "codex",
		"endlessMode": true,
		"endlessGoal": overSummary,
	}), "endlessGoal")

	rec := doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
		"title":       exactTitle,
		"leadAgentId": "codex",
		"endlessMode": true,
		"endlessGoal": exactSummary,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary topic create failed: %d %s", rec.Code, rec.Body.String())
	}
	var tp store.Topic
	_ = json.Unmarshal(rec.Body.Bytes(), &tp)

	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"statusNote": overSummary}), "statusNote")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"endlessGoal": overSummary}), "endlessGoal")
	assertFieldLimitRejected(t, doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/title", map[string]any{"title": overTitle}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/endless-goal", map[string]any{"goal": overSummary}), "goal")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{"title": overTitle}), "title")
	if rec := doJSON(http.MethodPatch, "/api/v1/topics/"+tp.ID, map[string]any{"title": exactTitle}); rec.Code != http.StatusOK {
		t.Fatalf("exact boundary topic PATCH failed: %d %s", rec.Code, rec.Body.String())
	}

	// --- Agents ---
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/agents", map[string]any{
		"name":       overTitle,
		"adapter":    "mock",
		"customName": true,
	}), "name")
	rec = doJSON(http.MethodPost, "/api/v1/agents", map[string]any{
		"name":        exactTitle,
		"displayName": exactTitle,
		"adapter":     "mock",
		"customName":  true,
		"available":   true,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary agent create failed: %d %s", rec.Code, rec.Body.String())
	}
	var ag store.Agent
	_ = json.Unmarshal(rec.Body.Bytes(), &ag)
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"displayName": overTitle}), "displayName")
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": overTitle}), "avatar")

	// Regression for #2579: realistic raster avatar data URL (>200 runes, <=MaxAgentAvatarBytes)
	// must pass POST/PATCH and survive GET /api/v1/agents without truncation, while oversized/SVG/corrupt payloads fail with 400.
	validLargeAvatar := makeTestPNGDataURLWithMinLen(t, 24*1024)
	if rec := doJSON(http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": validLargeAvatar}); rec.Code != http.StatusOK {
		t.Fatalf("large raster avatar PATCH failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := doJSON(http.MethodPost, "/api/v1/agents", map[string]any{
		"name":       "avatar-upload-cat",
		"adapter":    "mock",
		"customName": true,
		"avatar":     validLargeAvatar,
	}); rec.Code != http.StatusCreated {
		t.Fatalf("large raster avatar POST failed: %d %s", rec.Code, rec.Body.String())
	}
	listRec := doJSON(http.MethodGet, "/api/v1/agents", nil)
	if listRec.Code != http.StatusOK || !strings.Contains(listRec.Body.String(), validLargeAvatar) {
		t.Fatalf("GET /api/v1/agents did not preserve raster avatar data URL (status=%d)", listRec.Code)
	}
	oversizedAvatar := makeTestPNGDataURLWithMinLen(t, store.MaxAgentAvatarBytes+128)
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": oversizedAvatar}), "avatar")
	for _, badAvatar := range []string{
		"data:image/svg+xml,<svg onload=alert(1)>",
		"DATA:IMAGE/SVG+XML,<svg/>",
		"data:image/png;base64,not-valid-base64!!!",
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ", // truncated PNG
	} {
		if rec := doJSON(http.MethodPatch, "/api/v1/agents/"+ag.ID, map[string]any{"avatar": badAvatar}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid agent avatar %q, got %d: %s", badAvatar, rec.Code, rec.Body.String())
		}
	}

	// --- Works (multipart publish + PATCH rename) ---
	uploadWork := func(title, note string) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, _ := mw.CreateFormFile("file", "demo.txt")
		_, _ = fw.Write([]byte("hello work"))
		_ = mw.WriteField("title", title)
		_ = mw.WriteField("note", note)
		_ = mw.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/works", &buf)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}
	assertFieldLimitRejected(t, uploadWork(overTitle, ""), "title")
	assertFieldLimitRejected(t, uploadWork("ok", overSummary), "note")
	rec = uploadWork(exactTitle, exactSummary)
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary work publish failed: %d %s", rec.Code, rec.Body.String())
	}
	var pub workPublication
	_ = json.Unmarshal(rec.Body.Bytes(), &pub)
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/works/"+pub.Work.ID, map[string]any{"title": overTitle}), "title")

	// --- Approvals ---
	nonEndlessRec := doJSON(http.MethodPost, "/api/v1/topics", map[string]any{"title": "normal"})
	var normalTopic store.Topic
	_ = json.Unmarshal(nonEndlessRec.Body.Bytes(), &normalTopic)
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": normalTopic.ID,
		"kind":    "decision",
		"title":   overTitle,
	}), "title")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/approvals", map[string]any{
		"topicId": normalTopic.ID,
		"kind":    "decision",
		"title":   "ok",
		"summary": overPrompt,
	}), "summary")

	// --- Schedules ---
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/schedules", map[string]any{
		"name":     overTitle,
		"cronExpr": "0 9 * * *",
		"prompt":   "ping",
	}), "name")
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/schedules", map[string]any{
		"name":     "daily",
		"cronExpr": "0 9 * * *",
		"prompt":   strings.Repeat("p", store.MaxSchedulePromptBytes+1),
	}), "prompt")
	rec = doJSON(http.MethodPost, "/api/v1/schedules", map[string]any{
		"name":     exactTitle,
		"cronExpr": "0 9 * * *",
		"prompt":   "ping",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("exact boundary schedule create failed: %d %s", rec.Code, rec.Body.String())
	}
	var sched store.Schedule
	_ = json.Unmarshal(rec.Body.Bytes(), &sched)
	assertFieldLimitRejected(t, doJSON(http.MethodPatch, "/api/v1/schedules/"+sched.ID, map[string]any{"name": overTitle}), "name")

	// --- Ingress Sources ---
	assertFieldLimitRejected(t, doJSON(http.MethodPost, "/api/v1/ingress/sources", map[string]any{
		"id":   "gh-hook",
		"name": overTitle,
	}), "name")
}

func TestListEndpointsClipHistoricalOversizedRecords(t *testing.T) {
	t.Parallel()
	_, _, tmp, doJSON := setupFieldLimitServer(t)

	huge := strings.Repeat("A", 128*1024) // 128 KiB historical oversized title/name

	// 1. Historical oversized instruction set name in library.json -> GET /api/v1/library clips & sets truncated=true
	libJSONPath := filepath.Join(tmp, "library", "library.json")
	_ = os.MkdirAll(filepath.Dir(libJSONPath), 0o755)
	libPayload, _ := json.Marshal(library.Library{
		Version:   1,
		SkillMode: "link",
		Instructions: library.Instructions{
			Agents: []string{},
			Sets: []library.InstrSet{
				{ID: library.DefaultSetID, Name: "默认全局指令", On: true},
				{ID: "legacy1", Name: huge, On: true},
			},
		},
	})
	if err := os.WriteFile(libJSONPath, libPayload, 0o644); err != nil {
		t.Fatalf("seed legacy library.json: %v", err)
	}
	libRec := doJSON(http.MethodGet, "/api/v1/library", nil)
	if libRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/library failed: %d %s", libRec.Code, libRec.Body.String())
	}
	if libRec.Body.Len() >= len(huge) {
		t.Fatalf("expected GET /api/v1/library response to be clipped, got %d bytes", libRec.Body.Len())
	}
	var libView library.View
	_ = json.Unmarshal(libRec.Body.Bytes(), &libView)
	foundLegacy := false
	for _, s := range libView.InstrSets {
		if s.ID == "legacy1" {
			foundLegacy = true
			if !s.Truncated || utf8.RuneCountInString(s.Name) > store.MaxTitleRunes+1 {
				t.Fatalf("expected legacy set clipped and truncated=true, got truncated=%v runes=%d", s.Truncated, utf8.RuneCountInString(s.Name))
			}
		} else if s.Truncated {
			t.Fatalf("expected normal set %q not truncated", s.ID)
		}
	}
	if !foundLegacy {
		t.Fatalf("legacy1 instruction set missing from view")
	}

	// 2. Historical oversized companion memory & loop -> GET /api/v1/companion clips & sets truncated=true
	compDir := filepath.Join(tmp, "companion")
	_ = os.MkdirAll(compDir, 0o755)
	memBytes, _ := json.Marshal([]companion.Memory{{ID: "mem_legacy", Title: huge, Prompt: "p", MaxChars: 160, VisibleAgents: []string{"*"}, SortOrder: 1}})
	loopBytes, _ := json.Marshal([]companion.OpenLoop{{ID: "loop_legacy", Title: huge, Desc: huge, Status: "pending"}})
	_ = os.WriteFile(filepath.Join(compDir, "memories.json"), memBytes, 0o644)
	_ = os.WriteFile(filepath.Join(compDir, "loops.json"), loopBytes, 0o644)

	compRec := doJSON(http.MethodGet, "/api/v1/companion", nil)
	if compRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/companion failed: %d %s", compRec.Code, compRec.Body.String())
	}
	if compRec.Body.Len() >= len(huge) {
		t.Fatalf("expected GET /api/v1/companion response to be clipped, got %d bytes", compRec.Body.Len())
	}
	var snap companion.Snapshot
	_ = json.Unmarshal(compRec.Body.Bytes(), &snap)
	if len(snap.Memories) == 0 || !snap.Memories[0].Truncated || utf8.RuneCountInString(snap.Memories[0].Title) > store.MaxTitleRunes+1 {
		t.Fatalf("expected legacy memory clipped & truncated=true, got %+v", snap.Memories)
	}
	if len(snap.Loops) == 0 || !snap.Loops[0].Truncated || utf8.RuneCountInString(snap.Loops[0].Title) > store.MaxTitleRunes+1 {
		t.Fatalf("expected legacy loop clipped & truncated=true, got %+v", snap.Loops)
	}

	// 3. Historical oversized topic row in SQLite -> GET /api/v1/topics clips & sets truncated=true
	rawDB, err := sql.Open("sqlite", filepath.Join(tmp, "clowder.db"))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	defer rawDB.Close()
	_, err = rawDB.Exec(`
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
		)`, huge)
	if err != nil {
		t.Fatalf("seed legacy topic: %v", err)
	}
	topicsRec := doJSON(http.MethodGet, "/api/v1/topics", nil)
	if topicsRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/topics failed: %d %s", topicsRec.Code, topicsRec.Body.String())
	}
	if topicsRec.Body.Len() >= len(huge) {
		t.Fatalf("expected GET /api/v1/topics response to be clipped, got %d bytes", topicsRec.Body.Len())
	}
	var topicsResp struct {
		Topics []store.Topic `json:"topics"`
	}
	_ = json.Unmarshal(topicsRec.Body.Bytes(), &topicsResp)
	foundTopic := false
	for _, tp := range topicsResp.Topics {
		if tp.ID == "tp_legacy" {
			foundTopic = true
			if !tp.Truncated || utf8.RuneCountInString(tp.Title) > store.MaxTitleRunes+1 {
				t.Fatalf("expected legacy topic clipped & truncated=true, got truncated=%v runes=%d", tp.Truncated, utf8.RuneCountInString(tp.Title))
			}
		}
	}
	if !foundTopic {
		t.Fatalf("tp_legacy missing from GET /api/v1/topics")
	}
}

func makeTestPNGDataURLWithMinLen(t *testing.T, minDataURLLen int) string {
	t.Helper()
	// Valid 1x1 PNG base; insert a valid tEXt ancillary chunk before IEND to reach the desired data URL size.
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
	buf.Write([]byte{0, 0, 0, 0}) // CRC placeholder (container completeness checks header/chunks/IEND)
	buf.Write(basePNG[len(basePNG)-iendLen:])
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}
