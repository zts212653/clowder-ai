package companion

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// ErrMainAgentNotReady signals that the configured companion main cat is missing,
// disabled, or runtime-unavailable (uninstalled CLI, logged out, or missing valid credentials).
var ErrMainAgentNotReady = errors.New("main agent is not ready")

// MainAgentNotReadyError is a structured, user-friendly error returned when a manual
// organize request cannot run because the main cat is unavailable.
type MainAgentNotReadyError struct {
	AgentID     string
	DisplayName string
	Reason      string
	UserMessage string
}

func (e *MainAgentNotReadyError) Error() string {
	if e == nil {
		return ErrMainAgentNotReady.Error()
	}
	if strings.TrimSpace(e.UserMessage) != "" {
		return e.UserMessage
	}
	return ErrMainAgentNotReady.Error()
}

func (e *MainAgentNotReadyError) Is(target error) bool {
	return target == ErrMainAgentNotReady
}

var (
	envVarNameRe = regexp.MustCompile(`\b[A-Z][A-Z0-9]{1,}_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|TOKEN|KEY)\b`)
	secretValRe  = regexp.MustCompile(`(?i)\b(?:sk-[a-z0-9_-]{8,}|bearer\s+[a-z0-9._~+/=-]{8,}|(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret)\s*[:=]\s*["']?[^\s"',;]{6,}["']?)`)
)

const maxDiagnosticDetailRunes = 420

func isAgentReady(a store.Agent) bool {
	return a.Available && !a.RuntimeUnavailable
}

func sanitizeDiagnosticDetail(raw string) string {
	s := strings.TrimSpace(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(raw))
	if s == "" {
		return ""
	}
	s = secretValRe.ReplaceAllString(s, "[REDACTED]")
	if utf8.RuneCountInString(s) <= maxDiagnosticDetailRunes {
		return s
	}
	var count int
	for i := range s {
		if count == maxDiagnosticDetailRunes-1 {
			return strings.TrimSpace(s[:i]) + "…"
		}
		count++
	}
	return s
}

