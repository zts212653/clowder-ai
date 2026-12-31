package engine

import (
	"context"
	"errors"
	"fmt"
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
	nodeTLSWarn := "(node:50676) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification."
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
		{name: "DSH transport", errText: "DeepSeek Messages transport failed", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "DSH permanent error", errText: "DeepSeek Messages transport failed: permission denied", wantKind: ErrorKindPermission},
		{name: "ECONNRESET", errText: "ECONNRESET", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "quota exceeded", errText: "quota exceeded: stream closed before response.completed", wantKind: ErrorKindQuotaExhausted},
		{name: "permission denied", errText: "permission denied: stream ended before message_stop", wantKind: ErrorKindPermission},
		{name: "maximum context length exceeded", errText: "maximum context length exceeded: Google interaction ended with status failed", wantKind: ErrorKindContextOverflow},
		{name: "agy transient 404 requested entity not found", errText: `⚠ NOT_FOUND (code 404): Requested entity was not found.`, wantKind: ErrorKindTransient, wantRetryable: true},
		{
			name:          "agy full transport 404 log line",
			errText:       `agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{name: "tls handshake timeout", errText: `Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": net/http: TLS handshake timeout`, wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "oauth eof", errText: `Post "https://oauth2.googleapis.com/token": EOF`, wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "http 503 service unavailable", errText: `upstream returned HTTP 503: service unavailable`, wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "anthropic overloaded rate limit", errText: `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "transient 429 rate limit", errText: `HTTP 429 Too Many Requests: please try again later`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "hard quota exhaustion with 429 must not retry", errText: `HTTP 429: insufficient_quota - You exceeded your current quota, please check your plan and billing details.`, wantKind: ErrorKindQuotaExhausted},
		{name: "agy conversation id not found is session expired", errText: `conversation "d3c7567a-28be-42da-b002-694b5a4b8675" not found`, wantKind: ErrorKindSessionExpired, wantSessExpire: true},
		{name: "wrapped ErrSessionExpired", err: fmt.Errorf("%w: codex thread/resume failed", runtime.ErrSessionExpired), wantKind: ErrorKindSessionExpired, wantSessExpire: true},
		{name: "codex no rollout found is session expired", errText: `no rollout found for thread id 01999999-9999-7999-9999-999999999999`, wantKind: ErrorKindSessionExpired, wantSessExpire: true},
		{name: "codex resume deadline exceeded is transient not expired", err: fmt.Errorf("codex thread/resume sess-1: %w", context.DeadlineExceeded), wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "codex resume abrupt exit ErrSteerClosed is transient not expired", err: fmt.Errorf("codex thread/resume sess-1: %w", runtime.ErrSteerClosed), wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "failed to read session with HTTP 503 is transient not expired", errText: `failed to read session: HTTP 503 Service Unavailable`, wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "failed to resume with fetch failed is transient not expired", errText: `failed to resume: fetch failed`, wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "failed to load session with invalid api key is auth not expired", errText: `failed to load session: invalid api key`, wantKind: ErrorKindAuth},
		{name: "failed to load session with config error is unknown not expired", errText: `failed to load session: failed to load configuration: missing mcp`, wantKind: ErrorKindUnknown},
		{name: "failed to load session with db locked is unknown not expired", errText: `failed to load session: database is locked`, wantKind: ErrorKindUnknown},
		{name: "session id does not exist", errText: `session 'sess-123' does not exist`, wantKind: ErrorKindSessionExpired, wantSessExpire: true},
		{name: "agy invalid model must not retry", errText: `invalid model selection (--model "bad"): model bad is not recognized as a known model`, wantKind: ErrorKindInvalidModel},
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
			name:          "agy FetchAvailableModels empty model catalog without stderr is transient",
			errText:       `acp model catalog: FetchAvailableModels failed: empty model catalog`,
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:     "agy FetchAvailableModels empty model catalog with auth stderr stays fatal auth",
			errText:  `acp model catalog: You are not logged into Antigravity.: FetchAvailableModels failed: empty model catalog`,
			wantKind: ErrorKindAuth,
		},
		{
			name:     "agy FetchAvailableModels not logged in cascading into unknown model key stays fatal auth",
			errText:  `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: error getting token source: You are not logged into Antigravity.`,
			wantKind: ErrorKindAuth,
		},
		{
			name:     "agy FetchAvailableModels HTTP 401 cascading into unknown model key stays fatal auth",
			errText:  `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found: 2026/12/19 16:49:46 FetchAvailableModels failed: failed to get load code assist response: HTTP 401 Unauthorized`,
			wantKind: ErrorKindAuth,
		},
		{
			name:     "agy unknown model key without FetchAvailableModels failed stays fatal invalid model",
			errText:  `failed to construct executor: unknown model key MODEL_PLACEHOLDER_M999: model not found`,
			wantKind: ErrorKindInvalidModel,
		},
		{
			name:     "context overflow with stale FetchAvailableModels failed in stderr stays fatal context overflow",
			errText:  `context_length_exceeded: maximum context length exceeded: 2026/12/19 16:49:46 FetchAvailableModels failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`,
			wantKind: ErrorKindContextOverflow,
		},
		{name: "gemini model not found must not retry", errText: `models/gemini-bad is not found for API version v1beta`, wantKind: ErrorKindInvalidModel},
		{name: "auth not logged in must not retry", errText: `error getting token source: You are not logged into Antigravity.`, wantKind: ErrorKindAuth},
		{name: "grok not signed in must not retry", errText: `Not signed in. To authenticate without a browser, run: grok login --device-code`, wantKind: ErrorKindAuth},
		{name: "cursor acp sign in intercept must not retry", errText: `Please sign in to continue`, wantKind: ErrorKindAuth},
		{name: "cursor acp upgrade plan intercept must not retry", errText: `Upgrade your plan to continue`, wantKind: ErrorKindQuotaExhausted},
		{name: "cursor acp payment method intercept must not retry", errText: `Add a payment method to continue`, wantKind: ErrorKindQuotaExhausted},
		{name: "cursor acp upgrade with concurrency wording remains fatal quota exhaustion", errText: `Upgrade your plan to continue (concurrent request)`, wantKind: ErrorKindQuotaExhausted},
		{name: "grok authentication required must not retry", errText: `Authentication required: no auth method id provided`, wantKind: ErrorKindAuth},
		{name: "devin revoked token must not retry", errText: `Logged in (via Devin). Invalid token, try logging out and logging in again.`, wantKind: ErrorKindAuth},
		{name: "agy pool quota exhausted must not retry", errText: `transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 12h.`, wantKind: ErrorKindQuotaExhausted},
		{name: "claude temporary usage page throttle is retryable rate limit", errText: `HTTP 429: Claude is temporarily limiting requests to the usage page (not your usage limit)`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "concurrency quota exceeded is retryable rate limit", errText: `HTTP 429: concurrency quota exceeded, please retry later`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "concurrent session limit is retryable rate limit", errText: `concurrent session limit reached for this account`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "rpm quota exceeded is retryable rate limit", errText: `RPM quota exceeded for model`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "chinese concurrency quota limit is retryable rate limit", errText: `触发并发配额限制，当前并发数超限`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "chinese per-minute request limit stays retryable rate limit", errText: `[Session Error] {"error":{"message":"请求过于频繁，已达到每分钟请求上限【40】"}}`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "chinese daily token limit with 429 is fatal quota exhaustion", errText: `[Session Error] {"error":{"message":"Token消耗过快，已达到每日Token上限【16亿】【429】","retry_after":-1}}`, wantKind: ErrorKindQuotaExhausted},
		{name: "chinese daily token limit with rate_limit_exceeded stays fatal quota exhaustion", errText: `{"error":{"code":"rate_limit_exceeded","message":"触发限流：已达到每日Token上限(TPD)"}}`, wantKind: ErrorKindQuotaExhausted},
		{name: "chinese hourly token limit (TPH) is fatal quota exhaustion", errText: `HTTP 429: 已达到每小时Token上限(TPH)`, wantKind: ErrorKindQuotaExhausted},
		{name: "english hourly token limit is fatal quota exhaustion", errText: `HTTP 429 rate_limit_exceeded: hourly token limit reached`, wantKind: ErrorKindQuotaExhausted},
		{name: "chinese daily token limit without 429 is fatal quota exhaustion", errText: `已达到当日Token上限，请明天再试`, wantKind: ErrorKindQuotaExhausted},
		{name: "english daily token limit is fatal quota exhaustion", errText: `HTTP 429: daily token limit reached for this model`, wantKind: ErrorKindQuotaExhausted},
		{name: "chinese quota exhausted is fatal quota exhaustion", errText: `当前模型额度已用尽`, wantKind: ErrorKindQuotaExhausted},
		{name: "rate_limit_exceeded with quota wording is retryable rate limit", errText: `rate_limit_exceeded: quota exceeded for requests per minute`, wantKind: ErrorKindRateLimit, wantRetryable: true},
		{name: "billing 402 with concurrency wording remains fatal quota exhaustion", errText: `HTTP 402 Payment Required: concurrent request rejected due to zero balance`, wantKind: ErrorKindQuotaExhausted},
		{name: "insufficient_quota with concurrency wording remains fatal quota exhaustion", errText: `insufficient_quota: concurrent billing limit hit`, wantKind: ErrorKindQuotaExhausted},
		{name: "cli missing must not retry", errText: `CLI "agy" not found in PATH: exec: "agy": executable file not found in $PATH`, wantKind: ErrorKindPermission},
		{name: "cursor workspace trust required is permission error", errText: `acp session/new: Invalid request: Workspace Trust Required: C:\Users\Administrator is not trusted. Run 'agent' in this folder interactively to decide, or start the ACP server with --trust, --yolo, or -f if you trust it.`, wantKind: ErrorKindPermission},
		{name: "folder not trusted is permission error", errText: `acp session/new: folder is not trusted`, wantKind: ErrorKindPermission},
		{name: "tls certificate not trusted must not misclassify as workspace trust", errText: `x509: certificate is not trusted`, wantKind: ErrorKindUnknown},
		{name: "unknown error must not retry", errText: `exit status 1: unexpected panic in local script`, wantKind: ErrorKindUnknown},
		{
			name: "node tls warning with EPIPE must classify as transient not auth",
			errText: strings.Join([]string{
				"active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683",
				nodeTLSWarn,
				"(Use `node --trace-warnings ...` to show where the warning was created)",
				"error: EPIPE: broken pipe, write",
				"    at emitError (node:events:50:13)",
			}, "\n"),
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{
			name:          "single-line node tls warning with EPIPE must classify as transient not auth",
			errText:       "active run can no longer accept steer: [ACP] Server started: http://127.0.0.1:59683 " + nodeTLSWarn + " error: EPIPE: broken pipe, write",
			wantKind:      ErrorKindTransient,
			wantRetryable: true,
		},
		{name: "node tls warning with generic crash must not classify as auth", errText: nodeTLSWarn + "\nexit status 1: worker exited unexpectedly", wantKind: ErrorKindUnknown},
		{name: "camelCase rejectUnauthorized option must not classify as auth", errText: "tls config rejectUnauthorized=false: connection reset by peer", wantKind: ErrorKindTransient, wantRetryable: true},
		{name: "node tls warning followed by real 401 unauthorized stays fatal auth", errText: nodeTLSWarn + "\nHTTP 401 Unauthorized: token expired", wantKind: ErrorKindAuth},
		{name: "standalone json unauthorized error stays fatal auth", errText: `{"error":"unauthorized","message":"access denied"}`, wantKind: ErrorKindAuth},
		{name: "standalone grpc unauthenticated stays fatal auth", errText: "rpc error: code = Unauthenticated desc = credentials expired", wantKind: ErrorKindAuth},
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
			if tc.name == "cursor workspace trust required is permission error" && (!strings.Contains(got.Summary, "信任") || !strings.Contains(got.Hint, "信任")) {
				t.Fatalf("workspace trust error must include readable trust summary/hint, got %+v", got)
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

	tp := mustTopicTitle(t, st, "瞬时404首轮重试")
	mustPostWait(t, eng, tp.ID, "@claude 检查一下架构")

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	p0, p1 := seenPrompts[0], seenPrompts[1]
	mu.Unlock()
	if p0 != p1 {
		t.Fatalf("expected pre-output retry to preserve original prompt, got:\n1: %s\n2: %s", p0, p1)
	}

	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status != store.TopicIdle {
		t.Fatalf("expected idle topic after transient recovery, got %+v", tpAfter)
	}
	msgs := mustMessages(t, st, tp.ID)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.ErrorText != "" || !strings.Contains(last.Content, "重试后成功返回结论") {
		t.Fatalf("unexpected final message: status=%q err=%q content=%q", last.Status, last.ErrorText, last.Content)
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
	if sess, _ := st.GetAgentSession(context.Background(), tp.ID, "claude"); sess.CLISessionID != "fresh-ok-sess" {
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

	tp := mustTopicTitle(t, st, "Pi 断流续跑")
	mustPostWait(t, eng, tp.ID, "@claude 检查文件")

	if len(resumed) != 1 {
		t.Fatalf("got %d continuations", len(resumed))
	}
	if req := <-resumed; req.SessionID != "pi-session" || !strings.Contains(req.Prompt, "系统自动恢复") {
		t.Fatalf("unexpected continuation: %q %q", req.SessionID, req.Prompt)
	}
	msgs := mustMessages(t, st, tp.ID)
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
		if calls.Add(1) == 1 {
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

	tp := mustTopicTitle(t, st, "中途404自动续跑")
	mustPostWait(t, eng, tp.ID, "@claude 改一下 a.go")

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	req2 := secondReq
	mu.Unlock()
	if req2.SessionID != "agy-conv-42" || !strings.Contains(req2.Prompt, "系统自动恢复") {
		t.Fatalf("unexpected mid-turn retry req: session=%q prompt=%s", req2.SessionID, req2.Prompt)
	}

	msgs := mustMessages(t, st, tp.ID)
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

	tp := mustTopicTitle(t, st, "无SessionID不盲重试")
	mustPostWait(t, eng, tp.ID, "@claude 跑个脚本")

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 attempt without SessionID after tool execution, got %d", got)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status != store.TopicError {
		t.Fatalf("expected TopicError, got %+v", tpAfter)
	}
}

func TestTransientErrorBoundedExhaustionSurfacesErrorAndPreservesSession(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-conv-99"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "step-1", ToolName: "read_file", ToolInput: "main.go"})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "step-1", ToolName: "read_file", ToolOutput: "ok", ToolStatus: "ok"})
		}
		emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
	})
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

	tp := mustTopicTitle(t, st, "有界重试耗尽")
	mustPostWait(t, eng, tp.ID, "@claude 帮我看一下")

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected bounded 3 total attempts (1 initial + 2 retries), got %d", got)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status != store.TopicError || !strings.Contains(tpAfter.StatusNote, "已重试 2 次") {
		t.Fatalf("unexpected topic state after exhaustion: %+v", tpAfter)
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusError || !strings.Contains(last.ErrorText, "已自动重试 2 次仍失败") {
		t.Fatalf("expected formatted exhaustion error, got status=%q err=%q", last.Status, last.ErrorText)
	}
	if sess, _ := st.GetAgentSession(context.Background(), tp.ID, "claude"); sess.CLISessionID != "agy-conv-99" {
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

	tp := mustTopicTitle(t, st, "鉴权错误不重试")
	mustPostWait(t, eng, tp.ID, "@claude 测试")

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected fatal auth error not to retry, got %d calls", got)
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; !strings.Contains(last.ErrorText, "登录或鉴权失效") {
		t.Fatalf("expected human hint in errorText, got %q", last.ErrorText)
	}
}

func TestAgyConversationIDNotFoundRebuildsFullHistory(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var mu sync.Mutex
	var rebuiltPrompt string

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch calls.Add(1) {
		case 1:
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-old-id"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "首轮 AGY 结论"})
		case 2:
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

	tp := mustTopicTitle(t, st, "AGY会话丢失自动重建")
	mustPostWait(t, eng, tp.ID, "@claude 第一问")
	mustPostWait(t, eng, tp.ID, "@claude 第二问")

	if got := calls.Load(); got != 3 {
		t.Fatalf("expected 3 calls (init + stale resume + fresh rebuild), got %d", got)
	}
	mu.Lock()
	gotPrompt := rebuiltPrompt
	mu.Unlock()
	if !strings.Contains(gotPrompt, "首轮 AGY 结论") {
		t.Fatalf("expected rebuilt full history prompt, got:\n%s", gotPrompt)
	}
	if sess, _ := st.GetAgentSession(context.Background(), tp.ID, "claude"); sess.CLISessionID != "agy-new-id" {
		t.Fatalf("expected updated session agy-new-id, got %+v", sess)
	}
}

func TestCancelDuringTransientBackoffStopsImmediately(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32

	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventError, Err: "NOT_FOUND (code 404): Requested entity was not found."})
	})
	eng.SetTransientRetryDelays([]time.Duration{10 * time.Second})

	tp := mustTopicTitle(t, st, "退避等待期间取消")
	evCh, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()
	mustPost(t, eng, tp.ID, "@claude 测试取消")
	waitSSE(t, evCh, 10*time.Second, func(ev SSEEvent) bool {
		return ev.Type == "tool_progress"
	}, "transient retry backoff countdown")
	start := time.Now()
	eng.Cancel(tp.ID, "")
	eng.Wait()

	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("expected immediate cancellation during backoff, took %v", elapsed)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected no second attempt after cancel, got %d", got)
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusInterrupted {
		t.Fatalf("expected StatusInterrupted, got %q", last.Status)
	}
}

