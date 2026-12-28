package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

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

func TestReadEmitReplyEventFiltersReplyFrames(t *testing.T) {
	t.Parallel()
	const stream = `: keep-alive` + "\n" +
		`event: ready` + "\n" + `data: {}` + "\n\n" +
		`event: reply` + "\n" + `id: cursor-1` + "\n" +
		`data: {"requestMessageId":"r1","messageId":"m1","agentId":"claude","content":"working",` + "\n" +
		`data: "final":false,"status":"progress"}` + "\n\n" +
		`event: other` + "\n" + `data: not-json` + "\n\n" +
		`event: reply` + "\n" + `id: cursor-2` + "\n" +
		`data: {"requestMessageId":"r1","messageId":"m2","agentId":"claude","content":"done","final":true,"status":"complete"}` + "\n\n"
	br := bufio.NewReader(strings.NewReader(stream))

	first, ok, err := readEmitReplyEvent(br)
	if err != nil || !ok {
		t.Fatalf("first reply frame: ok=%v err=%v", ok, err)
	}
	if first.MessageID != "m1" || first.Final || first.Status != "progress" || first.Content != "working" {
		t.Fatalf("multi-line data not joined: %+v", first)
	}
	second, ok, err := readEmitReplyEvent(br)
	if err != nil || !ok {
		t.Fatalf("second reply frame: ok=%v err=%v", ok, err)
	}
	if second.MessageID != "m2" || !second.Final || second.Status != "complete" || second.Content != "done" {
		t.Fatalf("unexpected final frame: %+v", second)
	}
	if _, _, err := readEmitReplyEvent(br); err != io.EOF {
		t.Fatalf("expected io.EOF at stream end, got %v", err)
	}
}

// newEmitWaitDaemon fakes the daemon: POST returns a wake result, GET streams the
// given frames after a short delay. It records the request path and auth header.
func newEmitWaitDaemon(t *testing.T, postResult engine.EventResult, frames string, delay time.Duration) (*httptest.Server, *[]string, *[]string) {
	t.Helper()
	var paths, auths []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.Method+" "+r.URL.RequestURI())
		auths = append(auths, r.Header.Get("Authorization"))
		switch {
		case r.Method == http.MethodPost:
			writeJSONForTest(w, postResult)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/events"):
			if got := r.Header.Get("Accept"); got != "text/event-stream" {
				t.Errorf("Accept header = %q", got)
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			time.Sleep(delay)
			io.WriteString(w, frames)
			// Frames must be flushed or they sit in net/http's buffer and the client
			// never sees them; a real daemon then keeps the stream open until the
			// client disconnects (bounded here so httptest.Server.Close cannot deadlock).
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)
	return ts, &paths, &auths
}

func writeJSONForTest(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func TestEmitCLIWaitPrintsTerminalReplyJSON(t *testing.T) {
	t.Parallel()
	frames := "event: ready\ndata: {}\n\n" +
		`event: reply` + "\n" + `data: {"requestMessageId":"ev1","messageId":"m1","agentId":"claude","content":"thinking","final":false,"status":"progress"}` + "\n\n" +
		`event: reply` + "\n" + `data: {"sourceId":"local","topicId":"t1","requestMessageId":"ev1","messageId":"m2","agentId":"claude","content":"R42 在 run.log 第 84 行。","final":true,"status":"complete"}` + "\n\n"
	ts, paths, _ := newEmitWaitDaemon(t, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "woken", Targets: []string{"claude"}}, frames, 30*time.Millisecond)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--source", "local", "--key", "k1", "--targets", "claude", "--wait", "--json", "查 R42"}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI --wait: %v\nout=%s", err, out.String())
	}
	var reply emitReply
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
		t.Fatalf("--wait output is not JSON: %v\nraw=%s", err, out.String())
	}
	if reply.Status != "complete" || reply.Content != "R42 在 run.log 第 84 行。" || reply.MessageID != "m2" || !reply.Final {
		t.Fatalf("terminal reply mismatch: %+v", reply)
	}
	// --json must not make --wait emit the POST receipt; exactly one JSON document.
	if strings.Count(strings.TrimSpace(out.String()), "\"requestMessageId\"") != 1 {
		t.Fatalf("expected exactly one reply document, got:\n%s", out.String())
	}
	if len(*paths) != 2 || (*paths)[1] != "GET /api/v1/local/events/local/events?requestMessageId=ev1" {
		t.Fatalf("unexpected request sequence: %v", *paths)
	}
}

func TestEmitCLIWaitWithoutWakeReturnsReceiptImmediately(t *testing.T) {
	t.Parallel()
	ts, paths, _ := newEmitWaitDaemon(t, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "recorded"}, "", 0)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--mode", "record", "--wait", "--json", "just record me"}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI: %v", err)
	}
	var res engine.EventResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || res.Action != "recorded" {
		t.Fatalf("expected delivery receipt, got %s (%v)", out.String(), err)
	}
	if len(*paths) != 1 {
		t.Fatalf("--wait must not subscribe when nothing was woken: %v", *paths)
	}
}

