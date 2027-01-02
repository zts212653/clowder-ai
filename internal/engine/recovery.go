package engine

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// RuntimeErrorKind categorizes CLI / upstream execution errors uniformly across
// all adapters so the engine applies consistent bounded recovery and human hints.
type RuntimeErrorKind string

const (
	ErrorKindUnknown         RuntimeErrorKind = "unknown"
	ErrorKindSessionExpired  RuntimeErrorKind = "session_expired"
	ErrorKindTransient       RuntimeErrorKind = "transient"
	ErrorKindRateLimit       RuntimeErrorKind = "rate_limit"
	ErrorKindQuotaExhausted  RuntimeErrorKind = "quota_exhausted"
	ErrorKindAuth            RuntimeErrorKind = "auth"
	ErrorKindContextOverflow RuntimeErrorKind = "context_overflow"
	ErrorKindInvalidModel    RuntimeErrorKind = "invalid_model"
	ErrorKindPermission      RuntimeErrorKind = "permission"
)

const (
	AuthSummaryAccountIneligible   = "账号需验证或不具备使用资格"
	AuthSummarySubscriptionInvalid = "订阅无效或已过期"
)

type ClassifiedError struct {
	NoRouteFailover bool
	Kind            RuntimeErrorKind
	Retryable       bool
	SessionExpired  bool
	Summary         string
	Hint            string
}

