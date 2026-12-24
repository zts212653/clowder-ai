package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
)

func TestFactoryResetBridgeGuards(t *testing.T) {
	dir := t.TempDir()
	target := &backendTarget{Attached: true, Instance: &localserver.Instance{}}
	shell := &desktopShell{dataPath: filepath.Join(dir, "clowder.db"), backendCtrl: &desktopBackendController{target: target}}
	c := &desktopSystemController{shell: shell}
	b := &desktopBridge{token: "isolated-test"}
	b.SetSystemHandler(c)
	mux := http.NewServeMux()
	b.registerSystemRoutes(mux)
	post := func(phrase, path, token string) *httptest.ResponseRecorder {
		data, _ := json.Marshal(map[string]string{"confirmPhrase": phrase, "expectedDataDir": path})
		req := httptest.NewRequest(http.MethodPost, "/system/reset", bytes.NewReader(data))
		req.Header.Set(desktopBridgeTokenHdr, token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w
	}
	if w := post("RESET", dir, ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := post("RESET", dir, b.token); w.Code != 403 {
		t.Fatal(w.Code)
	}
	target.Attached = false
	if w := post("reset", dir, b.token); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := post("RESET", t.TempDir(), b.token); w.Code != 409 {
		t.Fatal(w.Code)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	c.beginResetFn = func(context.Context, string) ([]localserver.ResetTopic, func(), error) {
		close(entered)
		<-release
		return []localserver.ResetTopic{{ID: "topic-id", Title: "busy topic", Status: "working"}}, nil, nil
	}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- post("RESET", dir, b.token) }()
	select {
	case <-entered:
	case w := <-result:
		t.Fatalf("unexpected response %d %s", w.Code, w.Body)
	}
	duplicate := post("RESET", dir, b.token)
	close(release)
	if duplicate.Code != 409 {
		t.Fatal(duplicate.Code)
	}
	w := <-result
	var body struct {
		WorkingTopics []localserver.ResetTopic `json:"workingTopics"`
	}
	if w.Code != 409 || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body.WorkingTopics) != 1 || body.WorkingTopics[0].ID != "topic-id" {
		t.Fatalf("busy response: %d %s", w.Code, w.Body)
	}
}
