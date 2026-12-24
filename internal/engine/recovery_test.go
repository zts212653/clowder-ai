package engine

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestClassifyRuntimeError(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name           string
		err            error
		errText        string
		wantKind       RuntimeErrorKind
		wantRetryable  bool
		wantSessExpire bool
	}{
		{name: "Google stream ended before interaction.completed", errText: "Google stream ended before interaction.completed", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "Anthropic stream ended before message_stop", errText: "Anthropic stream ended before message_stop", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "OpenAI Responses stream ended without a terminal response event", errText: "OpenAI Responses stream ended without a terminal response event", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "stream closed before response.completed", errText: "stream closed before response.completed", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "ended the response before it was complete", errText: "ended the response before it was complete", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "Google interaction ended with status cancelled", errText: "Google interaction ended with status cancelled", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "Google interaction ended with status failed", errText: "Google interaction ended with status failed", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "ECONNRESET", errText: "ECONNRESET", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "quota exceeded", errText: "quota exceeded: stream closed before response.completed", wantKind: ErrorKindQuotaExhausted},
		{name: "permission denied", errText: "permission denied: stream ended before message_stop", wantKind: ErrorKindPermission},
		{name: "maximum context length exceeded", errText: "maximum context length exceeded: Google interaction ended with status failed", wantKind: ErrorKindContextOverflow},
		{
			name:          "agy transient 404 requested entity not found",
			errText:       `⚠ NOT_FOUND (code 404): Requested entity was not found.`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "agy full transport 404 log line",
			errText:       `agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "tls handshake timeout",
			errText:       `Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": net/http: TLS handshake timeout`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "oauth eof",
			errText:       `Post "https://oauth2.googleapis.com/token": EOF`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "http 503 service unavailable",
			errText:       `upstream returned HTTP 503: service unavailable`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "anthropic overloaded rate limit",
			errText:       `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "transient 429 rate limit",
			errText:       `HTTP 429 Too Many Requests: please try again later`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "hard quota exhaustion with 429 must not retry",
			errText:       `HTTP 429: insufficient_quota - You exceeded your current quota, please check your plan and billing details.`,
			wantKind:      ErrorKindQuotaExhausted,
			wantRetryable: false,
		},
		{
			name:           "agy conversation id not found is session expired",
			errText:        `conversation "d3c7567a-28be-42da-b002-694b5a4b8675" not found`,
			wantKind:       ErrorKindSessionExpired,
			wantSessExpire: true,
		},
		{
			name:           "wrapped ErrSessionExpired",
			err:            fmt.Errorf("%w: codex thread/resume failed", runtime.ErrSessionExpired),
			wantKind:       ErrorKindSessionExpired,
			wantSessExpire: true,
		},
		{
			name:           "session id does not exist",
			errText:        `session 'sess-123' does not exist`,
			wantKind:       ErrorKindSessionExpired,
			wantSessExpire: true,
		},
		{
			name:          "agy invalid model must not retry",
			errText:       `invalid model selection (--model "bad"): model bad is not recognized as a known model`,
			wantKind:      ErrorKindInvalidModel,
			wantRetryable: false,
		},
		{
			name:          "agy FetchAvailableModels EOF cascading into unknown model key is transient",
			errText:       `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "agy FetchAvailableModels Windows wsarecv reset cascading into unknown model key is transient",
			errText:       `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": read tcp 127.0.0.1:51234->142.250.0.1:443: wsarecv: An existing connection was forcibly closed by the remote host.`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "agy FetchAvailableModels not logged in cascading into unknown model key stays fatal auth",
			errText:       `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: error getting token source: You are not logged into Antigravity.`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "agy FetchAvailableModels HTTP 401 cascading into unknown model key stays fatal auth",
			errText:       `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: failed to get load code assist response: HTTP 401 Unauthorized`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "agy unknown model key without FetchAvailableModels failed stays fatal invalid model",
			errText:       `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M999: model not found`,
			wantKind:      ErrorKindInvalidModel,
			wantRetryable: false,
		},
		{
			name:          "context overflow with stale FetchAvailableModels failed in stderr stays fatal context overflow",
			errText:       `context_length_exceeded: maximum context length exceeded: 2026/12/19 16:49:46 FetchAvailableModels failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`,
			wantKind:      ErrorKindContextOverflow,
			wantRetryable: false,
		},
		{
			name:          "gemini model not found must not retry",
			errText:       `models/gemini-bad is not found for API version v1beta`,
			wantKind:      ErrorKindInvalidModel,
			wantRetryable: false,
		},
		{
			name:          "auth not logged in must not retry",
			errText:       `error getting token source: You are not logged into Antigravity.`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "grok not signed in must not retry",
			errText:       `Not signed in. To authenticate without a browser, run: grok login --device-code`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "grok authentication required must not retry",
			errText:       `Authentication required: no auth method id provided`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "devin revoked token must not retry",
			errText:       `Logged in (via Devin). Invalid token, try logging out and logging in again.`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "agy pool quota exhausted must not retry",
			errText:       `transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 12h.`,
			wantKind:      ErrorKindQuotaExhausted,
			wantRetryable: false,
		},
		{
			name:          "claude temporary usage page throttle is retryable rate limit",
			errText:       `HTTP 429: Claude is temporarily limiting requests to the usage page (not your usage limit)`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "concurrency quota exceeded is retryable rate limit",
			errText:       `HTTP 429: concurrency quota exceeded, please retry later`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "concurrent session limit is retryable rate limit",
			errText:       `concurrent session limit reached for this account`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "rpm quota exceeded is retryable rate limit",
			errText:       `RPM quota exceeded for model`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "chinese concurrency quota limit is retryable rate limit",
			errText:       `触发并发配额限制，当前并发数超限`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "rate_limit_exceeded with quota wording is retryable rate limit",
			errText:       `rate_limit_exceeded: quota exceeded for requests per minute`,
			wantKind:      ErrorKindRateLimit,
			wantRetryable: true,
		},
		{
			name:          "billing 402 with concurrency wording remains fatal quota exhaustion",
			errText:       `HTTP 402 Payment Required: concurrent request rejected due to zero balance`,
			wantKind:      ErrorKindQuotaExhausted,
			wantRetryable: false,
		},
		{
			name:          "insufficient_quota with concurrency wording remains fatal quota exhaustion",
			errText:       `insufficient_quota: concurrent billing limit hit`,
			wantKind:      ErrorKindQuotaExhausted,
			wantRetryable: false,
		},
		{
			name:          "cli missing must not retry",
			errText:       `CLI "agy" not found in PATH: exec: "agy": executable file not found in $PATH`,
			wantKind:      ErrorKindPermission,
			wantRetryable: false,
		},
		{
			name:          "unknown error must not retry",
			errText:       `exit status 1: unexpected panic in local script`,
			wantKind:      ErrorKindUnknown,
			wantRetryable: false,
		},
		{
			name: "node tls warning with EPIPE must classify as transient not auth",
			errText: strings.Join([]string{
				"active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683",
				"(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.",
				"(Use `node --trace-warnings ...` to show where the warning was created)",
				"error: EPIPE: broken pipe, write",
				"    at emitError (node:events:50:13)",
			}, "\n"),
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "single-line node tls warning with EPIPE must classify as transient not auth",
			errText:       "active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683 (node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification. error: EPIPE: broken pipe, write",
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "node tls warning with generic crash must not classify as auth",
			errText:       "(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.\nexit status 1: worker exited unexpectedly",
			wantKind:      ErrorKindUnknown,
			wantRetryable: false,
		},
		{
			name:          "camelCase rejectUnauthorized option must not classify as auth",
			errText:       "tls config rejectUnauthorized=false: connection reset by peer",
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "node tls warning followed by real 401 unauthorized stays fatal auth",
			errText:       "(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification.\nHTTP 401 Unauthorized: token expired",
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "standalone json unauthorized error stays fatal auth",
			errText:       `{"error":"unauthorized","message":"access denied"}`,
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
		{
			name:          "standalone grpc unauthenticated stays fatal auth",
			errText:       "rpc error: code = Unauthenticated desc = credentials expired",
			wantKind:      ErrorKindAuth,
			wantRetryable: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyRuntimeError(tc.err, tc.errText)
			if got.Kind != tc.wantKind {
				t.Fatalf("Kind = %q, want %q (err=%v text=%q)", got.Kind, tc.wantKind, tc.err, tc.errText)
			}
			if got.Retryable != tc.wantRetryable {
				t.Fatalf("Retryable = %v, want %v", got.Retryable, tc.wantRetryable)
			}
			if got.SessionExpired != tc.wantSessExpire {
				t.Fatalf("SessionExpired = %v, want %v", got.SessionExpired, tc.wantSessExpire)
			}
		})
	}
}