var (
	// defaultTransientRetryDelays bounds automatic recovery for generic transient
	// transport/5xx errors to 2 retries (3 total attempts) in accordance with ADR 003
	// (no silent hangs or unbounded retries).
	defaultTransientRetryDelays = []time.Duration{2 * time.Second, 5 * time.Second}

	// defaultRateLimitRetryDelays gives upstream QPM/RPM rate limits 3 bounded retries
	// (3s -> 10s -> 25s, plus jitter) so parallel same-account bursts can clear a
	// 60-second rate-limit window while remaining strictly bounded with live countdowns.
	defaultRateLimitRetryDelays = []time.Duration{3 * time.Second, 10 * time.Second, 25 * time.Second}

	// defaultAccountLaunchStagger spaces simultaneous turns sharing the same
	// (adapter, account) by 1.5s to avoid firing bursty parallel requests in lockstep.
	defaultAccountLaunchStagger = 1500 * time.Millisecond

	defaultRetryCountdownTick = time.Second

	geminiModelNotFoundRe = regexp.MustCompile(
		`(?i)\bmodels/[a-z0-9._-]+\s+(?:is\s+)?not\s+found\b`,
	)
	authWordRe = regexp.MustCompile(
		`(?i)\b(?:unauthorized|unauthenticated)\b`,
	)
	diagnosticServerStartedRe = regexp.MustCompile(
		`(?i)^\[acp\]\s+server started:\s+\S+$`,
	)

	permissionErrorPatterns = []string{
		"not found in path",
		"executable file not found",
		"permission denied",
		"权限被拒",
		"eacces",
	}

	workspaceTrustErrorPatterns = []string{
		"workspace trust required",
		"workspace is not trusted",
		"folder is not trusted",
		"directory is not trusted",
	}

	contextOverflowPatterns = []string{
		"context_length_exceeded",
		"context_window_exceeded",
		"ran out of room in the model's context window",
		"this model's maximum context length is",
		"context window exceeded",
		"exceeds the context window",
		"exceeds the model context limit",
		"input length and max_tokens exceed context limit",
		"prompt is too long",
		"input is too long",
		"maximum context length exceeded",
		"exceeds maximum context length",
		"exceeds the model's maximum context length",
	}

	modelLookupErrorPatterns = []string{
		"model switch failed",
		"invalid model",
		"model not found",
		"model_not_found",
		"is not recognized as a known model",
		"does not exist or you do not have access",
		"unknown model",
		"unsupported model",
		"not supported for generatecontent",
	}

	authErrorPatterns = []string{
		"no api key",
		"missing api key",
		"api key not found",
		"api key is required",
		"api_key is required",
		"no valid api key",
		"not logged in",
		"not signed in",
		"please sign in to continue",
		"not authenticated",
		"you are not logged into",
		"signed out",
		"sign-in has expired",
		"sign-in expired",
		"invalid api key",
		"invalid_api_key",
		"invalid token",
		"auth token is invalid",
		"authentication_error",
		"authentication failed",
		"authentication required",
		"try logging out and logging in again",
		"invalid_grant",
		"token has been expired or revoked",
		"subscription required",
		"subscription expired",
		"no active subscription",
		"http 401",
		"status 401",
		"code 401",
		"code: 401",
		"403 forbidden",
		"permission_denied",
	}

	missingAPIKeyPatterns = []string{
		"no api key",
		"missing api key",
		"api key not found",
		"api key is required",
		"api_key is required",
		"no valid api key",
	}

	accountIneligiblePatterns = []string{"account must be verified", "verify-account", "does not have an eligible google ai ultra plan"}
	subscriptionErrorPatterns = []string{
		"subscription required",
		"subscription expired",
		"no active subscription",
	}

	// hardBillingQuotaPatterns unambiguously signal exhausted account balance/billing
	// and are never downgraded to retryable rate limits.
	hardBillingQuotaPatterns = []string{
		"insufficient_quota",
		"credit balance",
		"out of credits",
		"spend limit",
		"billing hard limit",
		"payment required",
		"upgrade your plan to continue",
		"add a payment method to continue",
		"http 402",
		"code 402",
	}

	// dailyQuotaExhaustedPatterns identify daily/hourly (TPD/TPH) quota ceilings
	// (English & Chinese) that indicate long-horizon exhaustion rather than transient
	// QPM/concurrency throttling.
	dailyQuotaExhaustedPatterns = []string{
		"daily token limit",
		"daily quota",
		"daily usage limit",
		"daily limit reached",
		"daily limit exceeded",
		"tokens per day",
		"tpd limit",
		"tpd quota",
		"tpd exhausted",
		"tpd exceeded",
		"(tpd)",
		"（tpd）",
		"tpd上限",
		"tpd 上限",
		"hourly token limit",
		"hourly quota",
		"tokens per hour",
		"tph limit",
		"tph quota",
		"(tph)",
		"（tph）",
		"tph上限",
		"tph 上限",
		"日token上限",
		"日 token 上限",
		"日token限额",
		"日 token 限额",
		"每日额度",
		"每日配额",
		"当日额度",
		"当日配额",
		"小时token上限",
		"小时 token 上限",
		"每小时额度",
		"每小时配额",
	}

	quotaExhaustedPatterns = []string{
		"usage limit",
		"session limit",
		"hit your limit",
		"quota exceeded",
		"quota exhausted",
		"individual quota reached",
		"third-party quota reached",
		"exceeded your current quota",
		"plan limit",
		"额度已用尽",
		"额度已耗尽",
		"配额已用尽",
		"配额已耗尽",
	}

	// unmistakableQuotaResetPatterns mark errors that explicitly describe a long-horizon
	// subscription/plan reset window rather than transient same-account concurrency clashes.
	unmistakableQuotaResetPatterns = []string{
		"individual quota reached",
		"third-party quota reached",
		"plan limit",
		"resets in",
		"resets at",
		"reset after",
		"重置",
	}

	// concurrencyThrottlePatterns identify transient concurrency/QPS/RPM/TPM throttling.
	// When an upstream combines these cues with generic words like "quota exceeded" or
	// "session limit", it is a retryable rate limit rather than permanent quota exhaustion.
	concurrencyThrottlePatterns = []string{
		"concurrent",
		"concurrency",
		"parallel request",
		"parallel session",
		"too many active",
		"in-flight",
		"requests per minute",
		"tokens per minute",
		"requests per second",
		"per-minute",
		"per-second",
		"rpm limit",
		"tpm limit",
		"qps limit",
		"qpm limit",
		"rpm quota",
		"tpm quota",
		"qps quota",
		"qpm quota",
		"rate limit quota",
		"rate_limit_exceeded",
		"并发",
		"请求过于频繁",
		"每分钟请求上限",
		"频率限制",
		"频控",
		"触发限流",
		"限流",
	}

	truncationErrorPatterns = []string{
		"stopreason=max_tokens",
		"stopreason=length",
		"stopreason=max_turn_requests",
		"status=incomplete",
	}

	rateLimitErrorPatterns = []string{
		"429",
		"too many requests",
		"rate limit",
		"rate_limit",
		"overloaded",
		"overloaded_error",
		"resource_exhausted",
		"try again later",
		"high demand",
		"at capacity",
		"server is busy",
	}

	transientErrorPatterns = []string{
		"requested entity was not found",
		"transport failed",
		"transport error (notfound, http 404)",
		"http 500",
		"http 502",
		"http 503",
		"http 504",
		"status 500",
		"status 502",
		"status 503",
		"status 504",
		"code 500",
		"code 502",
		"code 503",
		"code 504",
		"500 internal",
		"502 bad gateway",
		"503 service",
		"504 gateway",
		"internal server error",
		"bad gateway",
		"service unavailable",
		"gateway timeout",
		"upstream connect error",
		"upstream request timeout",
		"api_error",
		"server_error",
		"deadline_exceeded",
		"temporarily unavailable",
		"status: unavailable",
		"code: unavailable",
		"unavailable (code 503)",
		"grpc unavailable",
		"internal (code 500)",
		"tls handshake timeout",
		"connection reset",
		"broken pipe",
		"unexpected eof",
		"stream disconnected",
		"stream closed",
		"connection refused",
		"i/o timeout",
		"client.timeout exceeded",
		"econnreset",
		"etimedout",
		"epipe",
		"socket hang up",
		"fetch failed",
		"network error",
		"failed to fetch",
		"remote error: tls",
		"http2: client connection lost",
		"http2: server sent goaway",
		"response ended prematurely",
		"stream ended before",
		"stream ended without",
		"stream closed before",
		"ended the response before it was complete",
		"interaction ended with status",
		"context deadline exceeded",
		"no such host",
		": eof",
		"stopreason=cancelled",
		"status=interrupted",
		"未返回结果事件即提前退出",
		"未返回回合结束信号即提前退出",
		"上游以异常状态提前结束回合",
	}
)

