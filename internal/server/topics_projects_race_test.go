package server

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
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newTopicRaceTestServer(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts, st
}

func TestConcurrentSetTopicProjectsSameNewPath(t *testing.T) {
	t.Parallel()
	ts, st := newTopicRaceTestServer(t)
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
	payload, err := json.Marshal(map[string]any{"projectPaths": []string{newDir}})
	if err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	statuses := make([]int, workers)
	bodies := make([]string, workers)
	boundProjectIDs := make([]string, workers)
	errs := make([]error, workers)

	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			req, reqErr := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+topicIDs[i]+"/projects", bytes.NewReader(payload))
			if reqErr != nil {
				errs[i] = reqErr
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, doErr := http.DefaultClient.Do(req)
			if doErr != nil {
				errs[i] = doErr
				return
			}
			defer resp.Body.Close()
			raw, _ := io.ReadAll(resp.Body)
			statuses[i] = resp.StatusCode
			bodies[i] = string(raw)
			if resp.StatusCode == http.StatusOK {
				var updated store.Topic
				if jErr := json.Unmarshal(raw, &updated); jErr != nil {
					errs[i] = jErr
					return
				}
				if len(updated.Projects) == 1 {
					boundProjectIDs[i] = updated.Projects[0].ID
				}
			}
		}()
	}
	close(start)
	wg.Wait()

	var sharedID string
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d error: %v", i, errs[i])
		}
		if statuses[i] != http.StatusOK {
			t.Fatalf("worker %d status=%d body=%s", i, statuses[i], bodies[i])
		}
		if boundProjectIDs[i] == "" {
			t.Fatalf("worker %d topic missing bound project: %s", i, bodies[i])
		}
		if sharedID == "" {
			sharedID = boundProjectIDs[i]
		} else if boundProjectIDs[i] != sharedID {
			t.Fatalf("worker %d bound project ID=%q want %q", i, boundProjectIDs[i], sharedID)
		}
	}

	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != sharedID || projects[0].Path != procutil.CanonicalPath(newDir) {
		t.Fatalf("expected 1 deduplicated project row, got %+v", projects)
	}
}

func TestConcurrentCreateTopicAndProjectSameNewPath(t *testing.T) {
	t.Parallel()
	ts, st := newTopicRaceTestServer(t)
	newDir := filepath.Join(t.TempDir(), "concurrent-create-repo")
	if err := os.MkdirAll(newDir, 0o755); err != nil {
		t.Fatal(err)
	}

	const workers = 12
	start := make(chan struct{})
	statuses := make([]int, workers)
	bodies := make([]string, workers)
	projectIDs := make([]string, workers)
	errs := make([]error, workers)

	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			<-start
			var urlPath string
			var payload []byte
			if i%2 == 0 {
				urlPath = "/api/v1/topics"
				payload, _ = json.Marshal(map[string]any{
					"title":        fmt.Sprintf("topic-%d", i),
					"projectPaths": []string{newDir},
				})
			} else {
				urlPath = "/api/v1/projects"
				payload, _ = json.Marshal(map[string]any{
					"name": fmt.Sprintf("proj-%d", i),
					"path": newDir,
				})
			}
			resp, doErr := http.Post(ts.URL+urlPath, "application/json", bytes.NewReader(payload))
			if doErr != nil {
				errs[i] = doErr
				return
			}
			defer resp.Body.Close()
			raw, _ := io.ReadAll(resp.Body)
			statuses[i] = resp.StatusCode
			bodies[i] = string(raw)
			if resp.StatusCode != http.StatusCreated {
				return
			}
			if i%2 == 0 {
				var created store.Topic
				if jErr := json.Unmarshal(raw, &created); jErr != nil {
					errs[i] = jErr
					return
				}
				if len(created.Projects) == 1 {
					projectIDs[i] = created.Projects[0].ID
				}
			} else {
				var created store.Project
				if jErr := json.Unmarshal(raw, &created); jErr != nil {
					errs[i] = jErr
					return
				}
				projectIDs[i] = created.ID
			}
		}()
	}
	close(start)
	wg.Wait()

	var sharedID string
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d error: %v", i, errs[i])
		}
		if statuses[i] != http.StatusCreated {
			t.Fatalf("worker %d status=%d body=%s", i, statuses[i], bodies[i])
		}
		if projectIDs[i] == "" {
			t.Fatalf("worker %d missing project ID: %s", i, bodies[i])
		}
		if sharedID == "" {
			sharedID = projectIDs[i]
		} else if projectIDs[i] != sharedID {
			t.Fatalf("worker %d got project ID=%q want %q", i, projectIDs[i], sharedID)
		}
	}

	projects, err := st.ListProjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0].ID != sharedID {
		t.Fatalf("expected 1 deduplicated project row, got %+v", projects)
	}
}

func TestTopicAndProjectInvalidPathReturns400(t *testing.T) {
	t.Parallel()
	ts, st := newTopicRaceTestServer(t)
	tp, err := st.CreateTopic(context.Background(), store.Topic{Title: "bad-path"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	resp, err := http.Post(ts.URL+"/api/v1/projects", "application/json", bytes.NewReader([]byte(`{"path":"."}`)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST /api/v1/projects with '.' status=%d want 400", resp.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/topics/"+tp.ID+"/projects", bytes.NewReader([]byte(`{"projectPaths":["."]}`)))
	req.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PUT /api/v1/topics/{id}/projects with '.' status=%d want 400", putResp.StatusCode)
	}
}