func TestTransientErrorBeforeOutputAutoRetries(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var seenPrompts []string
	var mu sync.Mutex

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		mu.Lock()
		seenPrompts = append(seenPrompts, req.Prompt)
		mu.Unlock()
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "temp-broken-sess"})
			emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
			return
		}
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "fresh-ok-sess"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "重试后成功返回结论"})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "瞬时404首轮重试"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 检查一下架构"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	p0, p1 := seenPrompts[0], seenPrompts[1]
	mu.Unlock()
	if p0 != p1 {
		t.Fatalf("expected pre-output retry to preserve original prompt, got:\n1: %s\n2: %s", p0, p1)
	}

	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicIdle {
		t.Fatalf("expected idle topic after transient recovery, got %+v", tpAfter)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.ErrorText != "" {
		t.Fatalf("expected clean complete message, got status=%q err=%q", last.Status, last.ErrorText)
	}
	if !strings.Contains(last.Content, "重试后成功返回结论") {
		t.Fatalf("unexpected content: %q", last.Content)
	}
	hasRetryStep := false
	for _, ev := range last.ToolEvents {
		if ev.ToolName == "自动重试" && ev.Type == "tool_result" && ev.Status == "ok" {
			hasRetryStep = true
		}
	}
	if !hasRetryStep {
		t.Fatalf("expected visible retry step in ToolEvents, got %+v", last.ToolEvents)
	}
	sess, _ := st.GetAgentSession(ctx, tp.ID, "claude")
	if sess.CLISessionID != "fresh-ok-sess" {
		t.Fatalf("expected saved session fresh-ok-sess, got %+v", sess)
	}
}

