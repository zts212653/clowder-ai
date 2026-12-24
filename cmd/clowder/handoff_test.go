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

func TestHandoffCLIMultiAccumulateAndUpdateSummary(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-cli-multi.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "CLI 多次交接汇总"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var tsURL string
	var mu sync.Mutex
	var outs []string
	var errTypo error
	claudeTurns := 0

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			if req.AgentID == "claude" {
				mu.Lock()
				claudeTurns++
				turnNum := claudeTurns
				mu.Unlock()
				if turnNum == 1 {
					runOne := func(args ...string) (string, error) {
						var buf bytes.Buffer
						full := append([]string{"--api", tsURL, "--topic", tp.ID, "--from", "claude"}, args...)
						err := runHandoffCLI(full, "", nil, &buf)
						return buf.String(), err
					}
					o1, e1 := runOne("codex", "初稿后端", "--effort", "low")
					o2, e2 := runOne("gemini", "补齐前端", "--effort", "high")
					o3, e3 := runOne("codex", "修订后端", "--effort", "medium")
					_, e4 := runOne("codex,unknown_cat", "含无效目标")
					if e1 != nil || e2 != nil || e3 != nil {
						t.Errorf("unexpected CLI handoff errors: e1=%v e2=%v e3=%v", e1, e2, e3)
					}
					mu.Lock()
					outs = []string{o1, o2, o3}
					errTypo = e4
					mu.Unlock()
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
		},
	})
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	tsURL = ts.URL

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tp.ID, Content: "@Claude 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if claudeTurns != 2 {
		t.Fatalf("expected claude to be woken up for summary after accumulated parallel handoff, turns=%d", claudeTurns)
	}
	if len(outs) != 3 {
		t.Fatalf("expected 3 CLI outputs, got %v", outs)
	}
	if !strings.Contains(outs[0], "已登记交接给 @codex") || strings.Contains(outs[0], "完成后交回") {
		t.Errorf("unexpected 1st CLI output: %q", outs[0])
	}
	if !strings.Contains(outs[1], "已追加交接给 @gemini") || !strings.Contains(outs[1], "共登记 2 位并行目标") || !strings.Contains(outs[1], "补齐前端") || !strings.Contains(outs[1], "[档位: high]") || !strings.Contains(outs[1], "[完成后交回 @claude]") {
		t.Errorf("unexpected 2nd CLI output: %q", outs[1])
	}
	if !strings.Contains(outs[2], "已更新对 @codex 的交接内容") || !strings.Contains(outs[2], "修订后端") || !strings.Contains(outs[2], "[档位: medium]") || !strings.Contains(outs[2], "[完成后交回 @claude]") {
		t.Errorf("unexpected 3rd CLI output: %q", outs[2])
	}
	if errTypo == nil || !strings.Contains(errTypo.Error(), "unknown_cat") {
		t.Errorf("expected error mentioning unknown_cat, got %v", errTypo)
	}
}

func TestHandoffCLIParallelDefaultSenderAndExplicitHuman(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "handoff-cli-parallel-then.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx := context.Background()
	for _, a := range []store.Agent{
		{ID: "claude", Name: "Claude", DisplayName: "Claude", Adapter: "mock", Available: true},
		{ID: "codex", Name: "Codex", DisplayName: "Codex", Adapter: "mock", Available: true},
		{ID: "gemini", Name: "Gemini", DisplayName: "Gemini", Adapter: "mock", Available: true},
	} {
		if _, err := st.CreateAgent(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	tpDefault, err := st.CreateTopic(ctx, store.Topic{Title: "并行默认交回发起者"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tpHuman, err := st.CreateTopic(ctx, store.Topic{Title: "并行显式停给人类"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var tsURL string
	var mu sync.Mutex
	claudeTurnsByTopic := map[string]int{}
	outByTopic := map[string]string{}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			topicID := req.Env["CLOWDER_TOPIC_ID"]
			if req.AgentID == "claude" {
				mu.Lock()
				claudeTurnsByTopic[topicID]++
				turnNum := claudeTurnsByTopic[topicID]
				mu.Unlock()
				if turnNum == 1 {
					var buf bytes.Buffer
					args := []string{"--api", tsURL, "--topic", topicID, "--from", "claude", "codex,gemini", "并行调研", "--parallel"}
					if topicID == tpHuman.ID {
						args = append(args, "--then", "human")
					}
					if err := runHandoffCLI(args, "", nil, &buf); err != nil {
						t.Errorf("runHandoffCLI failed for topic %s: %v", topicID, err)
					}
					mu.Lock()
					outByTopic[topicID] = buf.String()
					mu.Unlock()
				}
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
		},
	})

	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	tsURL = ts.URL
	eng.SetCLIEnv(ts.URL, "clowder", "")

	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpDefault.ID, Content: "@Claude 开始"}); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, engine.PostInput{TopicID: tpHuman.ID, Content: "@Claude 开始"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	mu.Lock()
	defer mu.Unlock()
	if claudeTurnsByTopic[tpDefault.ID] != 2 {
		t.Fatalf("expected default parallel to wake sender claude for summary, turns=%d", claudeTurnsByTopic[tpDefault.ID])
	}
	if !strings.Contains(outByTopic[tpDefault.ID], "[完成后交回 @claude]") {
		t.Errorf("expected default parallel CLI summary to announce return to @claude, got %q", outByTopic[tpDefault.ID])
	}
	if claudeTurnsByTopic[tpHuman.ID] != 1 {
		t.Fatalf("expected explicit --then human NOT to wake sender claude, turns=%d", claudeTurnsByTopic[tpHuman.ID])
	}
	if !strings.Contains(outByTopic[tpHuman.ID], "[完成后停给人类查看，不自动唤醒成员]") {
		t.Errorf("expected explicit --then human CLI summary to announce no auto-wake, got %q", outByTopic[tpHuman.ID])
	}
}
