package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPProjectLifecyclePublishesSSEAndPreservesTopics(t *testing.T) {
	t.Parallel()
	srv, st, eng, _ := newTestServer(t)
	h := srv.Handler()
	ch, unsub := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer unsub()

	// 1. Create project via HTTP -> broadcasts projects_changed.
	projDir := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir project dir: %v", err)
	}
	var created store.Project
	postJSON(t, h, "/api/v1/projects", map[string]string{"name": "demo-repo", "path": projDir}, http.StatusCreated, &created)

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

	delReq(t, h, "/api/v1/projects/"+created.ID, http.StatusNoContent)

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
		mustDecodeJSON(t, raw, &payload)
		if payload.DeletedProjectID != created.ID || len(payload.Projects) != 0 {
			t.Fatalf("unexpected projects_changed payload: %+v", payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for projects_changed on delete")
	}

	// 3. Deleting again returns 404.
	delReq(t, h, "/api/v1/projects/"+created.ID, http.StatusNotFound)

	// 4. Topic and its messages remain accessible via API without the deleted project.
	var topicRes struct {
		Topic store.Topic `json:"topic"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID, &topicRes)
	if len(topicRes.Topic.Projects) != 0 {
		t.Fatalf("expected unbound topic, got %+v", topicRes.Topic.Projects)
	}
	var msgRes struct {
		Messages []store.Message `json:"messages"`
	}
	getJSON(t, h, "/api/v1/topics/"+tp.ID+"/messages", &msgRes)
	if len(msgRes.Messages) != 1 || msgRes.Messages[0].Content != "history" {
		t.Fatalf("expected 1 preserved message, got %+v", msgRes.Messages)
	}
}

func TestHTTPProjectPathDeduplicationAndSearch(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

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

	// 1. Equivalent path variants converge on one project ID and display path.
	var p1, p2 store.Project
	postJSON(t, h, "/api/v1/projects", map[string]string{"name": "P1", "path": baseDir}, http.StatusCreated, &p1)
	postJSON(t, h, "/api/v1/projects", map[string]string{"name": "P3", "path": altDir}, http.StatusCreated, &p2)
	if p2.ID != p1.ID || p2.Path != p1.Path {
		t.Fatalf("expected same project for %q and %q, got %+v vs %+v", baseDir, altDir, p1, p2)
	}

	var listBody struct {
		Projects []store.Project `json:"projects"`
	}
	getJSON(t, h, "/api/v1/projects", &listBody)
	if len(listBody.Projects) != 1 || listBody.Projects[0].ID != p1.ID {
		t.Fatalf("expected 1 project in list, got %+v", listBody.Projects)
	}

	// 2. POST /topics and PUT /topics/{id}/projects deduplicate equivalent project variants.
	var created, updated store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{
		"title": "Issue234 话题去重", "projectIds": []string{p1.ID, p2.ID}, "projectPaths": []string{baseDir, altDir},
	}, http.StatusCreated, &created)
	if len(created.Projects) != 1 || created.Projects[0].ID != p1.ID {
		t.Fatalf("expected 1 deduplicated project, got %+v", created.Projects)
	}

	putJSON(t, h, "/api/v1/topics/"+created.ID+"/projects", map[string]any{
		"projectPaths": []string{baseDir, altDir, searchVariant},
	}, &updated)
	if len(updated.Projects) != 1 || updated.Projects[0].ID != p1.ID {
		t.Fatalf("expected 1 deduplicated project after PUT, got %+v", updated.Projects)
	}

	// 3. GET /api/v1/search filtered by project_path variant matches topic & message.
	if _, err := st.CreateMessage(context.Background(), store.Message{
		TopicID: created.ID, Channel: store.ChannelPublic, SenderType: store.SenderUser,
		SenderName: "User", Content: "Issue234 检索命中正文 needle_pathkey", Status: store.StatusComplete,
	}); err != nil {
		t.Fatalf("create message: %v", err)
	}
	var sResult store.SearchResult
	getJSON(t, h, "/api/v1/search?q="+url.QueryEscape("Issue234")+"&project_path="+url.QueryEscape(searchVariant), &sResult)
	if len(sResult.Topics) != 1 || sResult.Topics[0].TopicID != created.ID || len(sResult.Messages) != 1 || sResult.Messages[0].TopicID != created.ID {
		t.Fatalf("unexpected search hits for project_path=%q: %+v", searchVariant, sResult)
	}
}

func TestHTTPProjectPathValidationEndpoints(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()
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

	badPaths := []struct{ name, path string }{
		{"relative_word", "relproj"},
		{"relative_parent", "../outside"},
		{"relative_dot", "."},
		{"relative_drive", "C:foo"},
		{"missing_dir", missingDir},
		{"regular_file", regularFile},
		{"filesystem_root", rootPath},
	}

	for _, tc := range badPaths {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			for _, ep := range []struct {
				method, target string
				body           any
			}{
				{http.MethodPost, "/api/v1/projects", map[string]any{"name": "Bad", "path": tc.path}},
				{http.MethodPost, "/api/v1/topics", map[string]any{"title": "Bad Topic", "projectPaths": []string{tc.path}}},
				{http.MethodPut, "/api/v1/topics/" + tp.ID + "/projects", map[string]any{"projectPaths": []string{tc.path}}},
				{http.MethodPost, "/api/v1/topics/" + tp.ID + "/spawn", map[string]any{"title": "Bad Subtopic", "projectPaths": []string{tc.path}}},
				{http.MethodPost, "/api/v1/local/events", map[string]any{"source": "ci", "title": "Bad Event", "body": "payload", "projectPath": tc.path}},
			} {
				doJSON(t, h, ep.method, ep.target, ep.body, http.StatusBadRequest, nil, withLocal)
			}
		})
	}

	if projects, err := st.ListProjects(ctx); err != nil || len(projects) != 0 {
		t.Fatalf("expected 0 projects after invalid submissions, got %+v (err=%v)", projects, err)
	}

	// Valid absolute existing directory with trailing separator normalizes cleanly across all endpoints.
	uncleanValid := filepath.Join(validDir, ".") + string(filepath.Separator)
	wantPath := procutil.CanonicalPath(validDir)

	var createdProj store.Project
	postJSON(t, h, "/api/v1/projects", map[string]any{"name": "RealRepo", "path": uncleanValid}, http.StatusCreated, &createdProj)
	if createdProj.Path != wantPath {
		t.Fatalf("created project path=%q, want %q", createdProj.Path, wantPath)
	}

	var createdTopic, updatedTopic store.Topic
	postJSON(t, h, "/api/v1/topics", map[string]any{"title": "Valid Topic", "projectPaths": []string{uncleanValid}}, http.StatusCreated, &createdTopic)
	if len(createdTopic.Projects) != 1 || createdTopic.Projects[0].Path != wantPath {
		t.Fatalf("created topic projects=%+v, want path %q", createdTopic.Projects, wantPath)
	}

	putJSON(t, h, "/api/v1/topics/"+tp.ID+"/projects", map[string]any{"projectPaths": []string{uncleanValid}}, &updatedTopic)
	if len(updatedTopic.Projects) != 1 || updatedTopic.Projects[0].Path != wantPath {
		t.Fatalf("updated topic projects=%+v, want path %q", updatedTopic.Projects, wantPath)
	}

	var spawned engine.SpawnSubtopicResult
	postJSON(t, h, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{"title": "Valid Subtopic", "projectPaths": []string{uncleanValid}}, http.StatusCreated, &spawned)
	if len(spawned.Topic.Projects) != 1 || spawned.Topic.Projects[0].Path != wantPath {
		t.Fatalf("spawned topic projects=%+v, want path %q", spawned.Topic.Projects, wantPath)
	}
}

func TestConcurrentSetTopicProjectsSameNewPath(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()
	ctx := context.Background()

	const workers = 12
	topicIDs := make([]string, workers)
	for i := 0; i < workers; i++ {
		tp, err := st.CreateTopic(ctx, store.Topic{Title: fmt.Sprintf("race-%d", i)}, nil)
		if err != nil {
			t.Fatal(err)
		}
		topicIDs[i] = tp.ID
	}

	newDir := filepath.Join(t.TempDir(), "brand-new-project")
	if err := os.MkdirAll(newDir, 0o755); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"projectPaths": []string{newDir}}

	start := make(chan struct{})
	statuses := make([]int, workers)
	bodies := make([]string, workers)
	boundProjectIDs := make([]string, workers)

	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			rec := doReq(t, h, http.MethodPut, "/api/v1/topics/"+topicIDs[i]+"/projects", payload)
			statuses[i], bodies[i] = rec.Code, rec.Body.String()
			if rec.Code == http.StatusOK {
				var updated store.Topic
				if json.Unmarshal(rec.Body.Bytes(), &updated) == nil && len(updated.Projects) == 1 {
					boundProjectIDs[i] = updated.Projects[0].ID
				}
			}
		}()
	}
	close(start)
	wg.Wait()

	var sharedID string
	for i := 0; i < workers; i++ {
		if statuses[i] != http.StatusOK || boundProjectIDs[i] == "" {
			t.Fatalf("worker %d failed: status=%d body=%s", i, statuses[i], bodies[i])
		}
		if sharedID == "" {
			sharedID = boundProjectIDs[i]
		} else if boundProjectIDs[i] != sharedID {
			t.Fatalf("worker %d bound project ID=%q want %q", i, boundProjectIDs[i], sharedID)
		}
	}
	if projects, err := st.ListProjects(ctx); err != nil || len(projects) != 1 || projects[0].ID != sharedID || projects[0].Path != procutil.CanonicalPath(newDir) {
		t.Fatalf("expected 1 deduplicated project row, got %+v (err=%v)", projects, err)
	}
}

func TestConcurrentCreateTopicAndProjectSameNewPath(t *testing.T) {
	t.Parallel()
	srv, st, _, _ := newTestServer(t)
	h := srv.Handler()

	newDir := filepath.Join(t.TempDir(), "concurrent-create-repo")
	if err := os.MkdirAll(newDir, 0o755); err != nil {
		t.Fatal(err)
	}

	const workers = 12
	start := make(chan struct{})
	statuses := make([]int, workers)
	bodies := make([]string, workers)
	projectIDs := make([]string, workers)

	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			if i%2 == 0 {
				rec := doReq(t, h, http.MethodPost, "/api/v1/topics", map[string]any{
					"title": fmt.Sprintf("topic-%d", i), "projectPaths": []string{newDir},
				})
				statuses[i], bodies[i] = rec.Code, rec.Body.String()
				if rec.Code == http.StatusCreated {
					var created store.Topic
					if json.Unmarshal(rec.Body.Bytes(), &created) == nil && len(created.Projects) == 1 {
						projectIDs[i] = created.Projects[0].ID
					}
				}
			} else {
				rec := doReq(t, h, http.MethodPost, "/api/v1/projects", map[string]any{
					"name": fmt.Sprintf("proj-%d", i), "path": newDir,
				})
				statuses[i], bodies[i] = rec.Code, rec.Body.String()
				if rec.Code == http.StatusCreated {
					var created store.Project
					if json.Unmarshal(rec.Body.Bytes(), &created) == nil {
						projectIDs[i] = created.ID
					}
				}
			}
		}()
	}
	close(start)
	wg.Wait()

	var sharedID string
	for i := 0; i < workers; i++ {
		if statuses[i] != http.StatusCreated || projectIDs[i] == "" {
			t.Fatalf("worker %d failed: status=%d body=%s", i, statuses[i], bodies[i])
		}
		if sharedID == "" {
			sharedID = projectIDs[i]
		} else if projectIDs[i] != sharedID {
			t.Fatalf("worker %d got project ID=%q want %q", i, projectIDs[i], sharedID)
		}
	}
	if projects, err := st.ListProjects(context.Background()); err != nil || len(projects) != 1 || projects[0].ID != sharedID {
		t.Fatalf("expected 1 deduplicated project row, got %+v (err=%v)", projects, err)
	}
}