func TestPiStreamInterruptedAfterToolsResumesSession(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	resumed := make(chan runtime.RunRequest, 2)
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "pi-session"})
			for _, name := range []string{"bash", "read"} {
				emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: name, ToolName: name})
				emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: name, ToolName: name, ToolOutput: "ok", ToolStatus: "ok"})
			}
			emit(runtime.Event{Kind: runtime.EventError, Err: "Google stream ended before interaction.completed"})
			return
		}
		resumed <- req
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
	})
	eng.SetTransientRetryDelays([]time.Duration{time.Millisecond})
	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Pi 断流续跑"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 检查文件"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if len(resumed) != 1 {
		t.Fatalf("got %d continuations", len(resumed))
	}
	if req := <-resumed; req.SessionID != "pi-session" || !strings.Contains(req.Prompt, "系统自动恢复") {
		t.Fatalf("unexpected continuation: %q %q", req.SessionID, req.Prompt)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || last.Content != "done" {
		t.Fatalf("incomplete continuation: %s %q", last.Status, last.ErrorText)
	}
}

func TestTransientErrorMidTurnContinuesOnSameSessionAndAccumulatesUsage(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var mu sync.Mutex
	var secondReq runtime.RunRequest

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-conv-42", Model: "gemini-4-neon"})
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "先读文件"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "agy-step-1", ToolName: "read_file", ToolInput: `{"path":"a.go"}`})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "agy-step-1", ToolName: "read_file", ToolOutput: "package main", ToolStatus: "ok"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "前半段分析已完成"})
			emit(runtime.Event{Kind: runtime.EventUsage, Model: "gemini-4-neon", InputTokens: 1000, OutputTokens: 200, CostUSD: 0.01})
			emit(runtime.Event{Kind: runtime.EventError, Err: "transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found."})
			return
		}
		mu.Lock()
		secondReq = req
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "接着收尾"})
		// Intentionally reuse the same ToolUseID to verify attempt-scoped de-duplication.
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "agy-step-1", ToolName: "edit_file", ToolInput: `{"path":"a.go"}`})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "agy-step-1", ToolName: "edit_file", ToolOutput: "updated", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "后半段修改已落盘"})
		emit(runtime.Event{Kind: runtime.EventUsage, Model: "gemini-4-neon", InputTokens: 500, OutputTokens: 150, CostUSD: 0.005})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "中途404自动续跑"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 改一下 a.go"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	req2 := secondReq
	mu.Unlock()
	if req2.SessionID != "agy-conv-42" {
		t.Fatalf("expected mid-turn retry to resume agy-conv-42, got %q", req2.SessionID)
	}
	if !strings.Contains(req2.Prompt, "系统自动恢复") {
		t.Fatalf("expected continuation prompt, got: %s", req2.Prompt)
	}

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete {
		t.Fatalf("expected StatusComplete, got %q (err=%q)", last.Status, last.ErrorText)
	}
	if !strings.Contains(last.Content, "前半段分析已完成\n\n后半段修改已落盘") {
		t.Fatalf("expected cleanly joined mid-turn content, got: %q", last.Content)
	}
	if last.Usage == nil || last.Usage.InputTokens != 1500 || last.Usage.OutputTokens != 350 {
		t.Fatalf("expected accumulated usage across retries (1500/350), got %+v", last.Usage)
	}

	// Verify tool IDs from attempt 1 and attempt 2 did not collide.
	seenToolIDs := map[string]int{}
	for _, ev := range last.ToolEvents {
		if ev.Type == "tool_use" && ev.ToolName != "自动重试" {
			seenToolIDs[ev.ID]++
		}
	}
	if len(seenToolIDs) != 2 {
		t.Fatalf("expected 2 distinct tool_use IDs across attempts, got %+v", seenToolIDs)
	}
}

func TestTransientErrorMidTurnWithoutSessionIDDoesNotDuplicate(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "shell", ToolInput: "rm -rf build"})
		emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "shell", ToolOutput: "ok", ToolStatus: "ok"})
		emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "无SessionID不盲重试"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 跑个脚本"})
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 attempt without SessionID after tool execution, got %d", got)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected TopicError, got %+v", tpAfter)
	}
}

