package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestTopicWakeCLIRoundTrip(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "clowder.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "antigravity", Name: "antigravity", DisplayName: "斑斑", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "定时唤醒 CLI 测试", LeadAgentID: "antigravity"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	eng := engine.New(st, runtime.NewDefaultRegistry())
	defer func() {
		eng.CancelAll()
		eng.Wait()
	}()
	srv := server.New(st, eng, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Set wake with --in and --json.
	var out bytes.Buffer
	if err := runTopicCLI([]string{
		"wake", "--api", ts.URL, "--topic", tp.ID, "--to", "antigravity", "--in", "15m", "--json", "复查云端评测单",
	}, "", nil, &out); err != nil {
		t.Fatalf("topic wake --in: %v", err)
	}
	var setResp struct {
		Wake engine.TopicWake `json:"wake"`
	}
	if err := json.Unmarshal(out.Bytes(), &setResp); err != nil {
		t.Fatalf("decode set response: %v (raw=%q)", err, out.String())
	}
	if setResp.Wake.TopicID != tp.ID || setResp.Wake.AgentID != "antigravity" || setResp.Wake.Prompt != "复查云端评测单" {
		t.Fatalf("unexpected wake: %+v", setResp.Wake)
	}

	// 2. Inspect via --status.
	out.Reset()
	if err := runTopicCLI([]string{"wake", "--api", ts.URL, "--topic", tp.ID, "--status"}, "", nil, &out); err != nil {
		t.Fatalf("topic wake --status: %v", err)
	}
	if !strings.Contains(out.String(), "复查云端评测单") || !strings.Contains(out.String(), setResp.Wake.ID) {
		t.Fatalf("unexpected status output: %q", out.String())
	}

	// 3. Replace using --at HH:MM and stdin prompt (explicit empty --to avoids inheriting host CLOWDER_AGENT_ID).
	futureAt := time.Now().Add(2 * time.Hour).Format("15:04")
	out.Reset()
	if err := runTopicCLI([]string{
		"wake", "--api", ts.URL, "--topic", tp.ID, "--to", "", "--at", futureAt, "-",
	}, "", strings.NewReader("从 stdin 读取的巡检提示\n"), &out); err != nil {
		t.Fatalf("topic wake --at: %v", err)
	}
	if !strings.Contains(out.String(), "已设定话题定时唤醒") {
		t.Fatalf("unexpected --at output: %q", out.String())
	}

	// 4. Clear wake.
	out.Reset()
	if err := runTopicCLI([]string{"wake", "--api", ts.URL, "--topic", tp.ID, "--clear"}, "", nil, &out); err != nil {
		t.Fatalf("topic wake --clear: %v", err)
	}
	if !strings.Contains(out.String(), "已取消") {
		t.Fatalf("unexpected --clear output: %q", out.String())
	}

	// 5. Verify status is empty now.
	out.Reset()
	if err := runTopicCLI([]string{"wake", "--api", ts.URL, "--topic", tp.ID}, "", nil, &out); err != nil {
		t.Fatalf("topic wake empty status: %v", err)
	}
	if !strings.Contains(out.String(), "没有待触发") {
		t.Fatalf("expected empty status output, got %q", out.String())
	}
}