// ClassifyRuntimeError maps any adapter start error or async EventError text into a
// normalized classification. Fatal categories are checked before transient ones so
// permanent errors (auth, billing/quota, invalid model, CLI missing) never retry.
func ClassifyRuntimeError(err error, errText string) ClassifiedError {
	raw := strings.TrimSpace(errText)
	if raw == "" && err != nil {
		raw = strings.TrimSpace(err.Error())
	}
	if raw == "" {
		return ClassifiedError{Kind: ErrorKindUnknown}
	}
	// Strip known harmless runtime diagnostic warnings (e.g. Node TLS warning lines)
	// before classification so stderr banners never distort error categorization.
	if cleaned := stripDiagnosticNoiseLines(raw); cleaned != "" {
		raw = cleaned
	}
	lower := strings.ToLower(raw)

	if containsAny(lower, contextOverflowPatterns...) {
		return ClassifiedError{Kind: ErrorKindContextOverflow, Summary: "上下文已超模型上限", Hint: "清理旧会话绑定后，下次将用新会话续接，仅保留部分历史。续跑前请核对已有文件、进程和任务进度"}
	}
	if errors.Is(err, runtime.ErrSessionExpired) {
		return ClassifiedError{
			Kind:           ErrorKindSessionExpired,
			SessionExpired: true,
			Summary:        "历史会话不可恢复",
			Hint:           "将自动清理旧绑定并用完整历史重建",
		}
	}

	// When Antigravity fails to fetch its remote model catalog at startup
	// (e.g. `FetchAvailableModels failed: ... loadCodeAssist: EOF`), its empty
	// in-memory catalog produces a secondary `unknown model key ...: model not found`.
	// Do not short-circuit those cascading model-lookup errors as ErrorKindInvalidModel
	// so auth/quota errors still classify accurately and transient failures retry.
	isModelCatalogFetchFailure := strings.Contains(lower, "fetchavailablemodels failed")

	if classified, ok := classifyFatalRuntimeError(raw, lower, isModelCatalogFetchFailure); ok {
		return classified
	}
	if classified, ok := classifyRetryableRuntimeError(err, lower, isModelCatalogFetchFailure); ok {
		return classified
	}
	if runtime.IsSessionMissingText(raw) {
		return ClassifiedError{
			Kind:           ErrorKindSessionExpired,
			SessionExpired: true,
			Summary:        "历史会话不可恢复",
			Hint:           "将自动清理旧绑定并用完整历史重建",
		}
	}

	return ClassifiedError{Kind: ErrorKindUnknown}
}