func TestTransientErrorBoundedExhaustionSurfacesErrorAndPreservesSession(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-conv-99"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "step-1", ToolName: "read_file", ToolInput: "main.go"})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "step-1", ToolName: "read_file", ToolOutput: "ok", ToolStatus: "ok"})
		}
		emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "有界重试耗尽"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 帮我看一下"})
	eng.Wait()

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected bounded 3 total attempts (1 initial + 2 retries), got %d", got)
	}

	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected TopicError after exhausting retries, got %+v", tpAfter)
	}
	if !strings.Contains(tpAfter.StatusNote, "已重试 2 次") {
		t.Fatalf("expected retry count in StatusNote, got %q", tpAfter.StatusNote)
	}

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusError || !strings.Contains(last.ErrorText, "已自动重试 2 次仍失败") {
		t.Fatalf("expected formatted exhaustion error, got status=%q err=%q", last.Status, last.ErrorText)
	}

	// Session ID must be preserved so user follow-up ("继续") can resume prior tool work.
	sess, _ := st.GetAgentSession(ctx, tp.ID, "claude")
	if sess.CLISessionID != "agy-conv-99" {
		t.Fatalf("expected session agy-conv-99 to be preserved after mid-turn error, got %+v", sess)
	}
}

func TestFatalErrorDoesNotRetry(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventError, Err: "You are not logged into Antigravity."})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "鉴权错误不重试"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试"})
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected fatal auth error not to retry, got %d calls", got)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if !strings.Contains(last.ErrorText, "登录或鉴权失效") {
		t.Fatalf("expected human hint in errorText, got %q", last.ErrorText)
	}
}

func TestAgyConversationIDNotFoundRebuildsFullHistory(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var mu sync.Mutex
	var rebuiltPrompt string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		switch n {
		case 1:
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-old-id"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "首轮 AGY 结论"})
		case 2:
			// Exact error string produced by `agy --resume <missing>`
			emit(runtime.Event{Kind: runtime.EventError, Err: `conversation "agy-old-id" not found`})
		case 3:
			mu.Lock()
			rebuiltPrompt = req.Prompt
			mu.Unlock()
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-new-id"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "重建会话后继续回答"})
		}
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "AGY会话丢失自动重建"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第一问"})
	eng.Wait()
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 第二问"})
	eng.Wait()

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected 3 calls (init + stale resume + fresh rebuild), got %d", got)
	}
	mu.Lock()
	gotPrompt := rebuiltPrompt
	mu.Unlock()
	if !strings.Contains(gotPrompt, "首轮 AGY 结论") {
		t.Fatalf("expected rebuilt full history prompt, got:\n%s", gotPrompt)
	}
	sess, _ := st.GetAgentSession(ctx, tp.ID, "claude")
	if sess.CLISessionID != "agy-new-id" {
		t.Fatalf("expected updated session agy-new-id, got %+v", sess)
	}
}

func TestCancelDuringTransientBackoffStopsImmediately(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	enteredBackoff := make(chan struct{})

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
		go func() {
			time.Sleep(20 * time.Millisecond)
			select {
			case enteredBackoff <- struct{}{}:
			default:
			}
		}()
	})
	eng.SetTransientRetryDelays([]time.Duration{10 * time.Second})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "退避等待期间取消"}, nil)

	start := time.Now()
	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试取消"})
	<-enteredBackoff
	eng.Cancel(tp.ID, "")
	eng.Wait()

	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("expected immediate cancellation during backoff, took %v", elapsed)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected no second attempt after cancel, got %d", got)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusInterrupted {
		t.Fatalf("expected StatusInterrupted, got %q", last.Status)
	}
}

func TestSyncRunErrTransientRetriesOnce(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.BeforeRun = func(req runtime.RunRequest) error {
		if calls.Add(1) == 1 {
			return errors.New("Post https://daily-cloudcode-pa.googleapis.com: net/http: TLS handshake timeout")
		}
		return nil
	}
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "启动重试成功"})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond})

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "同步启动瞬时重试"}, nil)

	_, _ = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 测试"})
	eng.Wait()

	if calls.Load() != 2 {
		t.Fatalf("expected 2 attempts on sync transient error, got %d", calls.Load())
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "启动重试成功") {
		t.Fatalf("expected recovery after sync transient error, got %+v", last)
	}
}

func TestAuthErrorPublishesEventAndRetryAgent(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventError, Err: "Not signed in. Run grok login."})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "登录后正常回复"})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{ID: "grok", Name: "Grok", DisplayName: "Grok", Adapter: "mock", Available: true}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "登录引导测试"}, nil)

	ch, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	_, err = eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Grok 你好"})
	if err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	var sawAuthEvent bool
	drain := true
	for drain {
		select {
		case ev := <-ch:
			if ev.Type == "auth_required" {
				sawAuthEvent = true
			}
		default:
			drain = false
		}
	}
	if !sawAuthEvent {
		t.Fatalf("expected auth_required SSE event on auth error")
	}

	if err := eng.RetryAgent(ctx, tp.ID, "grok"); err != nil {
		t.Fatalf("RetryAgent failed: %v", err)
	}
	eng.Wait()

	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	var humanCount int
	for _, m := range msgs {
		if m.SenderType == store.SenderUser {
			humanCount++
		}
	}
	if humanCount != 1 {
		t.Fatalf("RetryAgent should not inject synthetic human messages, got %d", humanCount)
	}
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "登录后正常回复") {
		t.Fatalf("expected successful reply after RetryAgent, got %+v", last)
	}
}