func TestSyncRunErrTransientRetriesOnce(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "启动重试成功"})
	}, store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true})
	runner, _ := eng.runners.Get("mock")
	runner.(*runtime.MockRunner).BeforeRun = func(req runtime.RunRequest) error {
		if calls.Add(1) == 1 {
			return errors.New("Post https://daily-cloudcode-pa.googleapis.com: net/http: TLS handshake timeout")
		}
		return nil
	}
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond})

	tp := mustTopicTitle(t, st, "同步启动瞬时重试")
	mustPostWait(t, eng, tp.ID, "@claude 测试")

	if calls.Load() != 2 {
		t.Fatalf("expected 2 attempts on sync transient error, got %d", calls.Load())
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "启动重试成功") {
		t.Fatalf("expected recovery after sync transient error, got %+v", last)
	}
}

func TestAuthErrorPublishesEventAndRetryAgent(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventError, Err: "Not signed in. Run grok login."})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "登录后正常回复"})
	}, store.Agent{ID: "grok", Name: "Grok", DisplayName: "Grok", Adapter: "mock", Available: true})

	tp := mustTopicTitle(t, st, "登录引导测试")
	ch, unsub := eng.Broker().Subscribe(tp.ID)
	defer unsub()

	mustPostWait(t, eng, tp.ID, "@Grok 你好")

	sawAuthEvent := false
