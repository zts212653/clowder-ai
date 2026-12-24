package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHandoffCLIRoundTripLoop(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-cli.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	var tsURL string
	var cliOut bytes.Buffer
	var mu sync.Mutex
	var calls []string

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calls = append(calls, req.AgentID)
			turn := len(calls)
			mu.Unlock()

			if req.AgentID == "claude" && turn == 1 {
				if err := runHandoffCLI(
					[]string{"--api", tsURL, "--topic", req.Env["CLOWDER_TOPIC_ID"], "--from", "claude", "codex", "检查 CLI handoff"},
					"",
					nil,
					&cliOut,
				); err != nil {
					t.Errorf("runHandoffCLI failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已完成第一轮，请接手。"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "已收到交接并核对完成。"})
		},
	})

	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	tsURL = ts.URL
	eng.SetCLIEnv(ts.URL, "clowder", "")

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 交接测试"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@claude 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	mu.Unlock()
	if len(gotCalls) != 2 || gotCalls[0] != "claude" || gotCalls[1] != "codex" {
		t.Fatalf("expected claude -> codex via CLI handoff, got %v", gotCalls)
	}
	if !strings.Contains(cliOut.String(), "@codex") || !strings.Contains(cliOut.String(), "检查 CLI handoff") {
		t.Fatalf("unexpected CLI output: %q", cliOut.String())
	}
}

func TestHandoffCLIEffortAndSingleReturn(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-effort-then.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", ReasoningEffort: "high", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", ReasoningEffort: "high", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}

	var tsURL string
	var cliOut bytes.Buffer
	var mu sync.Mutex
	var calls []string
	var efforts []string

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			mu.Lock()
			calls = append(calls, req.AgentID)
			efforts = append(efforts, req.ReasoningEffort)
			turn := len(calls)
			mu.Unlock()

			if req.AgentID == "claude" && turn == 1 {
				if err := runHandoffCLI(
					[]string{"--api", tsURL, "--topic", req.Env["CLOWDER_TOPIC_ID"], "--from", "claude", "codex", "写单元测试", "--effort", "low", "--then", "claude"},
					"",
					nil,
					&cliOut,
				); err != nil {
					t.Errorf("runHandoffCLI failed: %v", err)
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "请 Codex 按低档写测试。"})
				return
			}
			if req.AgentID == "codex" {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "测试已完成。"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "统筹验收通过。"})
		},
	})

	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	tsURL = ts.URL
	eng.SetCLIEnv(ts.URL, "clowder", "")

	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 单轮档位与回交", LeadAgentID: "claude"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@claude 协调推进"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	gotCalls := append([]string(nil), calls...)
	gotEfforts := append([]string(nil), efforts...)
	mu.Unlock()
	if len(gotCalls) != 3 || gotCalls[0] != "claude" || gotCalls[1] != "codex" || gotCalls[2] != "claude" {
		t.Fatalf("expected claude -> codex -> claude, got calls=%v efforts=%v", gotCalls, gotEfforts)
	}
	if gotEfforts[1] != "low" || gotEfforts[2] != "high" {
		t.Fatalf("expected codex low & claude high, got efforts=%v", gotEfforts)
	}
	if !strings.Contains(cliOut.String(), "[档位: low]") || !strings.Contains(cliOut.String(), "[完成后交回 @claude]") {
		t.Fatalf("unexpected CLI output: %q", cliOut.String())
	}
}

func TestHandoffCLIDoubleDashPreservesDashGoal(t *testing.T) {
	t.Parallel()
	var gotGoals []string
	var gotTargets [][]string
	var gotEfforts []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Targets []string `json:"targets"`
			Goal    string   `json:"goal"`
			Effort  string   `json:"effort"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode handoff body: %v", err)
		}
		gotTargets = append(gotTargets, body.Targets)
		gotGoals = append(gotGoals, body.Goal)
		gotEfforts = append(gotEfforts, body.Effort)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"action":{"action":"handoff","targets":["codex"],"goal":"ok"}}`))
	}))
	defer ts.Close()

	var out bytes.Buffer
	if err := runHandoffCLI(
		[]string{"codex", "--effort", "low", "--api", ts.URL, "--topic", "t1", "--from", "claude", "--", "- 检查项 A"},
		"", nil, &out,
	); err != nil {
		t.Fatalf("handoff with -- failed: %v", err)
	}
	if err := runHandoffCLI(
		[]string{"--api", ts.URL, "--topic", "t1", "--from", "claude", "--", "codex", "--help"},
		"", nil, &out,
	); err != nil {
		t.Fatalf("handoff with -- --help failed: %v", err)
	}
	if err := runHandoffCLI(
		[]string{"--api", ts.URL, "--topic", "t1", "--from", "claude", "--", "- handoff bullet"},
		"", nil, &out,
	); err != nil {
		t.Fatalf("handoff with -- - handoff bullet failed: %v", err)
	}
	if len(gotGoals) != 3 || gotGoals[0] != "- 检查项 A" || gotEfforts[0] != "low" || gotGoals[1] != "--help" || len(gotTargets[2]) != 1 || gotTargets[2][0] != "- handoff bullet" {
		t.Fatalf("unexpected handoff payloads: targets=%v goals=%v efforts=%v", gotTargets, gotGoals, gotEfforts)
	}
}
