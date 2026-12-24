package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPProjectLifecyclePublishesSSEAndPreservesTopics(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "projects_http.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ch, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// 1. Create project via HTTP -> broadcasts projects_changed.
	projDir := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir project dir: %v", err)
	}
	createBody, _ := json.Marshal(map[string]string{"name": "demo-repo", "path": projDir})
	resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", strings.NewReader(string(createBody)))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create project failed: err=%v status=%v", err, resp.StatusCode)
	}
	var created store.Project
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatalf("decode project: %v", err)
	}
	_ = resp.Body.Close()

	select {
	case ev := <-ch:
		if ev.Type != "projects_changed" {
			t.Fatalf("expected projects_changed on create, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for projects_changed on create")
	}

	// 2. Attach a topic to the project, then delete project via HTTP.
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "Keep Me"}, []string{created.ID})
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, SenderName: "User", Content: "history", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}

	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/projects/"+created.ID, nil)
	delResp, err := http.DefaultClient.Do(req)
	if err != nil || delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete project failed: err=%v status=%v", err, delResp.StatusCode)
	}
	_ = delResp.Body.Close()

	select {
	case ev := <-ch:
		if ev.Type != "projects_changed" {
			t.Fatalf("expected projects_changed on delete, got %q", ev.Type)
		}
		raw, _ := json.Marshal(ev.Data)
		var payload struct {
			Projects         []store.Project `json:"projects"`
			DeletedProjectID string          `json:"deletedProjectId"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		if payload.DeletedProjectID != created.ID || len(payload.Projects) != 0 {
			t.Fatalf("unexpected projects_changed payload: %+v", payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for projects_changed on delete")
	}

	// 3. Deleting again returns 404.
	req2, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/projects/"+created.ID, nil)
	delResp2, err := http.DefaultClient.Do(req2)
	if err != nil || delResp2.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on second delete, err=%v status=%v", err, delResp2.StatusCode)
	}
	_ = delResp2.Body.Close()

	// 4. Topic and its messages remain accessible via API without the deleted project.
	getResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID)
	if err != nil || getResp.StatusCode != http.StatusOK {
		t.Fatalf("get topic after project delete failed: err=%v status=%v", err, getResp.StatusCode)
	}
	var topicRes struct {
		Topic store.Topic `json:"topic"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&topicRes); err != nil {
		t.Fatalf("decode topic response: %v", err)
	}
	_ = getResp.Body.Close()
	if len(topicRes.Topic.Projects) != 0 {
		t.Fatalf("expected unbound topic, got %+v", topicRes.Topic.Projects)
	}
	msgResp, err := http.Get(ts.URL + "/api/v1/topics/" + tp.ID + "/messages")
	if err != nil || msgResp.StatusCode != http.StatusOK {
		t.Fatalf("list messages after project delete failed: err=%v status=%v", err, msgResp.StatusCode)
	}
	var msgRes struct {
		Messages []store.Message `json:"messages"`
	}
	if err := json.NewDecoder(msgResp.Body).Decode(&msgRes); err != nil {
		t.Fatalf("decode messages response: %v", err)
	}
	_ = msgResp.Body.Close()
	if len(msgRes.Messages) != 1 || msgRes.Messages[0].Content != "history" {
		t.Fatalf("expected 1 preserved message, got %+v", msgRes.Messages)
	}
}

