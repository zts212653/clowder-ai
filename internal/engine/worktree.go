package engine

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxRecentPathsPerSlot = 16
	maxHistoryTopicsScan  = 24
	maxHistoryMsgsPerScan = 16
)

// WorktreeAgentSignal captures either a live active agent or a recent historical agent
// associated with a topic, together with paths/text hints used to attribute worktrees.
type WorktreeAgentSignal struct {
	TopicID     string
	TopicTitle  string
	AgentID     string
	DisplayName string
	Adapter     string
	Working     bool
	Activity    string
	Paths       []string
	TextHints   []string
	UpdatedAt   time.Time
}

type worktreeSigKey struct {
	topicID string
	agentID string
}

type rawLiveWorktreeSlot struct {
	topicID   string
	agentID   string
	activity  string
	paths     []string
	startedAt time.Time
}

var (
	reShellCD         = regexp.MustCompile(`(?m)(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))`)
	reGitDashC        = regexp.MustCompile(`\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))`)
	reGitWorktreeAdd  = regexp.MustCompile(`\bgit\s+worktree\s+add\s+(?:(?:-b|-B)\s+\S+\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|-][^\s;&|]*))`)
	reAbsPathToken    = regexp.MustCompile(`(?:^|[\s"'(=:\x60])(/[^\s"'<>|;&,\x60\)\]]+)`)
	reWinAbsPathToken = regexp.MustCompile(`(?:^|[\s"'(\x60=])([A-Za-z]:[\\/][^\s"'<>|;&,\x60\)\]]+)`)
	reParentPathToken = regexp.MustCompile(`(?:^|[\s"'(=:\x60])(\.\.[\\/][^\s"'<>|;&,\x60\)\]]+)`)
)

func appendRecentPaths(existing, added []string, limit int) []string {
	if len(added) == 0 {
		return existing
	}
	out := append([]string(nil), existing...)
	for _, p := range added {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		// Move to end if already present so the tail always reflects the most recent path.
		for i := 0; i < len(out); i++ {
			if out[i] == p {
				out = append(out[:i], out[i+1:]...)
				break
			}
		}
		out = append(out, p)
	}
	if limit > 0 && len(out) > limit {
		out = append([]string(nil), out[len(out)-limit:]...)
	}
	return out
}

