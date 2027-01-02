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
// associated with a topic, together with the paths used to attribute worktrees.
type WorktreeAgentSignal struct {
	TopicID     string
	TopicTitle  string
	AgentID     string
	DisplayName string
	Adapter     string
	Working     bool
	Activity    string
	Roots       []string      // The topic's own project paths, set for live agents only.
	Paths       []string      // Touched in the running turn: keeps a worktree from being removed, never claims it.
	Uses        []WorktreeUse // Recent tool calls, oldest first. Counting them tells real work from a glance.
	UpdatedAt   time.Time
}

// WorktreeUse is one tool call that named any path.
type WorktreeUse struct {
	Paths   []string
	Created []string // `git worktree add` targets.
}

type worktreeSigKey struct {
	topicID string
	agentID string
}

type rawLiveWorktreeSlot struct {
	topicID  string
	agentID  string
	activity string
	paths    []string
}

var (
	reShellCD  = regexp.MustCompile(`(?m)(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))`)
	reGitDashC = regexp.MustCompile(`\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))`)
	// Anchored where a shell starts a command, so quoting or printing the text does not count.
	reGitWorktreeAdd  = regexp.MustCompile(`(?m)(?:^|[;&|(]|\s-l?c\s+["'])\s*git\s+(?:-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+)?worktree\s+add\s+(?:-[bB]\s+\S+\s+|-\S+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|"'-][^\s;&|"']*))`)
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

// resolveCommandPath also accepts bare relative paths, for arguments known to be paths.
func resolveCommandPath(raw, cwd string) string {
	if !filepath.IsAbs(raw) {
		raw = "./" + raw
	}
	return resolveCandidatePath(raw, cwd)
}

func extractPathsFromCommand(cmdText, cwd string) []string {
	cmdText = strings.TrimSpace(cmdText)
	if cmdText == "" || (!strings.ContainsAny(cmdText, `/\`) && !strings.Contains(cmdText, "..")) {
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
	extractMatches(reParentPathToken)
	extractMatches(reWinAbsPathToken)
	extractMatches(reAbsPathToken)
	return out
}

// extractPathsFromToolInput returns the paths a tool call named and the worktrees its command created.
func extractPathsFromToolInput(rawInput, cwd string) (paths, created []string) {
	raw := strings.TrimSpace(rawInput)
	if raw == "" {
		return nil, nil
	}
	commands := []string{raw} // Plain command or path unless the input is JSON.
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil {
		commands = nil
		for _, k := range []string{
			"file_path", "path", "filepath", "file", "target_file",
			"workdir", "cwd", "directory", "dir",
			"AbsolutePath", "Path", "TargetFile", "SearchDirectory", "Cwd",
		} {
			if v, ok := obj[k].(string); ok {
				if p := resolveCandidatePath(v, cwd); p != "" {
					paths = appendRecentPaths(paths, []string{p}, 0)
				}
			}
		}
		for _, k := range []string{"command", "cmd", "CommandLine", "script"} {
			if v, ok := obj[k].(string); ok {
				commands = append(commands, v)
			}
		}
	}
	for _, cmd := range commands {
		paths = appendRecentPaths(paths, extractPathsFromCommand(cmd, cwd), 0)
		if !strings.Contains(cmd, "worktree") {
			continue
		}
		for _, m := range reGitWorktreeAdd.FindAllStringSubmatch(cmd, -1) {
			base := cwd
			if dir := m[1] + m[2] + m[3]; dir != "" {
				base = resolveCommandPath(dir, cwd)
			}
			if p := resolveCommandPath(m[4]+m[5]+m[6], base); p != "" {
				created = append(created, p)
				paths = appendRecentPaths(paths, []string{p}, 0)
			}
		}
	}
	return paths, created
}

// PrepareWorktreeSignals reads history once per request when includeHistory is true.
// The returned function overlays current busy slots each time attribution or removal is checked.
func (e *Engine) PrepareWorktreeSignals(ctx context.Context, projectRoots []string, includeHistory bool) (func() ([]WorktreeAgentSignal, error), error) {
	if e == nil || e.store == nil {
		return nil, errors.New("worktree signals unavailable")
	}

	var agentMap map[string]store.Agent
	ensureAgentMap := func() (map[string]store.Agent, error) {
		if agentMap != nil {
			return agentMap, nil
		}
		agents, err := e.listResolvedAgents(ctx)
		if err != nil {
			return nil, err
		}
		agentMap = make(map[string]store.Agent, len(agents))
		for _, a := range agents {
			agentMap[a.ID] = a
		}
		return agentMap, nil
	}

	history := map[worktreeSigKey]*WorktreeAgentSignal{}
	if includeHistory && len(projectRoots) > 0 {
		relatedTopics, err := e.findRelatedWorktreeTopics(ctx, projectRoots)
		if err != nil {
			return nil, err
		}
		if len(relatedTopics) > 0 {
			am, err := ensureAgentMap()
			if err != nil {
				return nil, err
			}
			if err := e.mergeHistoricalWorktreeSignals(ctx, relatedTopics, am, history); err != nil {
				return nil, err
			}
		}
	}

	topicCache := map[string]store.Topic{}
	return func() ([]WorktreeAgentSignal, error) {
		signalsByKey := map[worktreeSigKey]*WorktreeAgentSignal{}
		if err := e.collectLiveWorktreeSignals(ctx, topicCache, ensureAgentMap, signalsByKey); err != nil {
			return nil, err
		}
		for key, old := range history {
			if live := signalsByKey[key]; live != nil {
				live.Uses = old.Uses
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

func matchWorktreeProjectIDs(projects []store.Project, rootSet map[string]struct{}) []string {
	var matched []string
	for _, p := range projects {
		if procutil.IsUNCOrDevicePath(p.Path) {
			continue
		}
		cp := cleanProjectPath(p.Path)
		if _, ok := rootSet[procutil.PathKey(cp)]; ok {
			matched = append(matched, p.ID)
			continue
		}
		if eval, err := procutil.EvalPath(cp); err == nil {
			if _, ok := rootSet[procutil.PathKey(filepath.Clean(eval))]; ok {
				matched = append(matched, p.ID)
			}
		}
	}
	return matched
}

func (e *Engine) findRelatedWorktreeTopics(ctx context.Context, projectRoots []string) ([]store.WorktreeSignalTopic, error) {
	rootSet := buildWorktreeRootSet(projectRoots)
	if len(rootSet) == 0 {
		return nil, nil
	}
	projects, err := e.store.ListProjects(ctx)
	if err != nil {
		return nil, err
	}
	matchedProjectIDs := matchWorktreeProjectIDs(projects, rootSet)
	if len(matchedProjectIDs) == 0 {
		return nil, nil
	}
	return e.store.ListWorktreeSignalTopics(ctx, matchedProjectIDs, maxHistoryTopicsScan)
}

func (e *Engine) collectLiveWorktreeSignals(
	ctx context.Context, topicMap map[string]store.Topic,
	ensureAgentMap func() (map[string]store.Agent, error),
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) error {
	liveSlots := e.liveWorktreeSlots()
	if len(liveSlots) == 0 {
		return nil
	}
	agentMap, err := ensureAgentMap()
	if err != nil {
		return err
	}
	var missingIDs []string
	seenMissing := map[string]struct{}{}
	for _, ls := range liveSlots {
		if _, ok := topicMap[ls.topicID]; !ok {
			if _, queued := seenMissing[ls.topicID]; !queued {
				seenMissing[ls.topicID] = struct{}{}
				missingIDs = append(missingIDs, ls.topicID)
			}
		}
	}
	if len(missingIDs) > 0 {
		loaded, err := e.store.ListWorktreeLiveTopicsByIDs(ctx, missingIDs)
		if err != nil {
			return err
		}
		for id, tp := range loaded {
			topicMap[id] = tp
		}
	}

	for _, ls := range liveSlots {
		tp, ok := topicMap[ls.topicID]
		if !ok {
			continue
		}
		ag := agentMap[ls.agentID]
		displayName := ag.DisplayName
		if displayName == "" {
			displayName = ls.agentID
		}
		var roots []string
		for _, p := range tp.Projects {
			if cp := cleanProjectPath(p.Path); cp != "" {
				roots = append(roots, cp)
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
			Roots:       roots,
			Paths:       ls.paths,
			UpdatedAt:   time.Now().UTC(),
		}
	}
	return nil
}

func (e *Engine) mergeHistoricalWorktreeSignals(
	ctx context.Context,
	relatedTopics []store.WorktreeSignalTopic,
	agentMap map[string]store.Agent,
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) error {
	for _, tp := range relatedTopics {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Only the newest maxHistoryMsgsPerScan messages can contribute worktree signals;
		// read that bounded window via the (topic_id, seq) index with slim agent projection.
		msgs, mErr := e.store.ListRecentWorktreeSignalMessages(ctx, tp.ID, maxHistoryMsgsPerScan)
		if mErr != nil {
			return mErr
		}
		if len(msgs) == 0 {
			continue
		}
		primaryCwd := cleanProjectPath(tp.PrimaryProjectPath)
		for i := 0; i < len(msgs); i++ {
			mergeMessageWorktreeSignal(tp, msgs[i], primaryCwd, agentMap, signalsByKey)
		}
	}
	return nil
}

func mergeMessageWorktreeSignal(
	tp store.WorktreeSignalTopic,
	m store.WorktreeSignalMessage,
	primaryCwd string,
	agentMap map[string]store.Agent,
	signalsByKey map[worktreeSigKey]*WorktreeAgentSignal,
) {
	if m.AgentID == "" {
		return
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
		}
		signalsByKey[key] = sig
	}
	sig.UpdatedAt = m.CreatedAt // Messages arrive oldest first.
	for _, te := range m.ToolUses {
		if paths, created := extractPathsFromToolInput(te.Input, primaryCwd); len(paths) > 0 {
			sig.Uses = append(sig.Uses, WorktreeUse{Paths: paths, Created: created})
		}
	}
}
