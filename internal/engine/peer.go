package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxLiveTailRunes      = 240
	maxRecentToolsPerSlot = 4
	maxConcurrentHints    = 5
	// AgentSilentThreshold is the minimum duration without any genuine CLI protocol
	// event before surfacing an objective "no new output" hint.
	AgentSilentThreshold = 2 * time.Minute
)

// ActiveAgentSnapshot captures what an active agent in a topic is doing right now.
type ActiveAgentSnapshot struct {
	AgentID     string               `json:"agentId"`
	DisplayName string               `json:"displayName"`
	Channel     store.MessageChannel `json:"channel"`
	Activity    string               `json:"activity,omitempty"`
	RecentTools []string             `json:"recentTools,omitempty"`
	LiveTail    string               `json:"liveTail,omitempty"`
	StartedAt   time.Time            `json:"startedAt,omitempty"`
	LastEventAt *time.Time           `json:"lastEventAt,omitempty"`
}

// PeerMessageSummary is a compact message view returned by peer list / peek.
type PeerMessageSummary struct {
	Seq              int64                `json:"seq"`
	Sender           string               `json:"sender"`
	AgentID          string               `json:"agentId,omitempty"`
	RecipientAgentID string               `json:"recipientAgentId,omitempty"`
	Channel          store.MessageChannel `json:"channel"`
	PeerTopicID      string               `json:"peerTopicId,omitempty"`
	PeerTopicTitle   string               `json:"peerTopicTitle,omitempty"`
	PeerDirection    store.PeerDirection  `json:"peerDirection,omitempty"`
	Content          string               `json:"content"`
	Attachments      []store.Attachment   `json:"attachments,omitempty"`
	Status           store.MessageStatus  `json:"status"`
	CreatedAt        time.Time            `json:"createdAt"`
}

// PeerTopicSummary summarizes another topic for cross-topic awareness.
type PeerTopicSummary struct {
	TopicID      string                `json:"topicId"`
	Title        string                `json:"title"`
	Status       store.TopicStatus     `json:"status"`
	StatusNote   string                `json:"statusNote,omitempty"`
	Projects     []string              `json:"projects,omitempty"`
	ProjectPaths []string              `json:"projectPaths,omitempty"`
	SameProject  bool                  `json:"sameProject"`
	IsCurrent    bool                  `json:"isCurrent,omitempty"`
	LeadAgentID  string                `json:"leadAgentId,omitempty"`
	ActiveAgents []ActiveAgentSnapshot `json:"activeAgents,omitempty"`
	LastMessage  *PeerMessageSummary   `json:"lastMessage,omitempty"`
	UpdatedAt    time.Time             `json:"updatedAt"`
}

// ListPeerTopicsOptions controls filtering and ordering for ListPeerTopics.
type ListPeerTopicsOptions struct {
	CurrentTopicID  string
	OnlyActive      bool
	OnlySameProject bool
	IncludeCurrent  bool
	Limit           int
}

// TopicPeek provides live status and recent visible messages for a single topic.
type TopicPeek struct {
	TopicID        string                `json:"topicId"`
	Title          string                `json:"title"`
	Status         store.TopicStatus     `json:"status"`
	StatusNote     string                `json:"statusNote,omitempty"`
	Projects       []string              `json:"projects,omitempty"`
	ProjectPaths   []string              `json:"projectPaths,omitempty"`
	LeadAgentID    string                `json:"leadAgentId,omitempty"`
	ActiveAgents   []ActiveAgentSnapshot `json:"activeAgents,omitempty"`
	RecentMessages []PeerMessageSummary  `json:"recentMessages,omitempty"`
	UpdatedAt      time.Time             `json:"updatedAt"`
}

// ConcurrentPeerHint describes an active peer topic sharing a project directory with the current topic.
type ConcurrentPeerHint struct {
	TopicID      string
	Title        string
	ActiveAgents []ActiveAgentSnapshot
}