func resolveCandidatePath(raw, cwd string) string {
	raw = strings.TrimSpace(raw)
	raw = strings.Trim(raw, `"'`+"`")
	if raw == "" || strings.HasPrefix(raw, "-") || strings.Contains(raw, "://") || procutil.IsUNCOrDevicePath(raw) {
		return ""
	}
	if filepath.IsAbs(raw) {
		cleaned := filepath.Clean(raw)
		if procutil.IsUNCOrDevicePath(cleaned) {
			return ""
		}
		return cleaned
	}
	if cwd != "" && (strings.HasPrefix(raw, "../") || strings.HasPrefix(raw, `..\`) || raw == ".." || strings.HasPrefix(raw, "./") || strings.HasPrefix(raw, `.\`)) {
		cleaned := filepath.Clean(filepath.Join(cwd, raw))
		if procutil.IsUNCOrDevicePath(cleaned) {
			return ""
		}
		return cleaned
	}
	return ""
}

func extractPathsFromCommand(cmdText, cwd string) []string {
	cmdText = strings.TrimSpace(cmdText)
	if cmdText == "" {
		return nil
	}
	var out []string
	add := func(raw string) {
		if p := resolveCandidatePath(raw, cwd); p != "" {
			out = appendRecentPaths(out, []string{p}, 0)
		}
	}
	extractMatches := func(re *regexp.Regexp) {
		for _, m := range re.FindAllStringSubmatch(cmdText, -1) {
			for i := 1; i < len(m); i++ {
				if strings.TrimSpace(m[i]) != "" {
					add(m[i])
					break
				}
			}
		}
	}
	extractMatches(reShellCD)
	extractMatches(reGitDashC)
	extractMatches(reGitWorktreeAdd)
	extractMatches(reParentPathToken)
	extractMatches(reWinAbsPathToken)
	extractMatches(reAbsPathToken)
	return out
}

func extractPathsFromToolInput(toolName, rawInput, cwd string) []string {
	raw := strings.TrimSpace(rawInput)
	if raw == "" {
		return nil
	}
	var out []string
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil {
		for _, k := range []string{
			"file_path", "path", "filepath", "file", "target_file",
			"workdir", "cwd", "directory", "dir",
			"AbsolutePath", "Path", "TargetFile", "SearchDirectory", "Cwd",
		} {
			if v, ok := obj[k].(string); ok {
				if p := resolveCandidatePath(v, cwd); p != "" {
					out = appendRecentPaths(out, []string{p}, 0)
				}
			}
		}
		for _, k := range []string{"command", "cmd", "CommandLine", "script"} {
			if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
				out = appendRecentPaths(out, extractPathsFromCommand(v, cwd), 0)
			}
		}
		return out
	}
	// Fallback for non-JSON plain command/path inputs.
	return extractPathsFromCommand(raw, cwd)
}

// PrepareWorktreeSignals reads history once per request. The returned function
// overlays current busy slots each time a removal is checked.
func (e *Engine) PrepareWorktreeSignals(ctx context.Context, projectRoots []string) (func() ([]WorktreeAgentSignal, error), error) {
	if e == nil || e.store == nil {
		return nil, errors.New("worktree signals unavailable")
	}
	rootSet := buildWorktreeRootSet(projectRoots)

	topics, err := e.store.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	agents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	agentMap := make(map[string]store.Agent, len(agents))
	for _, a := range agents {
		agentMap[a.ID] = a
	}

	topicMap, relatedTopics := selectRelatedWorktreeTopics(topics, rootSet)
	history := map[worktreeSigKey]*WorktreeAgentSignal{}
	if err := e.mergeHistoricalWorktreeSignals(ctx, relatedTopics, agentMap, history); err != nil {
		return nil, err
	}
	return func() ([]WorktreeAgentSignal, error) {
		signalsByKey := map[worktreeSigKey]*WorktreeAgentSignal{}
		if err := e.collectLiveWorktreeSignals(ctx, topicMap, agentMap, signalsByKey); err != nil {
			return nil, err
		}
		for key, old := range history {
			if live := signalsByKey[key]; live != nil {
				live.Paths = appendRecentPaths(old.Paths, live.Paths, maxRecentPathsPerSlot*2)
				live.TextHints = old.TextHints
			} else {
				signalsByKey[key] = old
			}
		}
		out := make([]WorktreeAgentSignal, 0, len(signalsByKey))
		for _, sig := range signalsByKey {
			out = append(out, *sig)
		}
		// Deterministic order: working first, then most recently updated.
		sort.Slice(out, func(i, j int) bool {
			if out[i].Working != out[j].Working {
				return out[i].Working
			}
			if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
				return out[i].UpdatedAt.After(out[j].UpdatedAt)
			}
			return out[i].TopicID < out[j].TopicID
		})
		return out, nil
	}, nil
}

func buildWorktreeRootSet(projectRoots []string) map[string]struct{} {
	rootSet := map[string]struct{}{}
	for _, r := range projectRoots {
		if procutil.IsUNCOrDevicePath(r) {
			continue
		}
		if c := cleanProjectPath(r); c != "" {
			rootSet[procutil.PathKey(c)] = struct{}{}
			if !procutil.IsUNCOrDevicePath(c) {
				if eval, err := procutil.EvalPath(c); err == nil && eval != "" {
					rootSet[procutil.PathKey(filepath.Clean(eval))] = struct{}{}
				}
			}
		}
	}
	return rootSet
}

func selectRelatedWorktreeTopics(topics []store.Topic, rootSet map[string]struct{}) (map[string]store.Topic, []store.Topic) {
	topicMap := make(map[string]store.Topic, len(topics))
	relatedTopics := make([]store.Topic, 0, len(topics))
	for _, tp := range topics {
		topicMap[tp.ID] = tp
		matched := false
		for _, p := range tp.Projects {
			if procutil.IsUNCOrDevicePath(p.Path) {
				continue
			}
			cp := cleanProjectPath(p.Path)
			if _, ok := rootSet[procutil.PathKey(cp)]; ok {
				matched = true
				break
			}
			if !procutil.IsUNCOrDevicePath(cp) {
				if eval, err := procutil.EvalPath(cp); err == nil {
					if _, ok := rootSet[procutil.PathKey(filepath.Clean(eval))]; ok {
						matched = true
						break
					}
				}
			}
		}
		if matched {
			relatedTopics = append(relatedTopics, tp)
		}
	}

	// Sort related topics newest first so history scan stays bounded and fast.
	sort.Slice(relatedTopics, func(i, j int) bool {
		return relatedTopics[i].UpdatedAt.After(relatedTopics[j].UpdatedAt)
	})
	if len(relatedTopics) > maxHistoryTopicsScan {
		relatedTopics = relatedTopics[:maxHistoryTopicsScan]
	}
	return topicMap, relatedTopics
}

func (e *Engine) collectLiveWorktreeSignals(
	ctx context.Context, topicMap map[string]store.Topic,
	agentMap map[string]store.Agent,
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) error {
	e.mu.Lock()
	var liveSlots []rawLiveWorktreeSlot
	for k, s := range e.slots {
		if !s.busy {
			continue
		}
		var pathsCopy []string
		if len(s.recentPaths) > 0 {
			pathsCopy = append([]string(nil), s.recentPaths...)
		}
		liveSlots = append(liveSlots, rawLiveWorktreeSlot{
			topicID:   k.topicID,
			agentID:   k.agentID,
			activity:  s.lastActivity,
			paths:     pathsCopy,
			startedAt: s.startedAt,
		})
	}
	e.mu.Unlock()

	for _, ls := range liveSlots {
		tp, ok := topicMap[ls.topicID]
		if !ok {
			var err error
			tp, err = e.store.GetTopic(ctx, ls.topicID)
			if err != nil {
				return err
			}
			topicMap[ls.topicID] = tp
		}
		ag := agentMap[ls.agentID]
		displayName := ag.DisplayName
		if displayName == "" {
			displayName = ls.agentID
		}
		paths := append([]string(nil), ls.paths...)
		// Include the topic's own mounted project path as lowest-priority fallback.
		for _, p := range tp.Projects {
			if cp := cleanProjectPath(p.Path); cp != "" {
				paths = append([]string{cp}, paths...)
			}
		}
		signalsByKey[worktreeSigKey{topicID: ls.topicID, agentID: ls.agentID}] = &WorktreeAgentSignal{
			TopicID:     tp.ID,
			TopicTitle:  tp.Title,
			AgentID:     ls.agentID,
			DisplayName: displayName,
			Adapter:     ag.Adapter,
			Working:     true,
			Activity:    ls.activity,
			Paths:       paths,
			UpdatedAt:   time.Now().UTC(),
		}
	}
	return nil
}

func (e *Engine) mergeHistoricalWorktreeSignals(
	ctx context.Context,
	relatedTopics []store.Topic,
	agentMap map[string]store.Agent,
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) error {
	for _, tp := range relatedTopics {
		// Only the newest maxHistoryMsgsPerScan messages can contribute worktree signals;
		// read that bounded window via the (topic_id, seq) index instead of loading all history.
		msgs, mErr := e.store.ListRecentMessages(ctx, tp.ID, maxHistoryMsgsPerScan)
		if mErr != nil {
			return mErr
		}
		if len(msgs) == 0 {
			continue
		}
		primaryCwd := ""
		if len(tp.Projects) > 0 {
			primaryCwd = cleanProjectPath(tp.Projects[0].Path)
		}
		for i := 0; i < len(msgs); i++ {
			mergeMessageWorktreeSignal(tp, msgs[i], primaryCwd, agentMap, signalsByKey)
		}
	}
	return nil
}

func mergeMessageWorktreeSignal(
	tp store.Topic,
	m store.Message,
	primaryCwd string,
	agentMap map[string]store.Agent,
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) {
	if m.SenderType != store.SenderAgent || m.AgentID == "" {
		return
	}
	var msgPaths []string
	for _, te := range m.ToolEvents {
		if te.Type == "tool_use" && te.Input != "" {
			msgPaths = appendRecentPaths(msgPaths, extractPathsFromToolInput(te.ToolName, te.Input, primaryCwd), maxRecentPathsPerSlot)
		}
	}
	if contentPaths := extractPathsFromCommand(m.Content, primaryCwd); len(contentPaths) > 0 {
		msgPaths = appendRecentPaths(msgPaths, contentPaths, maxRecentPathsPerSlot)
	}

	key := worktreeSigKey{topicID: tp.ID, agentID: m.AgentID}
	sig, exists := signalsByKey[key]
	if !exists {
		ag := agentMap[m.AgentID]
		displayName := ag.DisplayName
		if displayName == "" {
			displayName = m.AgentID
		}
		sig = &WorktreeAgentSignal{
			TopicID:     tp.ID,
			TopicTitle:  tp.Title,
			AgentID:     m.AgentID,
			DisplayName: displayName,
			Adapter:     ag.Adapter,
			Working:     false,
			UpdatedAt:   m.CreatedAt,
		}
		signalsByKey[key] = sig
	}
	if len(msgPaths) > 0 {
		// Prepend historical paths before live paths so live paths keep highest recency.
		if sig.Working {
			sig.Paths = appendRecentPaths(msgPaths, sig.Paths, maxRecentPathsPerSlot*2)
		} else {
			sig.Paths = appendRecentPaths(sig.Paths, msgPaths, maxRecentPathsPerSlot)
		}
	}
	if strings.TrimSpace(m.Content) != "" {
		sig.TextHints = append(sig.TextHints, truncateRunes(m.Content, 320))
	}
	if !sig.Working && m.CreatedAt.After(sig.UpdatedAt) {
		sig.UpdatedAt = m.CreatedAt
	}
}