func TestRetryAgentRejectsArchivedTopicAndWorksAfterUnarchive(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var calls atomic.Int32
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("reply #%d", n)})
	}

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "grok",
		Name:        "Grok",
		DisplayName: "Grok",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "归档重试校验"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@Grok 第一轮"}); err != nil {
		t.Fatalf("PostUserMessage: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 agent call after initial message, got %d", got)
	}

	if _, err := eng.ArchiveTopic(ctx, tp.ID); err != nil {
		t.Fatalf("ArchiveTopic: %v", err)
	}

	// Archived topic must reject RetryAgent without dispatching or adding messages.
	retryErr := eng.RetryAgent(ctx, tp.ID, "grok")
	if retryErr == nil || !strings.Contains(retryErr.Error(), "已归档") {
		t.Fatalf("expected archived error from RetryAgent, got %v", retryErr)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("archived RetryAgent must not run agent, got %d calls", got)
	}
	msgs, err := st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("archived RetryAgent must not create messages, got %d", len(msgs))
	}
	afterArchivedRetry, err := st.GetTopic(ctx, tp.ID)
	if err != nil {
		t.Fatalf("GetTopic: %v", err)
	}
	if !afterArchivedRetry.Archived {
		t.Fatalf("topic should stay archived after rejected RetryAgent")
	}

	// Missing topic returns store.ErrNotFound; unknown agent does not.
	if err := eng.RetryAgent(ctx, "nonexistent-topic", "grok"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected store.ErrNotFound for missing topic, got %v", err)
	}

	// Unarchive and verify RetryAgent succeeds normally.
	if _, err := eng.UnarchiveTopic(ctx, tp.ID); err != nil {
		t.Fatalf("UnarchiveTopic: %v", err)
	}
	if err := eng.RetryAgent(ctx, tp.ID, "missing-agent"); err == nil || errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected non-ErrNotFound validation error for unknown agent, got %v", err)
	}
	if err := eng.RetryAgent(ctx, tp.ID, "grok"); err != nil {
		t.Fatalf("RetryAgent after unarchive failed: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 agent calls after unarchived RetryAgent, got %d", got)
	}
	msgs, err = st.ListMessages(ctx, tp.ID, 0)
	if err != nil {
		t.Fatalf("ListMessages after retry: %v", err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages after unarchived retry, got %d", len(msgs))
	}
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "reply #2") {
		t.Fatalf("unexpected reply after unarchived retry: %+v", last)
	}
}

func TestEmptyReplyAfterThinkingAndToolsAutoContinues(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var mu sync.Mutex
	var secondReq runtime.RunRequest

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-empty-1", Model: "gemini-4-neon"})
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "已完成代码检查，准备回答"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "run_command", ToolInput: `{"cmd":"grep"}`})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "run_command", ToolOutput: "ok", ToolStatus: "ok"})
			// Reproduce model finishing cleanly with a lone newline and zero prose.
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "\n"})
			emit(runtime.Event{Kind: runtime.EventUsage, Model: "gemini-4-neon", InputTokens: 2000, OutputTokens: 2300, ReasoningTokens: 2297})
			return
		}
		mu.Lock()
		secondReq = req
		mu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "这是补全后的完整结论。"})
		emit(runtime.Event{Kind: runtime.EventUsage, Model: "gemini-4-neon", InputTokens: 300, OutputTokens: 120})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "空回复自动续跑"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 解释这几个安全边界"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts (initial empty + 1 auto-continue), got %d", got)
	}
	mu.Lock()
	req2 := secondReq
	mu.Unlock()
	if req2.SessionID != "agy-empty-1" {
		t.Fatalf("expected retry to resume agy-empty-1, got %q", req2.SessionID)
	}
	if !strings.Contains(req2.Prompt, "未输出任何回复正文") {
		t.Fatalf("expected empty-reply continuation prompt, got: %s", req2.Prompt)
	}

	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicIdle {
		t.Fatalf("expected TopicIdle after recovery, got %+v", tpAfter)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.ErrorText != "" {
		t.Fatalf("expected StatusComplete with no error, got status=%q err=%q", last.Status, last.ErrorText)
	}
	if last.Content != "这是补全后的完整结论。" {
		t.Fatalf("expected whitespace-only prefix cleared and clean content, got %q", last.Content)
	}
	var sawRecoveryStep bool
	for _, ev := range last.ToolEvents {
		if ev.ToolName == "空回复自动续跑" && ev.Type == "tool_result" && ev.Status == "ok" {
			sawRecoveryStep = true
		}
	}
	if !sawRecoveryStep {
		t.Fatalf("expected visible empty-reply recovery step, got %+v", last.ToolEvents)
	}
}