type slotActivitySnapshot struct {
	agentID     string
	channel     store.MessageChannel
	activity    string
	recentTools []string
	recentPaths []string
	liveTail    string
	startedAt   time.Time
	lastEventAt time.Time
}

// FormatSilentDuration returns an objective silence label (e.g. "已 5m 无新输出")
// when an active agent has not emitted any real CLI protocol event for at least threshold.
// Returns "" when below threshold or no reference timestamp is available.
func FormatSilentDuration(now time.Time, startedAt time.Time, lastEventAt *time.Time, threshold time.Duration) string {
	ref := startedAt
	if lastEventAt != nil && !lastEventAt.IsZero() {
		ref = *lastEventAt
	}
	if ref.IsZero() || threshold <= 0 {
		return ""
	}
	elapsed := now.Sub(ref)
	if elapsed < threshold {
		return ""
	}
	totalMins := int(elapsed / time.Minute)
	if totalMins < 60 {
		return fmt.Sprintf("已 %dm 无新输出", totalMins)
	}
	hrs := totalMins / 60
	rem := totalMins % 60
	if rem > 0 {
		return fmt.Sprintf("已 %dh%dm 无新输出", hrs, rem)
	}
	return fmt.Sprintf("已 %dh 无新输出", hrs)
}

func (e *Engine) snapshotActiveByTopic() map[string][]slotActivitySnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.slots) == 0 {
		return nil
	}
	byTopic := map[string][]slotActivitySnapshot{}
	for k, s := range e.slots {
		if !s.busy {
			continue
		}
		var toolsCopy []string
		if len(s.recentTools) > 0 {
			toolsCopy = append([]string(nil), s.recentTools...)
		}
		byTopic[k.topicID] = append(byTopic[k.topicID], slotActivitySnapshot{
			agentID:     k.agentID,
			channel:     s.effectiveChannel(),
			activity:    s.lastActivity,
			recentTools: toolsCopy,
			recentPaths: append([]string(nil), s.recentPaths...),
			liveTail:    s.liveTail,
			startedAt:   s.startedAt,
			lastEventAt: s.lastEventAt,
		})
	}
	for tid := range byTopic {
		sort.Slice(byTopic[tid], func(i, j int) bool {
			return byTopic[tid][i].agentID < byTopic[tid][j].agentID
		})
	}
	return byTopic
}

func (e *Engine) materializeActiveAgents(snaps []slotActivitySnapshot, agentNames map[string]string, includeDetail bool) []ActiveAgentSnapshot {
	if len(snaps) == 0 {
		return nil
	}
	out := make([]ActiveAgentSnapshot, 0, len(snaps))
	for _, s := range snaps {
		name := agentNames[s.agentID]
		if name == "" {
			name = s.agentID
		}
		item := ActiveAgentSnapshot{
			AgentID:     s.agentID,
			DisplayName: name,
			Channel:     s.channel,
			Activity:    s.activity,
			StartedAt:   s.startedAt,
		}
		if !s.lastEventAt.IsZero() {
			ts := s.lastEventAt
			item.LastEventAt = &ts
		}
		if includeDetail {
			item.RecentTools = s.recentTools
			item.LiveTail = s.liveTail
		}
		out = append(out, item)
	}
	return out
}