func classifyFatalRuntimeError(raw, lower string, isModelCatalogFetchFailure bool) (ClassifiedError, bool) {
	// Fatal: workspace/folder trust gate rejected non-interactive startup.
	if containsAny(lower, workspaceTrustErrorPatterns...) {
		return ClassifiedError{
			Kind:            ErrorKindPermission,
			Summary:         "工作目录未获 CLI 信任",
			NoRouteFailover: true,
			Hint:            "请确认对应 CLI 已信任当前工作目录，或使用支持非交互信任的启动参数",
		}, true
	}

	// Fatal: explicit model refusal (never retry).
	if containsAny(lower, "stopreason=refusal", "模型拒绝响应") {
		return ClassifiedError{
			Kind:            ErrorKindPermission,
			Summary:         "模型拒绝响应",
			NoRouteFailover: true,
			Hint:            "上游模型拒绝生成回复，请调整请求或切换成员",
		}, true
	}

	if containsAny(lower, accountIneligiblePatterns...) {
		return ClassifiedError{Kind: ErrorKindAuth, Summary: AuthSummaryAccountIneligible, Hint: "请完成账号验证或切换有使用资格的账号"}, true
	}

	// Fatal: CLI missing or explicit permission rejection.
	if containsAny(lower, permissionErrorPatterns...) {
		return ClassifiedError{
			Kind:    ErrorKindPermission,
			Summary: "CLI 不可用或权限受限",
			Hint:    "请检查对应 CLI 安装与权限设置",
		}, true
	}

	// Fatal: invalid/unavailable model.
	isModelLookupError := !isModelCatalogFetchFailure && (geminiModelNotFoundRe.MatchString(raw) || containsAny(lower, modelLookupErrorPatterns...))
	if isModelLookupError {
		return ClassifiedError{
			Kind:    ErrorKindInvalidModel,
			Summary: "模型配置不可用",
			Hint:    "请检查成员模型设置",
		}, true
	}

	// Fatal: authentication / missing API key / login or subscription expired.
	if containsAny(lower, authErrorPatterns...) || authWordRe.MatchString(raw) {
		summary := "登录或鉴权失效"
		hint := "请重新登录对应 CLI 或检查凭证"
		if containsAny(lower, missingAPIKeyPatterns...) {
			summary = "未配置有效 API Key"
			hint = "请在「设置 → 账号」配置有效的 API Key 后重试"
		} else if containsAny(lower, subscriptionErrorPatterns...) {
			summary = AuthSummarySubscriptionInvalid
			hint = "请检查对应账号订阅状态或切换有效账号"
		}
		return ClassifiedError{
			Kind:    ErrorKindAuth,
			Summary: summary,
			Hint:    hint,
		}, true
	}

	// Fatal: hard quota / billing / plan exhaustion (never retry).
	// Unambiguous billing/credit exhaustion is always fatal. For generic quota/limit phrasing,
	// strip Claude Code's "(not your usage limit)" note and defer concurrency/QPS/RPM/TPM
	// throttling to retryable ErrorKindRateLimit so simultaneous topics back off instead of
	// locking the member out.
	if containsAny(lower, hardBillingQuotaPatterns...) || containsAny(lower, dailyQuotaExhaustedPatterns...) {
		return ClassifiedError{
			Kind:    ErrorKindQuotaExhausted,
			Summary: "配额或额度已用尽",
			Hint:    "请检查账号用量配额或切换成员",
		}, true
	}
	quotaCheckLower := strings.ReplaceAll(lower, "(not your usage limit)", "")
	if containsAny(quotaCheckLower, quotaExhaustedPatterns...) && !containsAny(quotaCheckLower, concurrencyThrottlePatterns...) {
		return ClassifiedError{
			Kind:    ErrorKindQuotaExhausted,
			Summary: "配额或额度已用尽",
			Hint:    "请检查账号用量配额或切换成员",
		}, true
	}

	return ClassifiedError{}, false
}

