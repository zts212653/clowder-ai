package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTopicWaitCLIValidationAndPayload(t *testing.T) {
	var got map[string]any
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/topics/topic-1/wait" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &got)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer ts.Close()

	t.Setenv("CLOWDER_API_URL", ts.URL)
	t.Setenv("CLOWDER_TOPIC_ID", "topic-1")
	t.Setenv("CLOWDER_AGENT_ID", "claude")
	var out strings.Builder
	if err := runTopicCLI([]string{"wait", "10m", "--reason", "等卡空闲"}, "", nil, &out); err != nil {
		t.Fatalf("topic wait failed: %v", err)
	}
	if got["durationSec"] != float64(600) || got["reason"] != "等卡空闲" || got["fromAgentId"] != "claude" {
		t.Fatalf("unexpected payload: %+v", got)
	}
	if !strings.Contains(out.String(), "休眠等待") {
		t.Fatalf("unexpected output: %s", out.String())
	}
	for _, args := range [][]string{{"wait"}, {"wait", "5s"}, {"wait", "24h"}, {"wait", "bad"}} {
		out.Reset()
		if err := runTopicCLI(args, "", nil, &out); err == nil {
			t.Fatalf("expected error for args %v, got output %s", args, out.String())
		}
	}
}
