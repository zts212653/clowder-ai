package companion

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	externalCLIDefaultLookback = 24 * time.Hour
	externalCLISnippetRunes    = 220
)

// DefaultExternalCLIScanDirs locates only host-level external CLI session roots
// (deliberately excluding Clowder's own account-profiles/ isolated directories so
// background organizer or Clowder-managed runs are never scanned back as external sessions).
func DefaultExternalCLIScanDirs() runtime.SessionScanDirs {
	hostHome := procutil.HostHomeDir()
	claudeBase := runtime.ClaudeConfigDir()
	codexBase := runtime.CodexHomeDir()
	geminiBase := runtime.GeminiConfigDir()
	dirs := runtime.SessionScanDirs{}
	if claudeBase != "" {
		dirs.ClaudeDir = filepath.Join(claudeBase, "projects")
	}
	if codexBase != "" {
		dirs.CodexDir = filepath.Join(codexBase, "sessions")
	}
	if hostHome != "" {
		dirs.AntigravityDir = filepath.Join(hostHome, ".gemini", "antigravity-cli", "brain")
	}
	if geminiBase != "" {
		dirs.GeminiDir = filepath.Join(geminiBase, "tmp")
	}
	return dirs
}

func (m *Manager) externalCLISince(cfg Config, now time.Time) time.Time {
	if strings.TrimSpace(cfg.LastExternalCLIScannedAt) != "" {
		if ts, err := time.Parse(time.RFC3339Nano, cfg.LastExternalCLIScannedAt); err == nil {
			return ts
		}
		if ts, err := time.Parse(time.RFC3339, cfg.LastExternalCLIScannedAt); err == nil {
			return ts
		}
	}
	return now.Add(-externalCLIDefaultLookback)
}

func (m *Manager) buildExternalCLIExcludeMap(ctx context.Context, ignored []string) map[string]string {
	exclude := map[string]string{}
	if m.store != nil {
		if sids, err := m.store.ListAllCLISessionIDs(ctx); err == nil {
			for sid, tid := range sids {
				exclude[sid] = tid
			}
		}
	}
	for _, sid := range ignored {
		if sid = strings.TrimSpace(sid); sid != "" {
			exclude[sid] = "companion-organizer"
		}
	}
	return exclude
}

func isInternalClowderPrompt(text string) bool {
	s := strings.TrimSpace(text)
	if s == "" {
		return false
	}
	// Skip transcripts created by Clowder's own background passes when a default host CLI profile is shared.
	return strings.Contains(s, "## 一、当前全部活记忆") ||
		strings.Contains(s, "## 1. Current Living Memories") ||
		strings.Contains(s, "你是猫咖（Clowder）常驻主猫") ||
		strings.Contains(s, "You are Clowder's Main Cat running a silent background pass")
}

// collectExternalCLISessions scans local non-Clowder CLI sessions updated strictly after
// since in oldest-first FIFO order via a single pass in internal/runtime, returning compact
// summaries, the cutoff timestamp of this batch, and whether additional newer sessions remain.
func (m *Manager) collectExternalCLISessions(ctx context.Context, cfg Config, now time.Time, limit int) ([]ExternalCLISessionSummary, time.Time, bool) {
	if !cfg.ScanExternalCLIEnabled() {
		return nil, time.Time{}, false
	}
	if limit <= 0 {
		limit = MaxExternalCLISessionsPerRun
	}
	since := m.externalCLISince(cfg, now)
	dirs, configured := m.resolveExternalCLIScanDirs()
	if !configured {
		return nil, time.Time{}, false
	}
	exclude := m.buildExternalCLIExcludeMap(ctx, cfg.IgnoredExternalCLISessionIDs)

	digests, hasMore, err := runtime.ListNativeSessionsSince(ctx, runtime.NativeSessionDeltaOptions{
		Source:            "all",
		Since:             since,
		Limit:             limit,
		ExcludeSessionIDs: exclude,
		SkipFirstTurn:     isInternalClowderPrompt,
		Dirs:              dirs,
	})
	if err != nil || len(digests) == 0 {
		return nil, time.Time{}, false
	}

	out := make([]ExternalCLISessionSummary, 0, len(digests))
	var latest time.Time
	for _, d := range digests {
		userSnips := make([]string, 0, len(d.RecentUserTexts))
		for _, txt := range d.RecentUserTexts {
			if s := clipExternalSnippet(txt, externalCLISnippetRunes); s != "" {
				userSnips = append(userSnips, s)
			}
		}
		lastAssistant := clipExternalSnippet(d.LastAssistantText, externalCLISnippetRunes)
		if len(userSnips) == 0 && lastAssistant == "" {
			continue
		}
		out = append(out, ExternalCLISessionSummary{
			Source:               d.Source,
			SessionID:            d.SessionID,
			Ref:                  d.Ref,
			Cwd:                  d.Cwd,
			TotalTurns:           d.TotalTurns,
			Timestamp:            d.Timestamp,
			UserSnippets:         userSnips,
			LastAssistantSnippet: lastAssistant,
		})
		if d.Timestamp.After(latest) {
			latest = d.Timestamp
		}
	}
	return out, latest, hasMore
}

func clipExternalSnippet(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:maxRunes])) + "…"
}

func (m *Manager) hasNewExternalCLISessions(ctx context.Context, cfg Config, now time.Time) bool {
	sessions, _, _ := m.collectExternalCLISessions(ctx, cfg, now, 1)
	return len(sessions) > 0
}

