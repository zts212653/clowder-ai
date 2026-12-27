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

// SetSessionScanDirs overrides native CLI session directories (primarily for tests).
func (m *Manager) SetSessionScanDirs(dirs runtime.SessionScanDirs) {
	m.mu.Lock()
	cp := dirs
	m.sessionDirs = &cp
	m.mu.Unlock()
}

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

func (m *Manager) resolveExternalCLIScanDirs() (runtime.SessionScanDirs, bool) {
	m.mu.Lock()
	override := m.sessionDirs
	m.mu.Unlock()
	if override == nil {
		return runtime.SessionScanDirs{}, false
	}
	return *override, true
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
// since and returns compact summaries plus the latest timestamp seen (for watermark advancement).
func (m *Manager) collectExternalCLISessions(ctx context.Context, cfg Config, now time.Time, limit int) ([]ExternalCLISessionSummary, time.Time) {
	if !cfg.ScanExternalCLIEnabled() {
		return nil, time.Time{}
	}
	if limit <= 0 {
		limit = MaxExternalCLISessionsPerRun
	}
	since := m.externalCLISince(cfg, now)
	dirs, configured := m.resolveExternalCLIScanDirs()
	if !configured {
		return nil, time.Time{}
	}
	exclude := m.buildExternalCLIExcludeMap(ctx, cfg.IgnoredExternalCLISessionIDs)

	hits, err := runtime.SearchNativeSessions(ctx, runtime.SessionSearchOptions{
		Source:            "all",
		Since:             since,
		Limit:             max(limit*3, 18),
		ExcludeSessionIDs: exclude,
		Dirs:              dirs,
	})
	if err != nil || len(hits) == 0 {
		return nil, time.Time{}
	}

	var out []ExternalCLISessionSummary
	var latest time.Time
	seenRef := map[string]bool{}
	for _, hit := range hits {
		if !hit.Timestamp.After(since) || seenRef[hit.Ref] {
			continue
		}
		seenRef[hit.Ref] = true
		readRes, rErr := runtime.ReadNativeSession(ctx, hit.Source, hit.SessionID, 0, 0, false, dirs)
		if rErr != nil || len(readRes.Turns) == 0 {
			continue
		}
		if isInternalClowderPrompt(readRes.Turns[0].Text) {
			continue
		}
		summary := summarizeExternalSession(hit, readRes)
		if len(summary.UserSnippets) == 0 && summary.LastAssistantSnippet == "" {
			continue
		}
		out = append(out, summary)
		if hit.Timestamp.After(latest) {
			latest = hit.Timestamp
		}
		if len(out) >= limit {
			break
		}
	}
	return out, latest
}

func summarizeExternalSession(hit runtime.SessionHit, res runtime.SessionReadResult) ExternalCLISessionSummary {
	var userSnips []string
	var lastAssistant string
	for i := len(res.Turns) - 1; i >= 0; i-- {
		turn := res.Turns[i]
		txt := clipExternalSnippet(turn.Text, externalCLISnippetRunes)
		if txt == "" {
			continue
		}
		switch turn.Role {
		case "user":
			if len(userSnips) < 2 {
				userSnips = append(userSnips, txt)
			}
		case "assistant":
			if lastAssistant == "" {
				lastAssistant = txt
			}
		}
		if len(userSnips) >= 2 && lastAssistant != "" {
			break
		}
	}
	slices.Reverse(userSnips)
	cwd := strings.TrimSpace(res.Cwd)
	if cwd == "" {
		cwd = strings.TrimSpace(hit.Cwd)
	}
	return ExternalCLISessionSummary{
		Source:               hit.Source,
		SessionID:            hit.SessionID,
		Ref:                  hit.Ref,
		Cwd:                  cwd,
		TotalTurns:           res.TotalTurns,
		Timestamp:            hit.Timestamp,
		UserSnippets:         userSnips,
		LastAssistantSnippet: lastAssistant,
	}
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
	sessions, _ := m.collectExternalCLISessions(ctx, cfg, now, 1)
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

func pluralEn(n int, singular, plural string) string {
	if n == 1 {
		return singular
	}
	return plural
}

func formatOrganizeSummary(loc i18n.Locale, scannedTopics, digestedCaptures, scannedExternalCLI, updatedMemories, updatedProfiles, loopsAdded, loopsUpdated, loopsClosed int, proactiveSent bool) string {
	if i18n.IsEnglish(loc) {
		parts := []string{
			fmt.Sprintf("Scanned %d %s", scannedTopics, pluralEn(scannedTopics, "topic", "topics")),
		}
		if digestedCaptures > 0 {
			parts = append(parts, fmt.Sprintf("digested %d %s", digestedCaptures, pluralEn(digestedCaptures, "clip", "clips")))
		}
		if scannedExternalCLI > 0 {
			parts = append(parts, fmt.Sprintf("scanned %d external CLI %s", scannedExternalCLI, pluralEn(scannedExternalCLI, "session", "sessions")))
		}
		parts = append(parts, fmt.Sprintf("updated %d %s", updatedMemories, pluralEn(updatedMemories, "memory", "memories")))
		if updatedProfiles > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", updatedProfiles, pluralEn(updatedProfiles, "profile", "profiles")))
		}
		if loopsClosed > 0 {
			parts = append(parts, fmt.Sprintf("closed %d %s", loopsClosed, pluralEn(loopsClosed, "follow-up", "follow-ups")))
		}
		if loopsUpdated > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", loopsUpdated, pluralEn(loopsUpdated, "follow-up", "follow-ups")))
		}
		if loopsAdded > 0 {
			parts = append(parts, fmt.Sprintf("added %d %s", loopsAdded, pluralEn(loopsAdded, "follow-up", "follow-ups")))
		}
		if proactiveSent {
			parts = append(parts, "1 proactive check-in")
		}
		return strings.Join(parts, " · ")
	}
	parts := []string{
		fmt.Sprintf("扫描 %d 个话题", scannedTopics),
	}
	if digestedCaptures > 0 {
		parts = append(parts, fmt.Sprintf("消化 %d 条外部投喂", digestedCaptures))
	}
	if scannedExternalCLI > 0 {
		parts = append(parts, fmt.Sprintf("扫描 %d 条外部 CLI 会话", scannedExternalCLI))
	}
	parts = append(parts, fmt.Sprintf("更新 %d 条记忆", updatedMemories))
	if updatedProfiles > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 份画像", updatedProfiles))
	}
	if loopsClosed > 0 {
		parts = append(parts, fmt.Sprintf("闭环 %d 条挂念", loopsClosed))
	}
	if loopsUpdated > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 条挂念", loopsUpdated))
	}
	if loopsAdded > 0 {
		parts = append(parts, fmt.Sprintf("新增 %d 条挂念", loopsAdded))
	}
	if proactiveSent {
		parts = append(parts, "主动开口 1 次")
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

func organizerResult(ctx context.Context, events <-chan runtime.Event) (string, error) {
	var runErr error
	var sessionID string
	for ev := range events {
		if ev.Kind == runtime.EventSessionInit && strings.TrimSpace(ev.SessionID) != "" {
			sessionID = strings.TrimSpace(ev.SessionID)
		}
		if ev.Kind == runtime.EventError && ev.Err != "" {
			runErr = errors.New(ev.Err)
		}
	}
	if err := ctx.Err(); err != nil {
		if runErr != nil {
			return sessionID, fmt.Errorf("%s: %w", runErr.Error(), err)
		}
		return sessionID, err
	}
	return sessionID, runErr
}