// ListPeerTopics returns topics across the current Clowder instance with real-time active agent
// snapshots, prioritized by (same project + active) > active > same project > recent.
func (e *Engine) ListPeerTopics(ctx context.Context, opts ListPeerTopicsOptions) ([]PeerTopicSummary, error) {
	topics, err := e.store.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	latestMsgs, err := e.store.LatestPublicMessagesByTopic(ctx)
	if err != nil {
		return nil, err
	}

	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	currentPaths := collectTopicProjectPaths(topics, opts.CurrentTopicID)
	rsiParentID := findRSISiblingParentID(topics, opts.CurrentTopicID)
	activeByTopic := e.snapshotActiveByTopic()

	summaries := make([]PeerTopicSummary, 0, len(topics))
	for _, t := range topics {
		if rsiParentID != "" && t.ID != opts.CurrentTopicID && t.SourceTopicID == rsiParentID {
			continue
		}
		if summary, ok := e.buildPeerTopicSummary(t, opts, currentPaths, activeByTopic, agentNames, latestMsgs); ok {
			summaries = append(summaries, summary)
		}
	}

	sort.SliceStable(summaries, func(i, j int) bool {
		pi := peerTopicRank(summaries[i])
		pj := peerTopicRank(summaries[j])
		if pi != pj {
			return pi < pj
		}
		return summaries[i].UpdatedAt.After(summaries[j].UpdatedAt)
	})

	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if len(summaries) > limit {
		summaries = summaries[:limit]
	}
	return summaries, nil
}

func findRSISiblingParentID(topics []store.Topic, currentTopicID string) string {
	curID := strings.TrimSpace(currentTopicID)
	if curID == "" {
		return ""
	}
	byID := make(map[string]store.Topic, len(topics))
	for _, t := range topics {
		byID[t.ID] = t
	}
	cur, ok := byID[curID]
	if !ok || strings.TrimSpace(cur.SourceTopicID) == "" {
		return ""
	}
	if parent, ok := byID[cur.SourceTopicID]; ok && parent.EndlessMode {
		return parent.ID
	}
	return ""
}

func collectTopicProjectPaths(topics []store.Topic, currentTopicID string) map[string]struct{} {
	currentPaths := map[string]struct{}{}
	curID := strings.TrimSpace(currentTopicID)
	if curID == "" {
		return currentPaths
	}
	for _, t := range topics {
		if t.ID == curID {
			for _, p := range t.Projects {
				if key := procutil.PathKey(p.Path); key != "" {
					currentPaths[key] = struct{}{}
				}
			}
			break
		}
	}
	return currentPaths
}

func (e *Engine) buildPeerTopicSummary(
	t store.Topic,
	opts ListPeerTopicsOptions,
	currentPaths map[string]struct{},
	activeByTopic map[string][]slotActivitySnapshot,
	agentNames map[string]string,
	latestMsgs map[string]store.Message,
) (PeerTopicSummary, bool) {
	isCurrent := opts.CurrentTopicID != "" && t.ID == opts.CurrentTopicID
	if isCurrent && !opts.IncludeCurrent {
		return PeerTopicSummary{}, false
	}

	activeAgents := e.materializeActiveAgents(activeByTopic[t.ID], agentNames, false)
	sameProject := false
	projNames := make([]string, 0, len(t.Projects))
	projPaths := make([]string, 0, len(t.Projects))
	for _, p := range t.Projects {
		if p.Name != "" {
			projNames = append(projNames, p.Name)
		}
		if p.Path != "" {
			projPaths = append(projPaths, p.Path)
		}
		if _, ok := currentPaths[procutil.PathKey(p.Path)]; ok {
			sameProject = true
		}
	}

	if opts.OnlyActive && len(activeAgents) == 0 {
		return PeerTopicSummary{}, false
	}
	if opts.OnlySameProject && !sameProject {
		return PeerTopicSummary{}, false
	}

	status := t.Status
	if len(activeAgents) > 0 {
		status = store.TopicWorking
	}

	var lastSummary *PeerMessageSummary
	if m, ok := latestMsgs[t.ID]; ok {
		s := summarizePeerMessage(m, agentNames, 140)
		lastSummary = &s
	}

	return PeerTopicSummary{
		TopicID:      t.ID,
		Title:        t.Title,
		Status:       status,
		StatusNote:   t.StatusNote,
		Projects:     projNames,
		ProjectPaths: projPaths,
		SameProject:  sameProject,
		IsCurrent:    isCurrent,
		LeadAgentID:  t.LeadAgentID,
		ActiveAgents: activeAgents,
		LastMessage:  lastSummary,
		UpdatedAt:    t.UpdatedAt,
	}, true
}