drain:
	for {
		select {
		case ev := <-ch:
			if ev.Type == "auth_required" {
				sawAuthEvent = true
			}
		default:
			break drain
		}
	}
	if !sawAuthEvent {
		t.Fatalf("expected auth_required SSE event on auth error")
	}

	if err := eng.RetryAgent(context.Background(), tp.ID, "grok"); err != nil {
		t.Fatalf("RetryAgent failed: %v", err)
	}
	eng.Wait()

	msgs := mustMessages(t, st, tp.ID)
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
	var calls atomic.Int32
	eng, st := setupTestEngineWithAgents(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: fmt.Sprintf("reply #%d", calls.Add(1))})
	}, store.Agent{ID: "grok", Name: "Grok", DisplayName: "Grok", Adapter: "mock", Available: true})

	ctx := context.Background()
	tp := mustTopicTitle(t, st, "归档重试校验")
	mustPostWait(t, eng, tp.ID, "@Grok 第一轮")

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 agent call after initial message, got %d", got)
	}
	if _, err := eng.ArchiveTopic(ctx, tp.ID); err != nil {
		t.Fatalf("ArchiveTopic: %v", err)
	}

	// Archived topic must reject RetryAgent without dispatching or adding messages.
	if retryErr := eng.RetryAgent(ctx, tp.ID, "grok"); retryErr == nil || !strings.Contains(retryErr.Error(), "已归档") {
		t.Fatalf("expected archived error from RetryAgent, got %v", retryErr)
	}
	eng.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("archived RetryAgent must not run agent, got %d calls", got)
	}
	if msgs := mustMessages(t, st, tp.ID); len(msgs) != 2 {
		t.Fatalf("archived RetryAgent must not create messages, got %d", len(msgs))
	}
	if after := mustGetTopic(t, st, tp.ID); !after.Archived {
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
	msgs := mustMessages(t, st, tp.ID)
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
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-empty-1", Model: "gemini-4-neon"})
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "已完成代码检查，准备回答"})
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "run_command", ToolInput: `{"cmd":"grep"}`})
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "run_command", ToolOutput: "ok", ToolStatus: "ok"})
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

	tp := mustTopicTitle(t, st, "空回复自动续跑")
	mustPostWait(t, eng, tp.ID, "@claude 解释这几个安全边界")

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts (initial empty + 1 auto-continue), got %d", got)
	}
	mu.Lock()
	req2 := secondReq
	mu.Unlock()
	if req2.SessionID != "agy-empty-1" || !strings.Contains(req2.Prompt, "未输出任何回复正文") {
		t.Fatalf("unexpected empty-reply retry req: session=%q prompt=%s", req2.SessionID, req2.Prompt)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status != store.TopicIdle {
		t.Fatalf("expected TopicIdle after recovery, got %+v", tpAfter)
	}
	msgs := mustMessages(t, st, tp.ID)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusComplete || last.ErrorText != "" || last.Content != "这是补全后的完整结论。" {
		t.Fatalf("unexpected final message: status=%q err=%q content=%q", last.Status, last.ErrorText, last.Content)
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
		if calls.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "agy-empty-2", Model: "gemini-4-neon"})
			emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "思考完但没输出"})
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "\n"})
	})

	tp := mustTopicTitle(t, st, "连续空回复冒泡报错")
	mustPostWait(t, eng, tp.ID, "@claude 分析一下")

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected bounded 2 attempts (1 initial + 1 empty retry), got %d", got)
	}
	if tpAfter := mustGetTopic(t, st, tp.ID); tpAfter.Status != store.TopicError {
		t.Fatalf("expected TopicError instead of silent idle, got %+v", tpAfter)
	}
	msgs := mustMessages(t, st, tp.ID)
	last := msgs[len(msgs)-1]
	if last.Status != store.StatusError || last.Content != "" || !strings.Contains(last.ErrorText, "已自动重试 1 次仍失败") {
		t.Fatalf("unexpected exhausted empty reply: status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
	if sess, _ := st.GetAgentSession(context.Background(), tp.ID, "claude"); sess.CLISessionID != "agy-empty-2" {
		t.Fatalf("expected session agy-empty-2 preserved for manual continue, got %+v", sess)
	}
}

func TestEmptyReplyWithExplicitSideEffectDoesNotRetry(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var topicID string

	eng, st := setupEngineWithSelf(t, func(eng *Engine, ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		calls.Add(1)
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-side-effect"})
		if _, err := eng.PingHuman(ctx, PingHumanInput{TopicID: topicID, FromAgentID: "claude", Reason: "请确认方案 A 或 B"}); err != nil {
			emit(runtime.Event{Kind: runtime.EventError, Err: err.Error()})
		}
	})

	tp := mustTopicTitle(t, st, "纯动作不误判空回复")
	topicID = tp.ID
	mustPostWait(t, eng, tp.ID, "@claude 决定一下")

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 attempt when side-effect ping occurred, got %d", got)
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || last.PingReason != "请确认方案 A 或 B" {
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
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "  \n"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "无会话重试成功"})
	})

	tp := mustTopicTitle(t, st, "无会话空白重试")
	mustPostWait(t, eng, tp.ID, "@claude 你好")

	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 attempts, got %d", got)
	}
	mu.Lock()
	p0, p1 := prompts[0], prompts[1]
	mu.Unlock()
	if p0 != p1 {
		t.Fatalf("expected stateless fresh retry to preserve original prompt, got:\n1: %s\n2: %s", p0, p1)
	}
	msgs := mustMessages(t, st, tp.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || last.Content != "无会话重试成功" {
		t.Fatalf("expected clean reply, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}

func TestResumedBrokenSessionRebuildsFreshAfterRepeatedPrematureExits(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name            string
		errText         string
		emitProgress    bool
		freshSucceeds   bool
		wantCalls       int32
		wantStatus      store.MessageStatus
		wantSessID      string
		wantRebuildStep bool
	}{
		{
			name:            "premature exit exhausts retries then rebuilds fresh session once",
			errText:         "ACP 子进程未返回回合结束信号即提前退出 (stream closed): upstream closed",
			freshSucceeds:   true,
			wantCalls:       4,
			wantStatus:      store.StatusComplete,
			wantSessID:      "sess-fresh",
			wantRebuildStep: true,
		},
		{
			name:            "fresh session failure after rebuild stops without looping",
			errText:         "ACP 子进程未返回回合结束信号即提前退出 (stream closed): upstream closed",
			freshSucceeds:   false,
			wantCalls:       4,
			wantStatus:      store.StatusError,
			wantSessID:      "",
			wantRebuildStep: true,
		},
		{
			name:            "generic 503 outage preserves existing session without rebuild",
			errText:         "HTTP 503 Service Unavailable",
			freshSucceeds:   true,
			wantCalls:       3,
			wantStatus:      store.StatusError,
			wantSessID:      "sess-broken",
			wantRebuildStep: false,
		},
		{
			name:            "mid-turn progress does not wipe resumed session",
			errText:         "ACP 子进程未返回回合结束信号即提前退出 (stream closed): upstream closed",
			emitProgress:    true,
			freshSucceeds:   true,
			wantCalls:       3,
			wantStatus:      store.StatusError,
			wantSessID:      "sess-broken",
			wantRebuildStep: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			var mu sync.Mutex
			var seenSessIDs []string

			eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				n := calls.Add(1)
				mu.Lock()
				seenSessIDs = append(seenSessIDs, req.SessionID)
				mu.Unlock()
				if req.SessionID == "" && tc.freshSucceeds {
					emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-fresh"})
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "新会话恢复成功"})
					return
				}
				if tc.emitProgress && n == 1 {
					emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
					emit(runtime.Event{Kind: runtime.EventThinkingDelta, Text: "分析中"})
				}
				emit(runtime.Event{Kind: runtime.EventError, Err: tc.errText})
			})
			eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 5 * time.Millisecond})

			tp := mustTopicTitle(t, st, tc.name)
			if err := st.UpsertAgentSession(context.Background(), store.AgentSession{
				TopicID:      tp.ID,
				AgentID:      "claude",
				CLISessionID: "sess-broken",
			}); err != nil {
				t.Fatal(err)
			}

			mustPostWait(t, eng, tp.ID, "@claude 继续")

			if got := calls.Load(); got != tc.wantCalls {
				t.Fatalf("expected %d attempts, got %d (sessions=%v)", tc.wantCalls, got, seenSessIDs)
			}
			msgs := mustMessages(t, st, tp.ID)
			last := msgs[len(msgs)-1]
			if last.Status != tc.wantStatus {
				t.Fatalf("expected status=%q, got %q (err=%q)", tc.wantStatus, last.Status, last.ErrorText)
			}
			var sawRebuild bool
			for _, ev := range last.ToolEvents {
				if ev.ToolName == "会话重建" {
					sawRebuild = true
					break
				}
			}
			if sawRebuild != tc.wantRebuildStep {
				t.Fatalf("rebuild step=%v, want %v (events=%+v)", sawRebuild, tc.wantRebuildStep, last.ToolEvents)
			}
			sess, err := st.GetAgentSession(context.Background(), tp.ID, "claude")
			if err != nil {
				t.Fatal(err)
			}
			if sess.CLISessionID != tc.wantSessID {
				t.Fatalf("persisted session=%q, want %q", sess.CLISessionID, tc.wantSessID)
			}
		})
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
		{"acp premature exit with info stderr", "ACP 子进程未返回回合结束信号即提前退出 (stream closed): [info] sessionId=sess-1, parts=1, blocks=0", ErrorKindTransient, true},
		{"acp premature exit with rate limit stderr", "ACP 子进程未返回回合结束信号即提前退出 (stream closed): HTTP 429 Too Many Requests", ErrorKindRateLimit, true},
		{"acp premature exit with auth stderr stays fatal", "ACP 子进程未返回回合结束信号即提前退出 (stream closed): HTTP 401 Unauthorized", ErrorKindAuth, false},
		{"acp premature exit with quota stderr stays fatal", "ACP 子进程未返回回合结束信号即提前退出 (stream closed): insufficient_quota", ErrorKindQuotaExhausted, false},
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
	parentRunning, releaseParent := make(chan struct{}), make(chan struct{})
	var childAttempts, quotaNotified atomic.Int32
	var parentID string

	eng, st := setupTestEngineWithAgents(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.Env["CLOWDER_TOPIC_ID"] == parentID {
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
		if childAttempts.Add(1) == 1 {
			emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded"})
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "子话题错峰重试成功"})
		emit(runtime.Event{Kind: runtime.EventDone})
	}, store.Agent{ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true})
	eng.SetCLIEnv("http://127.0.0.1:19999", "clowder", "")
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 10 * time.Millisecond})
	eng.SetQuotaExhaustedObserver(func(_ store.Agent, _ string) { quotaNotified.Add(1) })

	parentTP := mustTopicTitle(t, st, "主话题")
	parentID = parentTP.ID
	childTP := mustTopic(t, st, store.Topic{Title: "子话题", SourceTopicID: parentTP.ID})

	mustPost(t, eng, parentTP.ID, "@Worker 先跑着")
	waitSignal(t, parentRunning, "timed out waiting for parent turn to start")
	mustPost(t, eng, childTP.ID, "@Worker 处理子任务")

	waitUntil(t, 3*time.Second, func() bool {
		msgs, _ := st.ListMessages(context.Background(), childTP.ID, 0)
		return len(msgs) > 0 && msgs[len(msgs)-1].SenderType == store.SenderAgent && msgs[len(msgs)-1].Status == store.StatusComplete
	}, "child topic recovery")
	close(releaseParent)
	eng.Wait()

	if got := childAttempts.Load(); got != 2 {
		t.Fatalf("expected child topic to retry once on concurrent ambiguous quota clash, got %d attempts", got)
	}
	if got := quotaNotified.Load(); got != 0 {
		t.Fatalf("expected successful concurrent retry not to mark agent quota exhausted, got %d notifications", got)
	}
	msgs := mustMessages(t, st, childTP.ID)
	if last := msgs[len(msgs)-1]; last.Status != store.StatusComplete || last.Content != "子话题错峰重试成功" {
		t.Fatalf("expected child topic recovery, got status=%q content=%q err=%q", last.Status, last.Content, last.ErrorText)
	}
}