func classifyRetryableRuntimeError(err error, lower string, isModelCatalogFetchFailure bool) (ClassifiedError, bool) {
	// Retryable: output/turn limit truncation (can safely continue from saved session).
	if containsAny(lower, truncationErrorPatterns...) {
		return ClassifiedError{
			Kind:      ErrorKindTransient,
			Retryable: true,
			Summary:   "输出达到单次上限截断",
			Hint:      "将自动接着截断处续跑",
		}, true
	}

	// Retryable: transient rate limit, concurrency cap, or upstream overload.
	if containsAny(lower, rateLimitErrorPatterns...) || containsAny(lower, concurrencyThrottlePatterns...) {
		return ClassifiedError{
			Kind:      ErrorKindRateLimit,
			Retryable: true,
			Summary:   "上游繁忙或限流",
			Hint:      "稍后重试通常可恢复",
		}, true
	}

	// Retryable: transient upstream/transport errors, including Google/AGY
	// intermittent `NOT_FOUND (code 404): Requested entity was not found.`,
	// HTTP 5xx, gRPC unavailable/internal, TLS/EOF/stream drops, and abrupt
	// subprocess disconnects without fatal stderr.
	if containsAny(lower, transientErrorPatterns...) || lower == "eof" || strings.HasSuffix(lower, " eof") || isModelCatalogFetchFailure || errors.Is(err, runtime.ErrSteerClosed) {
		return ClassifiedError{
			Kind:      ErrorKindTransient,
			Retryable: true,
			Summary:   "上游临时波动",
			Hint:      "网络或上游服务瞬时异常，重试通常可恢复",
		}, true
	}

	return ClassifiedError{}, false
}

func containsAny(s string, needles ...string) bool {
	for _, n := range needles {
		if strings.Contains(s, n) {
			return true
		}
	}
	return false
}

// isHardQuotaUnmistakable reports errors that unambiguously indicate exhausted billing or
// a known long-horizon plan reset window, so they are never retried even when another
// topic is concurrently using the same account.
func isHardQuotaUnmistakable(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return false
	}
	return containsAny(lower, hardBillingQuotaPatterns...) ||
		containsAny(lower, unmistakableQuotaResetPatterns...) ||
		containsAny(lower, dailyQuotaExhaustedPatterns...)
}