func TestEmptyReplyExhaustedSurfacesErrorAndPreservesSession(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		if n == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-empty-2", Model: "gemini-4-neon"})
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "思考完但没输出"})
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "\n"})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "连续空回复冒泡报错"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 分析一下"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected bounded 2 attempts (1 initial + 1 empty retry), got %d", got)
	}
	tpAfter, _ := st.GetTopic(ctx, tp.ID)
	if tpAfter.Status != store.TopicError {
		t.Fatalf("expected TopicError instead of silent idle, got %+v", tpAfter)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusError {
		t.Fatalf("expected StatusError, got %q", last.Status)
	}
	if last.Content != "" {
		t.Fatalf("expected stray newline cleared from content, got %q", last.Content)
	}
	if !strings.Contains(last.ErrorText, "已自动重试 1 次仍失败") {
		t.Fatalf("expected retry count in ErrorText, got %q", last.ErrorText)
	}
	sess, _ := st.GetAgentSession(ctx, tp.ID, "claude")
	if sess.CLISessionID != "agy-empty-2" {
		t.Fatalf("expected session agy-empty-2 preserved for manual continue, got %+v", sess)
	}
}

func TestEmptyReplyWithExplicitSideEffectDoesNotRetry(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var engRef *Engine
	var topicID string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-side-effect"})
		// Agent explicitly triggers `clowder ping` without prose output.
		if _, err := engRef.PingHuman(ctx, PingHumanInput{
			TopicID:     topicID,
			FromAgentID: "claude",
			Reason:      "请确认方案 A 或 B",
		}); err != nil {
			emit(runtime.Event{Kind: runtime.EventError, Err: err.Error()})
		}
	})
	engRef = eng

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "纯动作不误判空回复"}, nil)
	topicID = tp.ID

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 决定一下"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 attempt when side-effect ping occurred, got %d", got)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.PingReason != "请确认方案 A 或 B" {
		t.Fatalf("expected clean StatusComplete with pingReason, got status=%q ping=%q err=%q", last.Status, last.PingReason, last.ErrorText)
	}
}