func TestStandaloneAndUnmistakableQuotaDoNotRetry(t *testing.T) {
	t.Parallel()
	var standaloneAttempts, hardBillingAttempts, quotaNotified atomic.Int32
	tp2Running, releaseTP2 := make(chan struct{}), make(chan struct{})
	var tp1ID, tp2ID, tp3ID string

	eng, st := setupTestEngineWithAgents(t, func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		switch req.Env["CLOWDER_TOPIC_ID"] {
		case tp1ID:
			standaloneAttempts.Add(1)
			emit(runtime.Event{Kind: runtime.EventError, Err: "quota exceeded"})
		case tp2ID:
			close(tp2Running)
			select {
			case <-releaseTP2:
			case <-runCtx.Done():
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			emit(runtime.Event{Kind: runtime.EventDone})
		case tp3ID:
			hardBillingAttempts.Add(1)
			emit(runtime.Event{Kind: runtime.EventError, Err: "Individual quota reached. Resets in 12h."})
		}
	}, store.Agent{ID: "worker", Name: "Worker", DisplayName: "Worker", Adapter: "mock", Available: true})
	eng.SetCLIEnv("http://127.0.0.1:19999", "clowder", "")
	eng.SetTransientRetryDelays([]time.Duration{5 * time.Millisecond, 10 * time.Millisecond})
	eng.SetQuotaExhaustedObserver(func(_ store.Agent, _ string) { quotaNotified.Add(1) })

	tp1 := mustTopicTitle(t, st, "单话题硬报错")
	tp2 := mustTopicTitle(t, st, "并发硬欠费主话题")
	tp3 := mustTopicTitle(t, st, "并发硬欠费子话题")
	tp1ID, tp2ID, tp3ID = tp1.ID, tp2.ID, tp3.ID

	// 1. Standalone ambiguous "quota exceeded" (no concurrent peer) must NOT retry.
	mustPostWait(t, eng, tp1.ID, "@Worker 测试")
	if got := standaloneAttempts.Load(); got != 1 {
		t.Fatalf("expected standalone quota error not to retry, got %d attempts", got)
	}

	// 2. Even with a concurrent peer, unmistakable plan-reset quota must NOT retry.
	mustPost(t, eng, tp2.ID, "@Worker 占坑")
	<-tp2Running
	mustPost(t, eng, tp3.ID, "@Worker 触发硬限")
	waitUntil(t, 3*time.Second, func() bool {
		msgs, _ := st.ListMessages(context.Background(), tp3.ID, 0)
		return len(msgs) > 0 && msgs[len(msgs)-1].SenderType == store.SenderAgent && msgs[len(msgs)-1].Status == store.StatusError
	}, "tp3 hard quota error")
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
			tp := mustTopicTitle(t, st, "overflow")
			other := mustTopicTitle(t, st, "other")
			for _, pair := range [][2]string{{tp.ID, "codex"}, {other.ID, "claude"}, {tp.ID, "claude"}} {
				if tc.fresh && pair == [2]string{tp.ID, "claude"} {
					continue
				}
				if err := st.UpsertAgentSession(ctx, store.AgentSession{TopicID: pair[0], AgentID: pair[1], CLISessionID: "old"}); err != nil {
					t.Fatal(err)
				}
			}
			mustPostWait(t, eng, tp.ID, "@claude continue")
			if runs.Load() != tc.wantCalls {
				t.Errorf("runs %d", runs.Load())
			}
			for _, p := range [][3]string{{tp.ID, "claude", tc.wantSession}, {tp.ID, "codex", "old"}, {other.ID, "claude", "old"}} {
				got, err := st.GetAgentSession(ctx, p[0], p[1])
				if err != nil || got.CLISessionID != p[2] {
					t.Errorf("%v: %+v %v", p, got, err)
				}
			}
			msgs := mustMessages(t, st, tp.ID)
			if len(msgs) < 2 {
				t.Fatalf("expected >= 2 messages, got %d", len(msgs))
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

func TestStartResumeTimeoutRetriesAndPreservesSession(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		failErr   error
		failLimit int32
		wantCalls int32
		wantStat  store.MessageStatus
	}{
		{name: "timeout recovery keeps old session", failErr: fmt.Errorf("codex thread/resume keep-rollout-id: %w", context.DeadlineExceeded), failLimit: 1, wantCalls: 2, wantStat: store.StatusComplete},
		{name: "exhausted timeout stops without wiping session", failErr: fmt.Errorf("codex thread/resume keep-rollout-id: %w", context.DeadlineExceeded), failLimit: 9, wantCalls: 3, wantStat: store.StatusError},
		{name: "config load failure stops without wiping session", failErr: errors.New("acp session/load: failed to load session: failed to load configuration: missing mcp"), failLimit: 9, wantCalls: 1, wantStat: store.StatusError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			var calls atomic.Int32
			eng, st := setupTestEngine(t, func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: req.SessionID})
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
			eng.SetTransientRetryDelays([]time.Duration{time.Millisecond, time.Millisecond})
			runner, _ := eng.runners.Get("mock")
			runner.(*runtime.MockRunner).BeforeRun = func(req runtime.RunRequest) error {
				if req.SessionID != "keep-rollout-id" {
					t.Errorf("session wiped: got %q", req.SessionID)
				}
				if calls.Add(1) <= tc.failLimit {
					return tc.failErr
				}
				return nil
			}
			tp := mustTopicTitle(t, st, tc.name)
			mustNoErr(t, st.UpsertAgentSession(ctx, store.AgentSession{TopicID: tp.ID, AgentID: "claude", CLISessionID: "keep-rollout-id"}))
			mustPostWait(t, eng, tp.ID, "@claude continue")
			sess, err := st.GetAgentSession(ctx, tp.ID, "claude")
			msgs := mustMessages(t, st, tp.ID)
			if calls.Load() != tc.wantCalls || err != nil || sess.CLISessionID != "keep-rollout-id" || msgs[len(msgs)-1].Status != tc.wantStat {
				t.Fatalf("calls=%d sess=%+v status=%s err=%v", calls.Load(), sess, msgs[len(msgs)-1].Status, err)
			}
		})
	}
}