// jitterRateLimitDelay spreads concurrent rate-limit retries across a small random window
// so parallel topics that hit a concurrency cap together do not re-collide in lockstep.
// Short delays (<500ms, e.g. unit-test overrides) stay deterministic.
func jitterRateLimitDelay(delay time.Duration) time.Duration {
	if delay < 500*time.Millisecond {
		return delay
	}
	maxJitter := delay / 2
	if maxJitter > 2*time.Second {
		maxJitter = 2 * time.Second
	}
	if maxJitter <= 0 {
		return delay
	}
	return delay + time.Duration(rand.Int64N(int64(maxJitter)+1))
}

func stripDiagnosticNoiseLines(raw string) string {
	lines := strings.Split(raw, "\n")
	if len(lines) <= 1 {
		return raw
	}
	var kept []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if diagnosticServerStartedRe.MatchString(trimmed) ||
			strings.Contains(lower, "setting the node_tls_reject_unauthorized environment variable") ||
			(strings.Contains(lower, "--trace-warnings") && strings.Contains(lower, "to show where the warning was created")) {
			continue
		}
		kept = append(kept, line)
	}
	return strings.TrimSpace(strings.Join(kept, "\n"))
}

func singleLineErr(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	lines := strings.Split(s, "\n")
	for _, line := range lines {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return trimmed
		}
	}
	return s
}

func buildTransientContinuePrompt(cls ClassifiedError, rawErr string) string {
	summary := cls.Summary
	if summary == "" {
		summary = "上游临时错误"
	}
	brief := truncateHeadTail(singleLineErr(rawErr), 140)
	if brief != "" {
		return fmt.Sprintf("[系统自动恢复] 上一轮执行因%s中断（%s），请直接从中断处继续完成剩余工作，不要重复已完成的操作。", summary, brief)
	}
	return fmt.Sprintf("[系统自动恢复] 上一轮执行因%s中断，请直接从中断处继续完成剩余工作，不要重复已完成的操作。", summary)
}

func buildEmptyReplyContinuePrompt(hadProgress bool) string {
	if hadProgress {
		return "[系统自动恢复] 你刚才完成思考或工具调用后未输出任何回复正文就结束了回合。请直接向用户输出完整结论或继续完成剩余步骤，不要重复已完成的操作。"
	}
	return "[系统自动恢复] 上一次调用未返回任何有效内容，请直接回复用户的请求。"
}

func formatRetryStepInput(cls ClassifiedError, rawErr string, attempt, maxAttempts int, delay time.Duration, resumeMidTurn bool) string {
	summary := cls.Summary
	if summary == "" {
		summary = "上游临时波动"
	}
	action := "重试"
	if resumeMidTurn {
		action = "续跑"
	}
	waitStr := ""
	if delay >= time.Second {
		waitStr = fmt.Sprintf("，%ds 后%s", int((delay+500*time.Millisecond)/time.Second), action)
	} else if delay > 0 {
		waitStr = fmt.Sprintf("，%dms 后%s", delay.Milliseconds(), action)
	} else {
		waitStr = "，立即" + action
	}
	brief := truncateHeadTail(singleLineErr(rawErr), 72)
	if brief != "" {
		return fmt.Sprintf("%s（%s）%s (%d/%d)", summary, brief, waitStr, attempt, maxAttempts)
	}
	return fmt.Sprintf("%s%s (%d/%d)", summary, waitStr, attempt, maxAttempts)
}

func formatEndlessRetryStepInput(cls ClassifiedError, rawErr string, attempt int, delay time.Duration, resumeMidTurn bool) string {
	summary := cls.Summary
	if summary == "" {
		summary = "上游临时波动"
	}
	action := "重试"
	if resumeMidTurn {
		action = "续跑"
	}
	waitStr := ""
	if delay >= time.Second {
		waitStr = fmt.Sprintf("，%ds 后%s", int((delay+500*time.Millisecond)/time.Second), action)
	} else if delay > 0 {
		waitStr = fmt.Sprintf("，%dms 后%s", delay.Milliseconds(), action)
	} else {
		waitStr = "，立即" + action
	}
	brief := truncateHeadTail(singleLineErr(rawErr), 72)
	if brief != "" {
		return fmt.Sprintf("%s（%s）%s (第 %d 次)", summary, brief, waitStr, attempt)
	}
	return fmt.Sprintf("%s%s (第 %d 次)", summary, waitStr, attempt)
}