func peerTopicRank(s PeerTopicSummary) int {
	active := len(s.ActiveAgents) > 0
	switch {
	case s.SameProject && active:
		return 0
	case active:
		return 1
	case s.SameProject:
		return 2
	default:
		return 3
	}
}

// PeekTopic returns live execution snapshots and recent visible messages for a target topic.
func (e *Engine) PeekTopic(ctx context.Context, topicID, viewerAgentID, viewerTopicID string, limit int) (TopicPeek, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return TopicPeek{}, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return TopicPeek{}, err
	}
	agentNames := make(map[string]string, len(agents))
	for _, a := range agents {
		agentNames[a.ID] = a.DisplayName
	}

	if limit <= 0 {
		limit = 8
	}
	if limit > 30 {
		limit = 30
	}
	// Fetch extra rows so filtering out private DMs or empty streaming placeholders still yields up to `limit`.
	rawMsgs, err := e.store.ListRecentMessages(ctx, topicID, limit*3)
	if err != nil {
		return TopicPeek{}, err
	}

	visible := make([]PeerMessageSummary, 0, limit)
	for _, m := range rawMsgs {
		if m.Status == store.StatusStreaming && strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 {
			continue
		}
		if strings.TrimSpace(m.Content) == "" && len(m.Attachments) == 0 {
			continue
		}
		if m.Channel == store.ChannelDM && !dmVisibleToPeerViewer(m, viewerAgentID, viewerTopicID) {
			continue
		}
		visible = append(visible, summarizePeerMessage(m, agentNames, 500))
	}
	if len(visible) > limit {
		visible = visible[len(visible)-limit:]
	}

	activeByTopic := e.snapshotActiveByTopic()
	activeAgents := e.materializeActiveAgents(activeByTopic[tp.ID], agentNames, true)
	status := tp.Status
	if len(activeAgents) > 0 {
		status = store.TopicWorking
	}

	projNames := make([]string, 0, len(tp.Projects))
	projPaths := make([]string, 0, len(tp.Projects))
	for _, p := range tp.Projects {
		if p.Name != "" {
			projNames = append(projNames, p.Name)
		}
		if p.Path != "" {
			projPaths = append(projPaths, p.Path)
		}
	}

	return TopicPeek{
		TopicID:        tp.ID,
		Title:          tp.Title,
		Status:         status,
		StatusNote:     tp.StatusNote,
		Projects:       projNames,
		ProjectPaths:   projPaths,
		LeadAgentID:    tp.LeadAgentID,
		ActiveAgents:   activeAgents,
		RecentMessages: visible,
		UpdatedAt:      tp.UpdatedAt,
	}, nil
}