func TestHTTPProjectPathDeduplicationAndSearch(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "http-pathkey.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	baseDir := filepath.Join(t.TempDir(), "CaseRepo")
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		t.Fatalf("mkdir baseDir: %v", err)
	}
	altDir := filepath.Join(baseDir, ".") + string(filepath.Separator)
	searchVariant := baseDir + string(filepath.Separator)
	if goruntime.GOOS == "windows" {
		altDir = strings.ToLower(baseDir)
		searchVariant = strings.ReplaceAll(strings.ToLower(baseDir), `\`, "/") + "/"
	}

	postProject := func(name, dir string) store.Project {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"name": name, "path": dir})
		resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("POST /api/v1/projects(%q): %v", dir, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST /api/v1/projects(%q) status=%d want 201", dir, resp.StatusCode)
		}
		var p store.Project
		if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
			t.Fatalf("decode project: %v", err)
		}
		return p
	}

	// 1. POST /api/v1/projects with equivalent path variants must converge on one project ID.
	p1 := postProject("P1", baseDir)
	p2 := postProject("P3", altDir)
	if p2.ID != p1.ID {
		t.Fatalf("expected same project ID for %q and %q, got %q vs %q", baseDir, altDir, p1.ID, p2.ID)
	}
	if p2.Path != p1.Path {
		t.Fatalf("expected first canonical display path %q preserved, got %q", p1.Path, p2.Path)
	}

	// GET /api/v1/projects must contain only one entry.
	listResp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/projects failed: err=%v status=%v", err, listResp.StatusCode)
	}
	var listBody struct {
		Projects []store.Project `json:"projects"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listBody); err != nil {
		t.Fatalf("decode list projects: %v", err)
	}
	_ = listResp.Body.Close()
	if len(listBody.Projects) != 1 || listBody.Projects[0].ID != p1.ID {
		t.Fatalf("expected 1 project in list, got %+v", listBody.Projects)
	}

	// 2. POST /api/v1/topics with duplicate projectPaths & projectIds must deduplicate bindings.
	createTopicPayload, _ := json.Marshal(map[string]any{
		"title":        "Issue234 话题去重",
		"projectIds":   []string{p1.ID, p2.ID},
		"projectPaths": []string{baseDir, altDir},
	})
	topicResp, err := http.Post(ts.URL+"/api/v1/topics", "application/json", bytes.NewReader(createTopicPayload))
	if err != nil || topicResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/topics failed: err=%v status=%v", err, topicResp.StatusCode)
	}
	var created store.Topic
	if err := json.NewDecoder(topicResp.Body).Decode(&created); err != nil {
		t.Fatalf("decode topic: %v", err)
	}
	_ = topicResp.Body.Close()
	if len(created.Projects) != 1 || created.Projects[0].ID != p1.ID {
		t.Fatalf("expected topic to bind 1 deduplicated project %q, got %+v", p1.ID, created.Projects)
	}

	// 3. PUT /api/v1/topics/{id}/projects with equivalent path variants must also deduplicate.
	putPayload, _ := json.Marshal(map[string]any{
		"projectPaths": []string{baseDir, altDir, searchVariant},
	})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+created.ID+"/projects", bytes.NewReader(putPayload))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/v1/topics/{id}/projects failed: err=%v status=%v", err, putResp.StatusCode)
	}
	var updated store.Topic
	if err := json.NewDecoder(putResp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode updated topic: %v", err)
	}
	_ = putResp.Body.Close()
	if len(updated.Projects) != 1 || updated.Projects[0].ID != p1.ID {
		t.Fatalf("expected updated topic to bind 1 deduplicated project %q, got %+v", p1.ID, updated.Projects)
	}

	// 4. GET /api/v1/search filtered by project_path variant must match topic & message.
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID:    created.ID,
		Channel:    store.ChannelPublic,
		SenderType: store.SenderUser,
		SenderName: "User",
		Content:    "Issue234 检索命中正文 needle_pathkey",
		Status:     store.StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}

	searchURL := ts.URL + "/api/v1/search?q=" + url.QueryEscape("Issue234") + "&project_path=" + url.QueryEscape(searchVariant)
	sResp, err := http.Get(searchURL)
	if err != nil || sResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/search failed: err=%v status=%v", err, sResp.StatusCode)
	}
	var sResult store.SearchResult
	if err := json.NewDecoder(sResp.Body).Decode(&sResult); err != nil {
		t.Fatalf("decode search result: %v", err)
	}
	_ = sResp.Body.Close()
	if len(sResult.Topics) != 1 || sResult.Topics[0].TopicID != created.ID {
		t.Fatalf("expected 1 topic search hit for project_path=%q, got %+v", searchVariant, sResult.Topics)
	}
	if len(sResult.Messages) != 1 || sResult.Messages[0].TopicID != created.ID {
		t.Fatalf("expected 1 message search hit for project_path=%q, got %+v", searchVariant, sResult.Messages)
	}
}

