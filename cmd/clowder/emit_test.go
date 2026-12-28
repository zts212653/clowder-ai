package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/server"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEmitCLILocalAndDedup(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "mock",
		Available:   true,
	})
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	var out bytes.Buffer
	err = runEmitCLI([]string{
		"--api", ts.URL,
		"--source", "ci",
		"--key", "pr-99",
		"--title", "CI 失败",
		"--type", "ci.failed",
		"--mode", "notify",
		"--dedup", "run-99",
		"--json",
		"TestFoo failed",
	}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI: %v", err)
	}
	var res engine.EventResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal json output: %v\nraw: %s", err, out.String())
	}
	if !res.Accepted || res.Deduplicated || res.Action != "notified" {
		t.Fatalf("unexpected emit result: %+v", res)
	}

	// Second call with same --dedup from stdin should deduplicate cleanly.
	var out2 bytes.Buffer
	err = runEmitCLI([]string{
		"--api", ts.URL,
		"--source", "ci",
		"--key", "pr-99",
		"--dedup", "run-99",
		"--json",
		"-",
	}, "", strings.NewReader("duplicate body from stdin"), &out2)
	if err != nil {
		t.Fatalf("runEmitCLI dup: %v", err)
	}
	var res2 engine.EventResult
	if err := json.Unmarshal(out2.Bytes(), &res2); err != nil {
		t.Fatalf("unmarshal dup json: %v", err)
	}
	if !res2.Deduplicated || res2.TopicID != res.TopicID {
		t.Fatalf("expected deduplicated on same topic, got %+v", res2)
	}
}

func TestEmitCLIDashLeadingBodyAndDoubleDash(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	_, _ = st.CreateAgent(ctx, store.Agent{
		ID:          "codex",
		Name:        "Codex",
		DisplayName: "Codex",
		Adapter:     "mock",
		Available:   true,
	})
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Emit Dash Test"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := server.New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	cases := []struct {
		name     string
		args     []string
		wantBody string
	}{
		{
			name:     "double dash with markdown bullet body",
			args:     []string{"--topic", tp.ID, "--mode", "record", "--json", "--api", ts.URL, "--", "- 已完成：A"},
			wantBody: "- 已完成：A",
		},
		{
			name:     "double dash with short flag-like body -x",
			args:     []string{"--topic", tp.ID, "--mode", "record", "--json", "--api", ts.URL, "--", "-x"},
			wantBody: "-x",
		},
		{
			name:     "double dash with --help body",
			args:     []string{"--topic", tp.ID, "--mode", "record", "--json", "--api", ts.URL, "--", "--help"},
			wantBody: "--help",
		},
		{
			name:     "double dash leading args with --help",
			args:     []string{"--", "--help"},
			wantBody: "--help",
		},
		{
			name:     "markdown bullet without double dash",
			args:     []string{"--topic", tp.ID, "--mode", "record", "--json", "--api", ts.URL, "- 已完成：B"},
			wantBody: "- 已完成：B",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "double dash leading args with --help" {
				t.Setenv("CLOWDER_API_URL", ts.URL)
				var out bytes.Buffer
				// Ensure -- --help does not trigger help output; supply topic via parseEmitCLIArgs.
				parsed, err := parseEmitCLIArgs(tc.args, "", strings.NewReader(""), &out)
				if err != nil {
					t.Fatalf("parseEmitCLIArgs(%v) err: %v", tc.args, err)
				}
				if got := parsed.payload["body"]; got != tc.wantBody {
					t.Fatalf("body = %q, want %q", got, tc.wantBody)
				}
				if out.Len() != 0 {
					t.Fatalf("expected no help output for %v, got %q", tc.args, out.String())
				}
				return
			}

			var out bytes.Buffer
			if err := runEmitCLI(tc.args, "", strings.NewReader(""), &out); err != nil {
				t.Fatalf("runEmitCLI(%v) failed: %v\nout=%s", tc.args, err, out.String())
			}
			var res engine.EventResult
			if err := json.Unmarshal(out.Bytes(), &res); err != nil {
				t.Fatalf("unmarshal json output: %v\nraw: %s", err, out.String())
			}
			if !res.Accepted {
				t.Fatalf("expected accepted=true, got %+v", res)
			}
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil || len(msgs) == 0 {
				t.Fatalf("list messages: %v (len=%d)", err, len(msgs))
			}
			last := msgs[len(msgs)-1]
			if !strings.Contains(last.Content, tc.wantBody) {
				t.Fatalf("stored message content %q missing expected body %q", last.Content, tc.wantBody)
			}
		})
	}

	t.Run("unknown flags still fail with helpful hint", func(t *testing.T) {
		badCases := [][]string{
			{"--topic", tp.ID, "--api", ts.URL, "--typo", "hello"},
			{"--topic", tp.ID, "--api", ts.URL, "-x"},
			{"--topic", tp.ID, "--api", ts.URL, "--typo", "--", "- 已完成：A"},
		}
		for _, args := range badCases {
			var out bytes.Buffer
			err := runEmitCLI(args, "", strings.NewReader(""), &out)
			if err == nil {
				t.Fatalf("expected error for unknown flag args %v, got nil", args)
			}
			if !strings.Contains(err.Error(), "flag provided but not defined") {
				t.Fatalf("expected undefined flag error for %v, got: %v", args, err)
			}
			if !strings.Contains(err.Error(), "--") {
				t.Fatalf("expected '--' hint in error for %v, got: %v", args, err)
			}
		}
	})

	t.Run("help usage documents double dash", func(t *testing.T) {
		var out bytes.Buffer
		if err := runEmitCLI([]string{"--help"}, "", strings.NewReader(""), &out); err != nil {
			t.Fatalf("emit --help err: %v", err)
		}
		if !strings.Contains(out.String(), "[--]") {
			t.Fatalf("emit --help missing [--] hint:\n%s", out.String())
		}
	})
}

func TestEmitCLIRefusesInsideIngressReplyCommand(t *testing.T) {
	t.Setenv(engine.IngressReplyEnv, "1")
	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", "http://127.0.0.1:1", "--title", "loop", "x"}, "", strings.NewReader(""), &out)
	if err == nil || !strings.Contains(err.Error(), "ingress reply command") {
		t.Fatalf("expected loop guard error, got %v (out=%q)", err, out.String())
	}
	if out.Len() != 0 {
		t.Fatalf("guard must fire before any output, got %q", out.String())
	}
}