// SameProjectActivePeers returns currently running sibling topics that share at least one project
// directory with currentTopic. Zero SQL queries are issued when no other topic is active.
func (e *Engine) SameProjectActivePeers(ctx context.Context, currentTopic store.Topic, agentNames map[string]string) []ConcurrentPeerHint {
	if len(currentTopic.Projects) == 0 {
		return nil
	}
	activeByTopic := e.snapshotActiveByTopic()
	if len(activeByTopic) == 0 {
		return nil
	}

	otherActiveIDs := make([]string, 0, len(activeByTopic))
	for tid := range activeByTopic {
		if tid != currentTopic.ID {
			otherActiveIDs = append(otherActiveIDs, tid)
		}
	}
	if len(otherActiveIDs) == 0 {
		return nil
	}
	sort.Strings(otherActiveIDs)

	curPaths := map[string]struct{}{}
	for _, p := range currentTopic.Projects {
		if key := procutil.PathKey(p.Path); key != "" {
			curPaths[key] = struct{}{}
		}
	}
	if len(curPaths) == 0 {
		return nil
	}

	var hints []ConcurrentPeerHint
	hideRSISiblings := false
	siblingsChecked := false
	currentParentID := strings.TrimSpace(currentTopic.SourceTopicID)
	worktreeActivity := func(paths []string) string {
		for _, p := range slices.Backward(paths) {
			if !slices.ContainsFunc(currentTopic.Projects, func(proj store.Project) bool { return procutil.HasPathPrefix(p, proj.Path) }) {
				for dir, n := filepath.Clean(p), 0; n < 5; n, dir = n+1, filepath.Dir(dir) {
					if info, err := os.Stat(filepath.Join(dir, ".git")); err == nil && !info.IsDir() {
						return fmt.Sprintf("%s (%s)", i18n.Pick(e.resolvedLocale(ctx), "独立 worktree", "isolated worktree"), filepath.Base(dir))
					}
				}
			}
		}
		return ""
	}
	for _, tid := range otherActiveIDs {
		tp, err := e.store.GetTopic(ctx, tid)
		if err != nil || tp.Archived {
			continue
		}
		shared := false
		for _, p := range tp.Projects {
			if _, ok := curPaths[procutil.PathKey(p.Path)]; ok {
				shared = true
				break
			}
		}
		if !shared {
			continue
		}
		if !siblingsChecked {
			siblingsChecked = true
			if currentParentID != "" {
				if parent, pErr := e.store.GetTopic(ctx, currentParentID); pErr == nil && parent.EndlessMode {
					hideRSISiblings = true
				}
			}
		}
		if hideRSISiblings && strings.TrimSpace(tp.SourceTopicID) == currentParentID {
			continue
		}
		for i := range activeByTopic[tid] {
			activeByTopic[tid][i].activity = worktreeActivity(activeByTopic[tid][i].recentPaths)
		}
		hints = append(hints, ConcurrentPeerHint{
			TopicID:      tp.ID,
			Title:        tp.Title,
			ActiveAgents: e.materializeActiveAgents(activeByTopic[tid], agentNames, false),
		})
		if len(hints) >= maxConcurrentHints {
			break
		}
	}
	return hints
}

func dmVisibleToPeerViewer(m store.Message, viewerAgentID, viewerTopicID string) bool {
	if viewerAgentID == "" {
		return false
	}
	// Viewing own topic: normal visibility rule.
	if viewerTopicID == "" || viewerTopicID == m.TopicID {
		return dmVisibleToAgent(m, viewerAgentID)
	}
	// Viewing another topic: only cross-topic DMs exchanged directly with (viewerTopicID, viewerAgentID).
	if m.PeerTopicID != viewerTopicID {
		return false
	}
	if m.PeerDirection == store.PeerDirIn {
		return m.AgentID == viewerAgentID
	}
	if m.PeerDirection == store.PeerDirOut {
		return m.RecipientAgentID == viewerAgentID
	}
	return false
}

// dmVisibleToAgent determines whether an agent inside m.TopicID should see DM message m.
func dmVisibleToAgent(m store.Message, agentID string) bool {
	if agentID == "" {
		return false
	}
	switch m.PeerDirection {
	case store.PeerDirOut:
		// Outbound cross-topic DM copy stored in sender's topic: only sender in this topic owns it.
		return m.AgentID == agentID
	case store.PeerDirIn:
		// Inbound cross-topic DM stored in recipient's topic: only recipient in this topic owns it.
		return m.RecipientAgentID == agentID
	default:
		// Same-topic DM: visible to both sender and recipient.
		return m.AgentID == agentID || m.RecipientAgentID == agentID
	}
}

func summarizePeerMessage(m store.Message, agentNames map[string]string, maxRunes int) PeerMessageSummary {
	sender := "用户"
	if m.SenderType == store.SenderUser && m.SenderName != "" {
		sender = m.SenderName
	} else if m.SenderType == store.SenderAgent {
		if n := agentNames[m.AgentID]; n != "" {
			sender = n
		} else if m.AgentID != "" {
			sender = m.AgentID
		}
	} else if m.SenderType == store.SenderSystem {
		sender = "系统"
	}
	ch := m.Channel
	if ch == "" {
		ch = store.ChannelPublic
	}
	return PeerMessageSummary{
		Seq:              m.Seq,
		Sender:           sender,
		AgentID:          m.AgentID,
		RecipientAgentID: m.RecipientAgentID,
		Channel:          ch,
		PeerTopicID:      m.PeerTopicID,
		PeerTopicTitle:   m.PeerTopicTitle,
		PeerDirection:    m.PeerDirection,
		Content:          truncateHeadTail(strings.TrimSpace(m.Content), maxRunes),
		Attachments:      m.Attachments,
		Status:           m.Status,
		CreatedAt:        m.CreatedAt,
	}
}

func cleanProjectPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	return filepath.Clean(p)
}

const maxToolActivityRunes = 64

func summarizeToolActivity(toolName, rawInput string) string {
	name := collapseWhitespace(toolName)
	if name == "" {
		name = "工具"
	}
	raw := strings.TrimSpace(rawInput)
	if raw == "" {
		return truncateRunes(name, maxToolActivityRunes)
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil {
		for _, k := range []string{"Role", "role", "subagent_type", "agentPath"} {
			if v, ok := obj[k].(string); ok {
				if role := collapseWhitespace(v); role != "" {
					return truncateRunes("子代理: "+role, maxToolActivityRunes)
				}
			}
		}
		for _, k := range []string{"file_path", "path", "filepath", "file", "target_file", "Path", "TargetFile"} {
			if v, ok := obj[k].(string); ok {
				if p := strings.TrimSpace(v); p != "" {
					return formatToolActivityPair(name, filepath.Base(p))
				}
			}
		}
		for _, k := range []string{"command", "cmd", "CommandLine", "pattern", "query", "url", "description"} {
			if v, ok := obj[k].(string); ok {
				if compact := collapseWhitespace(v); compact != "" {
					return formatToolActivityPair(name, compact)
				}
			}
		}
	}
	return truncateRunes(name, maxToolActivityRunes)
}

func formatToolActivityPair(name, detail string) string {
	detail = collapseWhitespace(detail)
	if detail == "" {
		return truncateRunes(name, maxToolActivityRunes)
	}
	lowerName, lowerDetail := strings.ToLower(name), strings.ToLower(detail)
	switch {
	case lowerName == lowerDetail || strings.HasPrefix(lowerDetail, lowerName):
		return truncateRunes(detail, maxToolActivityRunes)
	case strings.Contains(lowerName, lowerDetail):
		if utf8.RuneCountInString(name) <= maxToolActivityRunes {
			return name
		}
		return truncateRunes(detail, maxToolActivityRunes)
	default:
		shortName := truncateRunes(name, 20)
		rem := maxToolActivityRunes - utf8.RuneCountInString(shortName) - 2
		if rem < 12 {
			return truncateRunes(name, maxToolActivityRunes)
		}
		return shortName + ": " + truncateRunes(detail, rem)
	}
}

func tailRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || len(s) <= max {
		return s
	}
	idx := len(s)
	count := 0
	for idx > 0 && count < max {
		_, size := utf8.DecodeLastRuneInString(s[:idx])
		idx -= size
		count++
	}
	if idx == 0 {
		return s
	}
	return "…" + s[idx:]
}

func isSubagentToolName(toolName string) bool {
	norm := strings.ToLower(strings.TrimSpace(toolName))
	norm = strings.TrimPrefix(norm, "run ")
	norm = strings.ReplaceAll(norm, "-", "_")
	norm = strings.ReplaceAll(norm, " ", "_")
	return norm == "invoke_subagent" ||
		norm == "agent" ||
		norm == "task" ||
		norm == "subagent" ||
		norm == "sub_agent" ||
		norm == "spawn_agent" ||
		norm == "spawnagent" ||
		strings.HasPrefix(norm, "subagent:") ||
		strings.HasPrefix(norm, "collab_")
}

func lastNonEmptyLine(s string) string {
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if t := strings.TrimSpace(lines[i]); t != "" {
			return t
		}
	}
	return ""
}