func looksLikeTechnicalError(msg string) bool {
	trimmed := strings.TrimSpace(msg)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	if envVarNameRe.MatchString(trimmed) {
		return true
	}
	for _, marker := range []string{
		"internal error:",
		"turn failed:",
		"no api key",
		"missing api key",
		"provider route",
		"credentials service",
		"export ",
		"http 401",
		"http 403",
		"http 429",
		"http 500",
		"http 502",
		"http 503",
		"context deadline exceeded",
		"executable file not found",
		"not found in path",
		"eof",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func sanitizeUserFacingReadinessReason(loc i18n.Locale, reason string) string {
	trimmed := strings.TrimSpace(reason)
	if trimmed == "" {
		return ""
	}
	if looksLikeTechnicalError(trimmed) {
		return i18n.Pick(loc, "未登录或未配置有效凭证", "not signed in or missing valid credentials")
	}
	return trimmed
}

func buildMainAgentNotReadyError(loc i18n.Locale, agent store.Agent, found bool) *MainAgentNotReadyError {
	if !found {
		return &MainAgentNotReadyError{
			AgentID: agent.ID,
			UserMessage: i18n.Pick(
				loc,
				"尚未配置可用主猫，请前往「设置 → 成员」添加并启用成员后再整理记忆",
				"No ready Main Cat configured. Add or enable a member in Settings → Members before organizing memory.",
			),
		}
	}
	name := strings.TrimSpace(agent.DisplayName)
	if name == "" {
		name = strings.TrimSpace(agent.ID)
	}
	if !agent.Available {
		reason := i18n.Pick(loc, "成员已停用", "member is disabled")
		return &MainAgentNotReadyError{
			AgentID:     agent.ID,
			DisplayName: name,
			Reason:      reason,
			UserMessage: i18n.Pick(
				loc,
				fmt.Sprintf("主猫「%s」当前已停用，无法整理记忆。请前往「设置 → 成员」启用或切换已就绪主猫", name),
				fmt.Sprintf("Main Cat %q is disabled. Enable it in Settings → Members or switch to a ready Main Cat.", name),
			),
		}
	}
	reason := sanitizeUserFacingReadinessReason(loc, agent.RuntimeUnavailableReason)
	if reason == "" {
		reason = i18n.Pick(loc, "未登录或缺少有效凭证", "not signed in or missing valid credentials")
	}
	return &MainAgentNotReadyError{
		AgentID:     agent.ID,
		DisplayName: name,
		Reason:      reason,
		UserMessage: i18n.Pick(
			loc,
			fmt.Sprintf("主猫「%s」当前未就绪（%s），请前往「设置 → 成员」配置账号或切换已就绪主猫", name, reason),
			fmt.Sprintf("Main Cat %q isn't ready (%s). Configure its account in Settings → Members or switch to a ready Main Cat.", name, reason),
		),
	}
}

// formatOrganizeFailure turns any raw runtime/turn error into a user-facing,
// actionable message (free of Go internals, stack traces, and env var names)
// plus a secret-redacted diagnostic string for logs and optional copy-diagnostics.
func formatOrganizeFailure(loc i18n.Locale, rawErr error) (userMsg string, detail string) {
	if rawErr == nil {
		return "", ""
	}
	var notReady *MainAgentNotReadyError
	if errors.As(rawErr, &notReady) {
		return notReady.Error(), ""
	}
	raw := strings.TrimSpace(rawErr.Error())
	detail = sanitizeDiagnosticDetail(raw)
	if errors.Is(rawErr, context.DeadlineExceeded) {
		return i18n.Pick(
			loc,
			"记忆整理耗时过长已中止，可能是本批消息较多或当前模型响应偏慢，稍后会自动重试",
			"Memory organization timed out. This batch may be large or the current model is slow; it will retry automatically later.",
		), detail
	}

	cls := engine.ClassifyRuntimeError(rawErr, raw)
	switch cls.Kind {
	case engine.ErrorKindAuth:
		if cls.Summary == "未配置有效 API Key" {
			return i18n.Pick(
				loc,
				"主猫未配置有效凭证，请前往「设置 → 成员」配置账号或切换已就绪主猫",
				"Main Cat is missing valid credentials. Configure an account in Settings → Members or switch to a ready Main Cat.",
			), detail
		}
		if cls.Summary == "订阅无效或已过期" {
			return i18n.Pick(
				loc,
				"主猫账号订阅无效或已过期，请检查账号设置或切换已就绪主猫",
				"Main Cat subscription is inactive or expired. Check account settings or switch to a ready Main Cat.",
			), detail
		}
		return i18n.Pick(
			loc,
			"主猫登录或鉴权已失效，请前往「设置 → 成员」重新登录或切换已就绪主猫",
			"Main Cat sign-in or authentication expired. Sign in again in Settings → Members or switch to a ready Main Cat.",
		), detail
	case engine.ErrorKindPermission:
		if cls.Summary == "工作目录未获 CLI 信任" {
			return i18n.Pick(
				loc,
				"主猫工作目录未获 CLI 信任，请确认该 CLI 已信任工作目录或升级到支持非交互信任的版本",
				"Main Cat working directory is not trusted by the CLI. Trust the workspace in this CLI or update it to a version supporting non-interactive trust.",
			), detail
		}
		return i18n.Pick(
			loc,
			"主猫运行环境不可用或权限受限，请检查 CLI 安装状态或切换已就绪主猫",
			"Main Cat CLI is unavailable or blocked. Check CLI installation in Settings or switch to a ready Main Cat.",
		), detail
	case engine.ErrorKindQuotaExhausted:
		return i18n.Pick(
			loc,
			"主猫账号额度或配额已用尽，请检查账号用量或切换已就绪主猫",
			"Main Cat account quota is exhausted. Check account usage or switch to a ready Main Cat.",
		), detail
	case engine.ErrorKindContextOverflow:
		return i18n.Pick(loc, "整理内容超出模型上下文上限，请减少输入后重试", "The content exceeds the model context limit. Reduce the input and try again."), detail
	case engine.ErrorKindInvalidModel:
		return i18n.Pick(
			loc,
			"主猫当前模型配置不可用，请在「设置 → 成员」调整模型后重试",
			"Main Cat model configuration is unavailable. Update the model in Settings → Members and try again.",
		), detail
	case engine.ErrorKindRateLimit:
		return i18n.Pick(
			loc,
			"上游模型服务当前限流或繁忙，稍后将自动重试",
			"Model service is rate-limited or busy. Auto-organize will retry later.",
		), detail
	case engine.ErrorKindTransient:
		return i18n.Pick(
			loc,
			"连接上游模型服务临时中断，稍后将自动重试",
			"Temporary error talking to the model service. Auto-organize will retry later.",
		), detail
	default:
		return i18n.Pick(
			loc,
			"记忆整理未能完成，请稍后重试或检查主猫配置",
			"Memory organization could not complete. Try again later or check Main Cat settings.",
		), detail
	}
}

// normalizeStoredOrganizeError ensures legacy raw Go/env errors persisted in older
// companion/config.json files are never surfaced raw in LastOrganizeError.
func normalizeStoredOrganizeError(loc i18n.Locale, msg, detail string) (string, string) {
	msg = strings.TrimSpace(msg)
	detail = sanitizeDiagnosticDetail(detail)
	if msg == "" {
		return "", ""
	}
	if detail != "" && !looksLikeTechnicalError(msg) {
		return msg, detail
	}
	if !looksLikeTechnicalError(msg) {
		cls := engine.ClassifyRuntimeError(nil, msg)
		if cls.Kind == engine.ErrorKindUnknown {
			return msg, detail
		}
	}
	friendly, computedDetail := formatOrganizeFailure(loc, errors.New(msg))
	if detail == "" {
		detail = computedDetail
	}
	return friendly, detail
}