func TestHTTPProjectPathValidationEndpoints(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "validate-paths.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Validation Target"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	base := t.TempDir()
	missingDir := filepath.Join(base, "nonexistent-dir")
	regularFile := filepath.Join(base, "file.txt")
	if err := os.WriteFile(regularFile, []byte("content"), 0o644); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	validDir := filepath.Join(base, "real-repo")
	if err := os.MkdirAll(validDir, 0o755); err != nil {
		t.Fatalf("mkdir validDir: %v", err)
	}

	rootPath := "/"
	if goruntime.GOOS == "windows" {
		vol := filepath.VolumeName(base)
		if vol == "" {
			vol = "C:"
		}
		rootPath = vol + `\`
	}

	badPaths := []struct {
		name string
		path string
	}{
		{"relative_word", "relproj"},
		{"relative_parent", "../outside"},
		{"relative_dot", "."},
		{"relative_drive", "C:foo"},
		{"missing_dir", missingDir},
		{"regular_file", regularFile},
		{"filesystem_root", rootPath},
	}

	doJSON := func(method, endpoint string, body any) *http.Response {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		req, err := http.NewRequest(method, ts.URL+endpoint, bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, endpoint, err)
		}
		return resp
	}

	for _, tc := range badPaths {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			// 1. POST /api/v1/projects
			resp := doJSON(http.MethodPost, "/api/v1/projects", map[string]any{
				"name": "Bad",
				"path": tc.path,
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/projects(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 2. POST /api/v1/topics with projectPaths
			resp = doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
				"title":        "Bad Topic",
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/topics(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 3. PUT /api/v1/topics/{id}/projects with projectPaths
			resp = doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/projects", map[string]any{
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("PUT /api/v1/topics/{id}/projects(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 4. POST /api/v1/topics/{id}/spawn with projectPaths
			resp = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{
				"title":        "Bad Subtopic",
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/topics/{id}/spawn(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 5. POST /api/v1/local/events with projectPath
			resp = doJSON(http.MethodPost, "/api/v1/local/events", map[string]any{
				"source":      "ci",
				"title":       "Bad Event",
				"body":        "event payload",
				"projectPath": tc.path,
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/local/events(%q) status=%d want 400", tc.path, resp.StatusCode)
			}
		})
	}

	// Ensure zero invalid projects were persisted.
	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("list projects: %v", err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 projects after invalid submissions, got %+v", projects)
	}

	// Valid absolute existing directory with trailing separator normalizes cleanly across all endpoints.
	uncleanValid := filepath.Join(validDir, ".") + string(filepath.Separator)
	wantPath := procutil.CanonicalPath(validDir)

	resp := doJSON(http.MethodPost, "/api/v1/projects", map[string]any{
		"name": "RealRepo",
		"path": uncleanValid,
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/projects valid status=%d want 201", resp.StatusCode)
	}
	var createdProj store.Project
	if err := json.NewDecoder(resp.Body).Decode(&createdProj); err != nil {
		resp.Body.Close()
		t.Fatalf("decode project: %v", err)
	}
	resp.Body.Close()
	if createdProj.Path != wantPath {
		t.Fatalf("created project path=%q, want %q", createdProj.Path, wantPath)
	}

	resp = doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
		"title":        "Valid Topic",
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/topics valid status=%d want 201", resp.StatusCode)
	}
	var createdTopic store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&createdTopic); err != nil {
		resp.Body.Close()
		t.Fatalf("decode topic: %v", err)
	}
	resp.Body.Close()
	if len(createdTopic.Projects) != 1 || createdTopic.Projects[0].Path != wantPath {
		t.Fatalf("created topic projects=%+v, want path %q", createdTopic.Projects, wantPath)
	}

	resp = doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/projects", map[string]any{
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("PUT /api/v1/topics/{id}/projects valid status=%d want 200", resp.StatusCode)
	}
	var updatedTopic store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&updatedTopic); err != nil {
		resp.Body.Close()
		t.Fatalf("decode updated topic: %v", err)
	}
	resp.Body.Close()
	if len(updatedTopic.Projects) != 1 || updatedTopic.Projects[0].Path != wantPath {
		t.Fatalf("updated topic projects=%+v, want path %q", updatedTopic.Projects, wantPath)
	}

	resp = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{
		"title":        "Valid Subtopic",
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/topics/{id}/spawn valid status=%d want 201", resp.StatusCode)
	}
	var spawned engine.SpawnSubtopicResult
	if err := json.NewDecoder(resp.Body).Decode(&spawned); err != nil {
		resp.Body.Close()
		t.Fatalf("decode spawned topic: %v", err)
	}
	resp.Body.Close()
	if len(spawned.Topic.Projects) != 1 || spawned.Topic.Projects[0].Path != wantPath {
		t.Fatalf("spawned topic projects=%+v, want path %q", spawned.Topic.Projects, wantPath)
	}
}