func TestEmitCLIWaitTokenUsesIngestEventsWithBearer(t *testing.T) {
	t.Parallel()
	frames := `event: reply` + "\n" + `data: {"requestMessageId":"ev1","messageId":"m1","agentId":"codex","content":"","final":true,"status":"error","error":"quota exhausted"}` + "\n\n"
	ts, paths, auths := newEmitWaitDaemon(t, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "woken"}, frames, 0)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--token", "sec", "--source", "ci", "--targets", "codex", "--wait", "x"}, "", strings.NewReader(""), &out)
	if err == nil || !strings.Contains(err.Error(), "quota exhausted") {
		t.Fatalf("expected error status to surface, got %v (out=%s)", err, out.String())
	}
	if len(*paths) != 2 || (*paths)[1] != "GET /api/v1/ingest/ci/events?requestMessageId=ev1" {
		t.Fatalf("--token must read from the ingest stream: %v", *paths)
	}
	if len(*auths) != 2 || (*auths)[0] != "Bearer sec" || (*auths)[1] != "Bearer sec" {
		t.Fatalf("both calls must carry the bearer token: %v", *auths)
	}
	// The terminal JSON is still printed before the non-zero exit so callers can inspect it.
	var reply emitReply
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || reply.Status != "error" {
		t.Fatalf("terminal error reply should still be printed as JSON: %v %s", err, out.String())
	}
}

func TestEmitCLIWaitTimesOutWithoutFinalReply(t *testing.T) {
	t.Parallel()
	ts, _, _ := newEmitWaitDaemon(t, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "woken"},
		`event: reply`+"\n"+`data: {"requestMessageId":"ev1","messageId":"m0","final":false,"status":"progress"}`+"\n\n", 0)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--targets", "codex", "--wait", "--timeout", "150ms", "x"}, "", strings.NewReader(""), &out)
	if err == nil || !strings.Contains(err.Error(), "timed out after 150ms") {
		t.Fatalf("expected timeout error, got %v", err)
	}
}

func TestEmitCLIWaitReportsStreamClosedBeforeFinal(t *testing.T) {
	t.Parallel()
	// Daemon closes the stream right after a progress frame (restart / dropped link).
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			writeJSONForTest(w, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "woken"})
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "event: reply\ndata: {\"requestMessageId\":\"ev1\",\"final\":false,\"status\":\"progress\"}\n\n")
	}))
	t.Cleanup(ts.Close)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--targets", "codex", "--wait", "x"}, "", strings.NewReader(""), &out)
	if err == nil || !strings.Contains(err.Error(), "stream closed before a final reply") {
		t.Fatalf("expected stream-closed diagnosis, got %v", err)
	}
}

func TestEmitCLIWaitDeduplicatedEventDoesNotSubscribe(t *testing.T) {
	t.Parallel()
	// A duplicate idempotency key echoes the original wake receipt; --wait must not
	// sit on a reply stream for a turn that already finished.
	ts, paths, _ := newEmitWaitDaemon(t, engine.EventResult{
		Accepted: true, Deduplicated: true, TopicID: "t1", MessageID: "ev1", Action: "woken",
	}, "", 0)

	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--dedup", "run-99", "--targets", "codex", "--wait", "--json", "again"}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI: %v", err)
	}
	var res engine.EventResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || !res.Deduplicated {
		t.Fatalf("expected dedup receipt, got %s (%v)", out.String(), err)
	}
	if len(*paths) != 1 {
		t.Fatalf("--wait must not subscribe for a deduplicated delivery: %v", *paths)
	}
}

func TestEmitCLIWaitFlagAfterBodyStillParses(t *testing.T) {
	t.Parallel()
	frames := "event: reply\ndata: {\"requestMessageId\":\"ev1\",\"messageId\":\"m1\",\"content\":\"ok\",\"final\":true,\"status\":\"complete\"}\n\n"
	ts, _, _ := newEmitWaitDaemon(t, engine.EventResult{Accepted: true, TopicID: "t1", MessageID: "ev1", Action: "woken"}, frames, 0)

	// Body first, then --wait immediately followed by --timeout: the reorder pass must
	// treat --wait as boolean and --timeout as taking a value, wherever they appear.
	var out bytes.Buffer
	err := runEmitCLI([]string{"--api", ts.URL, "--targets", "codex", "body text", "--wait", "--timeout", "5s"}, "", strings.NewReader(""), &out)
	if err != nil {
		t.Fatalf("runEmitCLI: %v", err)
	}
	var reply emitReply
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || reply.Content != "ok" {
		t.Fatalf("expected terminal reply, got %s (%v)", out.String(), err)
	}
}