func recordIgnoredExternalSessionID(list []string, sid string) []string {
	sid = strings.TrimSpace(sid)
	if sid == "" || slices.Contains(list, sid) {
		return list
	}
	list = append([]string{sid}, list...)
	if len(list) > MaxIgnoredExternalSessionIDs {
		list = list[:MaxIgnoredExternalSessionIDs]
	}
	return list
}

// organizerReasoningEffort caps background organizer runs at "medium" so a main cat
// configured with high/xhigh/max does not burn top-tier reasoning every periodic pass,
// while preserving lighter explicit settings (off/none/minimal/low).
func organizerReasoningEffort(configured string) string {
	switch strings.ToLower(strings.TrimSpace(configured)) {
	case "off", "none", "minimal", "low":
		return strings.ToLower(strings.TrimSpace(configured))
	default:
		return "medium"
	}
}

func effectiveMessageTime(dm store.RecentCrossTopicMessage) time.Time {
	if !dm.EffectiveAt.IsZero() {
		return dm.EffectiveAt
	}
	if !dm.UpdatedAt.IsZero() {
		return dm.UpdatedAt
	}
	return dm.CreatedAt
}

func (r OrganizeResult) summary(loc i18n.Locale) string {
	var parts []string
	count := func(n int, zh, en, singular, plural string) {
		if i18n.IsEnglish(loc) {
			word := plural
			if n == 1 {
				word = singular
			}
			parts = append(parts, fmt.Sprintf(en, n, word))
		} else {
			parts = append(parts, fmt.Sprintf(zh, n))
		}
	}
	count(r.ScannedTopics, "扫描 %d 个话题", "Scanned %d %s", "topic", "topics")
	if r.DigestedCaptures > 0 {
		count(r.DigestedCaptures, "消化 %d 条见闻", "digested %d %s", "clip", "clips")
	}
	if r.ScannedExternalCLI > 0 {
		count(r.ScannedExternalCLI, "扫描 %d 条外部 CLI 会话", "scanned %d external CLI %s", "session", "sessions")
	}
	count(len(r.UpdatedIDs), "更新 %d 条记忆", "updated %d %s", "memory", "memories")
	if n := len(r.UpdatedProfileIDs); n > 0 {
		count(n, "更新 %d 份画像", "updated %d %s", "profile", "profiles")
	}
	if r.LoopsClosed > 0 {
		count(r.LoopsClosed, "闭环 %d 条挂念", "closed %d %s", "follow-up", "follow-ups")
	}
	if r.LoopsUpdated > 0 {
		count(r.LoopsUpdated, "更新 %d 条挂念", "updated %d %s", "follow-up", "follow-ups")
	}
	if r.LoopsAdded > 0 {
		count(r.LoopsAdded, "新增 %d 条挂念", "added %d %s", "follow-up", "follow-ups")
	}
	if r.ProactiveSent {
		parts = append(parts, i18n.Pick(loc, "主动开口 1 次", "1 proactive check-in"))
	}
	return strings.Join(parts, " · ")
}

func organizerSnippet(s string) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	n := utf8.RuneCountInString(s)
	if n <= maxMsgSnippetRunes {
		return s
	}
	const head = maxMsgSnippetRunes / 3
	var pos, end int
	for i := range s {
		if pos == head {
			end = i
		}
		if pos == n-(maxMsgSnippetRunes-head-1) {
			return strings.TrimSpace(s[:end]) + "…" + strings.TrimSpace(s[i:])
		}
		pos++
	}
	return s
}

func organizerContext(loc i18n.Locale, version string, startedAt time.Time, last string, loops []OpenLoop) string {
	var b strings.Builder
	label := func(zh, en string) string {
		if i18n.IsEnglish(loc) {
			return en
		}
		return zh
	}
	if version != "" {
		fmt.Fprintln(&b, label("本机版本", "Local version"), version)
	}
	if !startedAt.IsZero() {
		fmt.Fprintln(&b, label("服务启动时间（不代表已部署或验证）", "Service started (does not prove deployment or verification)"), startedAt.Format(time.RFC3339))
	}
	if closed := recentClosedLoops(loops, last); len(closed) > 0 {
		fmt.Fprintln(&b, label("近期已关闭，除非明确提出新要求，否则不要重建", "Recently closed. Do not recreate without an explicit new request."))
		for _, lp := range closed {
			fmt.Fprintf(&b, "- %s [%s %s] %s\n", lp.ID, lp.SourceTopicID, lp.SourceTopicTitle, lp.Title)
		}
	}
	return b.String()
}

type organizerTurnStats struct {
	SessionID    string
	ToolCalls    int
	InputTokens  int
	OutputTokens int
	PromptRunes  int
}

func organizerResult(ctx context.Context, events <-chan runtime.Event) (organizerTurnStats, error) {
	var (
		runErr error
		stats  organizerTurnStats
	)
	for ev := range events {
		switch ev.Kind {
		case runtime.EventSessionInit:
			if strings.TrimSpace(ev.SessionID) != "" {
				stats.SessionID = strings.TrimSpace(ev.SessionID)
			}
		case runtime.EventToolUse:
			stats.ToolCalls++
		case runtime.EventUsage:
			stats.InputTokens = ev.InputTokens
			stats.OutputTokens = ev.OutputTokens
		case runtime.EventError:
			if ev.Err != "" {
				runErr = errors.New(ev.Err)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		if runErr != nil {
			return stats, fmt.Errorf("%s: %w", runErr.Error(), err)
		}
		return stats, err
	}
	return stats, runErr
}