func formatErrorForUser(cls ClassifiedError, rawErr string, retryAttempts int) string {
	raw := strings.TrimSpace(rawErr)
	if raw == "" {
		return ""
	}
	if retryAttempts > 0 {
		summary := cls.Summary
		if summary == "" {
			summary = "上游临时异常"
		}
		return fmt.Sprintf("%s（已自动重试 %d 次仍失败）：%s", summary, retryAttempts, raw)
	}
	if cls.Summary != "" && cls.Hint != "" && cls.Kind != ErrorKindUnknown {
		return fmt.Sprintf("%s（%s）：%s", cls.Summary, cls.Hint, raw)
	}
	return raw
}

func formatTopicErrorNote(agentName, phase string, cls ClassifiedError, rawErr string, retryAttempts int) string {
	brief := truncateHeadTail(singleLineErr(rawErr), 60)
	if retryAttempts > 0 {
		summary := cls.Summary
		if summary == "" {
			summary = "上游临时异常"
		}
		return fmt.Sprintf("%s %s（%s，已重试 %d 次）：%s", agentName, phase, summary, retryAttempts, brief)
	}
	if cls.Summary != "" && cls.Kind != ErrorKindUnknown {
		return fmt.Sprintf("%s %s（%s）：%s", agentName, phase, cls.Summary, brief)
	}
	return fmt.Sprintf("%s %s：%s", agentName, phase, brief)
}

const maxParsedQuotaResetCooldown = 31 * 24 * time.Hour

var (
	quotaResetPrefixRe = regexp.MustCompile(`(?i)\b(?:resets?|try\s+again|retry)\s+in\s+`)
	quotaResetTokenRe  = regexp.MustCompile(`(?i)^(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)`)
)

// ParseQuotaResetDuration extracts an explicit relative reset duration such as
// "Resets in 1h11m39s." or "try again in 2 days, 3 hours" from upstream quota error text.
func ParseQuotaResetDuration(errText string) (time.Duration, bool) {
	loc := quotaResetPrefixRe.FindStringIndex(errText)
	if loc == nil {
		return 0, false
	}
	rest := errText[loc[1]:]
	var total time.Duration
	matched := 0
	for len(rest) > 0 {
		if matched > 0 {
			rest = strings.TrimLeft(rest, " \t,")
			if len(rest) > 4 && strings.EqualFold(rest[:3], "and") && (rest[3] == ' ' || rest[3] == '\t') {
				rest = strings.TrimLeft(rest[3:], " \t")
			}
		}
		m := quotaResetTokenRe.FindStringSubmatchIndex(rest)
		if m == nil {
			break
		}
		if end := m[1]; end < len(rest) {
			if c := rest[end]; (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
				break
			}
		}
		n, err := strconv.ParseInt(rest[m[2]:m[3]], 10, 64)
		if err != nil || n < 0 {
			return 0, false
		}
		var unit time.Duration
		switch strings.ToLower(rest[m[4]:m[5]]) {
		case "d", "day", "days":
			unit = 24 * time.Hour
		case "h", "hr", "hrs", "hour", "hours":
			unit = time.Hour
		case "m", "min", "mins", "minute", "minutes":
			unit = time.Minute
		case "s", "sec", "secs", "second", "seconds":
			unit = time.Second
		default:
			return 0, false
		}
		if n > int64((maxParsedQuotaResetCooldown-total)/unit) {
			return 0, false
		}
		total += time.Duration(n) * unit
		matched++
		rest = rest[m[1]:]
	}
	if matched == 0 || total <= 0 || total > maxParsedQuotaResetCooldown {
		return 0, false
	}
	return total, true
}