func TestEmptyReplyStatelessWhitespaceRetriesFresh(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var mu sync.Mutex
	var prompts []string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		n := calls.Add(1)
		mu.Lock()
		prompts = append(prompts, req.Prompt)
		mu.Unlock()
		if n == 1 {
			// Stateless CLI emits only whitespace with zero tools/thinking and no SessionID.
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "  \n"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "无会话重试成功"})
	})

	ctx := context.Background()
	tp, _ := st.CreateTopic(ctx, store.Topic{Title: "无会话空白重试"}, nil)

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude 你好"}); err != nil {
		t.Fatalf("post: %v", err)
	}
	eng.Wait()

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	p0, p1 := prompts[0], prompts[1]
	mu.Unlock()
	if p0 != p1 {
		t.Fatalf("expected stateless fresh retry to preserve original prompt, got:\n1: %s\n2: %s", p0, p1)
	}
	msgs, _ := st.ListMessages(ctx, tp.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.Content != "无会话重试成功" {
		t.Fatalf("expected clean reply, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}

func TestClassifyRuntimeErrorSilentStopKinds(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		errText   string
		wantKind  RuntimeErrorKind
		retryable bool
	}{
		{"acp max_tokens", "模型输出达到单次上限被截断 (stopReason=max_tokens)", ErrorKindTransient, true},
		{"pi length", "模型输出达到单次上限被截断 (stopReason=length)", ErrorKindTransient, true},
		{"acp max_turn_requests", "回合达到最大请求步数上限 (stopReason=max_turn_requests)", ErrorKindTransient, true},
		{"codex incomplete", "codex 回合未正常完成 (status=incomplete)", ErrorKindTransient, true},
		{"acp cancelled", "上游意外取消了本次回合 (stopReason=cancelled)", ErrorKindTransient, true},
		{"codex interrupted", "codex 回合未正常完成 (status=interrupted)", ErrorKindTransient, true},
		{"claude premature exit", "claude 进程未返回结果事件即提前退出", ErrorKindTransient, true},
		{"pi premature exit", "Pi 进程未返回回合结束信号即提前退出", ErrorKindTransient, true},
		{"acp refusal fatal", "模型拒绝响应 (stopReason=refusal)", ErrorKindPermission, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyRuntimeError(nil, tc.errText)
			if got.Kind != tc.wantKind || got.Retryable != tc.retryable {
				t.Fatalf("ClassifyRuntimeError(%q) = %+v, want kind=%q retryable=%v", tc.errText, got, tc.wantKind, tc.retryable)
			}
		})
	}
}

func TestModelSwitchFailureIsNotAuthFailure(t *testing.T) {
	t.Parallel()
	if got := ClassifyRuntimeError(nil, "model switch failed: invalid API key"); got.Kind != ErrorKindInvalidModel {
		t.Fatal(got)
	}
}

func TestJitterRateLimitDelayBounds(t *testing.T) {
	t.Parallel()
	if got := jitterRateLimitDelay(50 * time.Millisecond); got != 50*time.Millisecond {
		t.Fatalf("short test delay must remain deterministic, got %v", got)
	}
	for _, base := range []time.Duration{2 * time.Second, 5 * time.Second, 10 * time.Second} {
		maxExtra := base / 2
		if maxExtra > 2*time.Second {
			maxExtra = 2 * time.Second
		}
		for i := 0; i < 32; i++ {
			got := jitterRateLimitDelay(base)
			if got < base || got > base+maxExtra {
				t.Fatalf("jitterRateLimitDelay(%v) = %v, want within [%v, %v]", base, got, base, base+maxExtra)
			}
		}
	}
}

func TestConcurrentSameAccountAmbiguousQuotaRetriesAndRecovers(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "concurrent-quota.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	parentTP, err := st.CreateTopic(ctx, store.Topic{Title: "主话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	childTP, err := st.CreateTopic(ctx, store.Topic{Title: "子话题", SourceTopicID: parentTP.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}

	parentRunning := make(chan struct{})
	releaseParent := make(chan struct{})
	var childAttempts atomic.Int32
	var quotaNotified atomic.Int32

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			topicID := req.Env["CLOWDER_TOPIC_ID"]
			if topicID == parentTP.ID {
				close(parentRunning)
				select {
				case <-releaseParent:
				case <-runCtx.Done():
					return
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "主话题完成"})
				emit(runtime.Event{Kind: runtime.EventDone})
				return
			}
			// Child topic hits an ambiguous "quota exceeded" while parent is active on the same account.
			n := childAttempts.Add(1)
			if n == 1 {
				emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded"})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子话题错峰重试成功"})
			emit(runtime.Event{Kind: runtime.EventDone})
		},
	})

	eng := New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:19999", "clowder", "")
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 10 * time.Millisecond})
	eng.SetQuotaExhaustedObserver(func(_ store.Agent, _ string) {
		quotaNotified.Add(1)
	})

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: parentTP.ID, Content: "@Worker 先跑着"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-parentRunning:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for parent turn to start")
	}

	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: childTP.ID, Content: "@Worker 处理子任务"}); err != nil {
		close(releaseParent)
		t.Fatal(err)
	}

	// Wait until child retries and finishes while parent is still holding the same account.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, childTP.ID, 0)
		if len(msgs) > 0 && msgs[len(msgs)-1].SenderType == store.SenderAgent && msgs[len(msgs)-1].Status == store.StatusComplete {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	close(releaseParent)
	eng.Wait()

	if got := childAttempts.Load(); got != 2 {
		t.Fatalf("expected child topic to retry once on concurrent ambiguous quota clash, got %d attempts", got)
	}
	if got := quotaNotified.Load(); got != 0 {
		t.Fatalf("expected successful concurrent retry not to mark agent quota exhausted, got %d notifications", got)
	}
	msgs, _ := st.ListMessages(ctx, childTP.ID, 0)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.Content != "子话题错峰重试成功" {
		t.Fatalf("expected child topic recovery, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}

func TestStandaloneAndUnmistakableQuotaDoNotRetry(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "standalone-quota.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true,
	}); err != nil {
		t.Fatal(err)
	}
	tp1, _ := st.CreateTopic(ctx, store.Topic{Title: "单话题硬报错"}, nil)
	tp2, _ := st.CreateTopic(ctx, store.Topic{Title: "并发硬欠费主话题"}, nil)
	tp3, _ := st.CreateTopic(ctx, store.Topic{Title: "并发硬欠费子话题"}, nil)

	var standaloneAttempts atomic.Int32
	var hardBillingAttempts atomic.Int32
	var quotaNotified atomic.Int32
	tp2Running := make(chan struct{})
	releaseTP2 := make(chan struct{})

	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", &runtime.MockRunner{
		Handler: func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
			switch req.Env["CLOWDER_TOPIC_ID"] {
			case tp1.ID:
				standaloneAttempts.Add(1)
				emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded"})
			case tp2.ID:
				close(tp2Running)
				select {
				case <-releaseTP2:
				case <-runCtx.Done():
				}
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
				emit(runtime.Event{Kind: runtime.EventDone})
			case tp3.ID:
				hardBillingAttempts.Add(1)
				emit(runtime.Event{Kind: runtime.EventError, Err: "Individual quota reached. Resets in 12h."})
			}
		},
	})

	eng := New(st, reg)
	eng.SetCLIEnv("http://127.0.0.1:19999", "clowder", "")
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 10 * time.Millisecond})
	eng.SetQuotaExhaustedObserver(func(_ store.Agent, _ string) {
		quotaNotified.Add(1)
	})

	// 1. Standalone ambiguous "quota exceeded" (no concurrent peer) must NOT retry.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp1.ID, Content: "@Worker 测试"}); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if got := standaloneAttempts.Load(); got != 1 {
		t.Fatalf("expected standalone quota error not to retry, got %d attempts", got)
	}

	// 2. Even with a concurrent peer, unmistakable plan-reset quota must NOT retry.
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp2.ID, Content: "@Worker 占坑"}); err != nil {
		t.Fatal(err)
	}
	<-tp2Running
	if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp3.ID, Content: "@Worker 触发硬限"}); err != nil {
		close(releaseTP2)
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp3.ID, 0)
		if len(msgs) > 0 && msgs[len(msgs)-1].SenderType == store.SenderAgent && msgs[len(msgs)-1].Status == store.StatusError {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	close(releaseTP2)
	eng.Wait()

	if got := hardBillingAttempts.Load(); got != 1 {
		t.Fatalf("expected unmistakable quota error not to retry even under concurrency, got %d attempts", got)
	}
	if got := quotaNotified.Load(); got != 2 {
		t.Fatalf("expected both hard failures to notify quota exhausted observer, got %d", got)
	}
}

const overflowSample = "[400001] Input tokens (732581) plus max_tokens (382738) total 1115319, which exceeds the model context limit 1048576. Please shorten the input messages or reduce max_tokens. (HTTP 400, invalid_request_error)"

func TestContextOverflowClassification(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{
		"Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
		"This model's maximum context length is 65536 tokens. However, you requested 70000 tokens.",
		overflowSample, "failed to resume: " + overflowSample, "context_window_exceeded", "context window exceeded", "exceeds the context window", "exceeds maximum context length", "exceeds the model's maximum context length", "prompt is too long", "input is too long", "input length and max_tokens exceed context limit",
	} {
		c := ClassifyRuntimeError(nil, raw)
		if c.Kind != ErrorKindContextOverflow || c.Retryable || c.SessionExpired || !isEndlessFatalStatusNote(formatTopicErrorNote("Flash", "stream", c, raw, 0)) {
			t.Errorf("%s: %+v", raw, c)
		}
	}
	for _, raw := range []string{"context window size: 1000000", "[400001]", "max_tokens", "model context limit", "configured context window size is 128000"} {
		if ClassifyRuntimeError(nil, raw).Kind == ErrorKindContextOverflow {
			t.Error(raw)
		}
	}
}

func TestContextOverflowRecovery(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name               string
		fresh, start, tool bool
		secondErr          string
		wantCalls          int32
		wantSession        string
	}{
		{name: "start", start: true, wantCalls: 2, wantSession: "new"},
		{name: "stream", wantCalls: 2, wantSession: "new"},
		{name: "tool", tool: true, wantCalls: 1},
		{name: "fresh", fresh: true, wantCalls: 1},
		{name: "again", secondErr: overflowSample, wantCalls: 2},
		{name: "other", secondErr: "invalid API key", wantCalls: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			var runs atomic.Int32
			eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				if runs.Load() == 1 {
					emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "oversized"})
					if tc.tool {
						emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "write", ToolName: "write"})
					}
					emit(runtime.Event{Kind: runtime.EventError, Err: overflowSample})
					return
				}
				if tc.secondErr != "" {
					emit(runtime.Event{Kind: runtime.EventError, Err: tc.secondErr})
					return
				}
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "new"})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done"})
			})
			runner, _ := eng.runners.Get("mock")
			runner.(*runtime.MockRunner).BeforeRun = func(req runtime.RunRequest) error {
				n := runs.Add(1)
				if (req.SessionID != "") != (n == 1 && !tc.fresh) {
					t.Errorf("run %d: session %q", n, req.SessionID)
				}
				if n == 1 && tc.start {
					return errors.New(overflowSample)
				}
				return nil
			}
			tp, _ := st.CreateTopic(ctx, store.Topic{Title: "overflow"}, nil)
			other, _ := st.CreateTopic(ctx, store.Topic{Title: "other"}, nil)
			for _, pair := range [][2]string{{tp.ID, "codex"}, {other.ID, "claude"}, {tp.ID, "claude"}} {
				if tc.fresh && pair == [2]string{tp.ID, "claude"} {
					continue
				}
				if err := st.UpsertAgentSession(ctx, store.AgentSession{TopicID: pair[0], AgentID: pair[1], CLISessionID: "old"}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude continue"}); err != nil {
				t.Fatal(err)
			}
			eng.Wait()
			if runs.Load() != tc.wantCalls {
				t.Errorf("runs %d", runs.Load())
			}
			for _, p := range [][3]string{{tp.ID, "claude", tc.wantSession}, {tp.ID, "codex", "old"}, {other.ID, "claude", "old"}} {
				got, err := st.GetAgentSession(ctx, p[0], p[1])
				if err != nil || got.CLISessionID != p[2] {
					t.Errorf("%v: %+v %v", p, got, err)
				}
			}
			msgs, err := st.ListMessages(ctx, tp.ID, 0)
			if err != nil || len(msgs) < 2 {
				t.Fatal(err)
			}
			want := store.StatusError
			if tc.wantSession != "" {
				want = store.StatusComplete
			}
			if last := msgs[len(msgs)-1]; last.Status != want {
				t.Errorf("status %s, want %s", last.Status, want)
			}
		})
	}
}
