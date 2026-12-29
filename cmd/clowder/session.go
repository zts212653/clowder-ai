package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type unifiedSessionHit struct {
	Source    string    `json:"source"`
	Kind      string    `json:"kind,omitempty"`
	KindLabel string    `json:"kindLabel,omitempty"`
	Ref       string    `json:"ref"`
	Title     string    `json:"title,omitempty"`
	Cwd       string    `json:"cwd,omitempty"`
	TurnIndex int       `json:"turnIndex"`
	Role      string    `json:"role"`
	Snippet   string    `json:"snippet"`
	Archived  bool      `json:"archived,omitempty"`
	Timestamp time.Time `json:"timestamp"`
}

func runSessionCLI(args []string, defaultDB string, out io.Writer) error {
	return runSessionCLIWithDirs(args, defaultDB, runtime.SessionScanDirs{}, out)
}

func runSessionCLIWithDirs(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	if data := os.Getenv("CLOWDER_DATA_PATH"); data != "" {
		defaultDB = data
	}
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printSessionUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "search":
		return runSessionSearchCLI(rest, defaultDB, dirs, out)
	case "read":
		return runSessionReadCLI(rest, defaultDB, dirs, out)
	default:
		printSessionUsage(out)
		return fmt.Errorf("unknown session subcommand %q (expected: search | read)", sub)
	}
}

func printSessionUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder session search [QUERY...] [--kind all|topic|friend|friend_thread|group|device] [--source all|clowder|claude|codex|agy|gemini] [--project PATH] [--since 7d] [--limit 20] [--include-tools] [--json]")
	fmt.Fprintln(w, "  clowder session read <ref> [--turns 10-15] [--max-chars 8000] [--signals] [--include-tools] [--json]")
	fmt.Fprintln(w, "    ref: clowder:<topicId> | friend:<nameOrId> | group:<nameOrId> | device:<nameOrId> | claude|codex|agy|gemini:<sessionId>")
}

func runSessionSearchCLI(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	fs := flag.NewFlagSet("session search", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "Clowder SQLite database path")
	sourceFlag := fs.String("source", "all", "source filter: all|clowder|claude|codex|agy|gemini")
	kindFlag := fs.String("kind", sessionKindAll, "session kind filter: all|topic|friend|friend_thread|group|device")
	projectFlag := fs.String("project", "", "optional project directory filter (default searches all local sessions)")
	sinceFlag := fs.String("since", "", "optional time window (e.g. 24h, 7d, 2026-12-01)")
	limitFlag := fs.Int("limit", 20, "maximum hits to return")
	includeTools := fs.Bool("include-tools", false, "include tool call summaries")
	asJSON := fs.Bool("json", false, "output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-data": true, "--data": true, "-source": true, "--source": true, "-kind": true, "--kind": true,
		"-project": true, "--project": true, "-since": true, "--since": true, "-limit": true, "--limit": true,
	}, map[string]bool{
		"-include-tools": true, "--include-tools": true, "-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}

	query := strings.TrimSpace(strings.Join(fs.Args(), " "))
	source := runtime.NormalizeSessionSource(*sourceFlag)
	kind, err := normalizeSessionKindFilter(*kindFlag)
	if err != nil {
		return err
	}
	limit := min(max(*limitFlag, 1), 100)
	if *limitFlag <= 0 {
		limit = 20
	}
	var since time.Time
	if strings.TrimSpace(*sinceFlag) != "" {
		parsed, err := parseSinceFlag(*sinceFlag, time.Now())
		if err != nil {
			return fmt.Errorf("invalid --since %q: %w", *sinceFlag, err)
		}
		since = parsed
	}

	hits, err := collectSessionSearchHits(context.Background(), *dataPath, query, source, kind, *projectFlag, since, limit, *includeTools, dirs)
	if err != nil {
		return err
	}
	return writeSessionSearchHits(query, hits, *asJSON, out)
}

func collectSessionSearchHits(
	ctx context.Context,
	dataPath, query, source, kind, projectPath string,
	since time.Time,
	limit int,
	includeTools bool,
	dirs runtime.SessionScanDirs,
) ([]unifiedSessionHit, error) {
	viewerAgentID := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	var hits []unifiedSessionHit
	var excludeSessionIDs map[string]string

	if ro, err := store.OpenReadOnly(dataPath); err == nil {
		defer ro.Close()
		if sids, err := ro.ListAllCLISessionIDs(ctx); err == nil {
			excludeSessionIDs = sids
		}
		if source == "all" || source == "clowder" {
			cat := loadSessionCatalog(ctx, ro, dataPath)
			if clowderHits, err := searchClowderForSessionCLI(ctx, ro, cat, query, kind, projectPath, viewerAgentID, since, limit); err == nil {
				hits = append(hits, clowderHits...)
			}
		}
	}
	if source != "clowder" && kind == sessionKindAll {
		nativeHits, err := runtime.SearchNativeSessions(ctx, runtime.SessionSearchOptions{
			Query: query, Source: source, ProjectPath: projectPath, Since: since,
			Limit: limit, IncludeTools: includeTools, ExcludeSessionIDs: excludeSessionIDs, Dirs: dirs,
		})
		if err != nil {
			return nil, err
		}
		for _, nh := range nativeHits {
			hits = append(hits, unifiedSessionHit{
				Source: nh.Source, Ref: nh.Ref, Cwd: nh.Cwd, TurnIndex: nh.TurnIndex,
				Role: nh.Role, Snippet: nh.Snippet, Timestamp: nh.Timestamp,
			})
		}
	}
	sortUnifiedHits(hits)
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

func writeSessionSearchHits(query string, hits []unifiedSessionHit, asJSON bool, out io.Writer) error {
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{"query": query, "hits": hits})
	}
	if len(hits) == 0 {
		fmt.Fprintln(out, "(no matching sessions)")
		return nil
	}
	for i, h := range hits {
		ts := "-"
		if !h.Timestamp.IsZero() {
			ts = h.Timestamp.Local().Format("2006-01-02 15:04")
		}
		sourceTag := h.Source
		if h.KindLabel != "" {
			sourceTag = h.Source + " · " + h.KindLabel
		}
		meta := h.Title
		if meta == "" {
			meta = h.Cwd
		}
		archivedTag := ""
		if h.Archived {
			archivedTag = " [已归档]"
		}
		if meta != "" {
			fmt.Fprintf(out, "%d. [%s] %s | %s | turn #%d (%s) | %s%s\n", i+1, sourceTag, h.Ref, ts, h.TurnIndex, h.Role, meta, archivedTag)
		} else {
			fmt.Fprintf(out, "%d. [%s] %s | %s | turn #%d (%s)%s\n", i+1, sourceTag, h.Ref, ts, h.TurnIndex, h.Role, archivedTag)
		}
		if h.Snippet != "" {
			fmt.Fprintf(out, "   %s\n", h.Snippet)
		}
	}
	return nil
}

func searchClowderForSessionCLI(
	ctx context.Context,
	ro *store.Store,
	cat *sessionCatalog,
	query, kind, projectPath, viewerAgentID string,
	since time.Time,
	limit int,
) ([]unifiedSessionHit, error) {
	if query == "" {
		return listRecentClowderSessionHits(ctx, ro, cat, kind, projectPath, viewerAgentID, since, limit)
	}
	res, err := ro.Search(ctx, store.SearchOptions{
		Query:                   query,
		ProjectPath:             projectPath,
		TopicKind:               kind,
		DirectGroupExternalKeys: cat.directGroupKeys,
		ViewerAgentID:           viewerAgentID,
		Since:                   since,
		Limit:                   limit,
	})
	if err != nil {
		return nil, err
	}
	seenTopics := make(map[string]bool)
	var out []unifiedSessionHit
	for _, m := range res.Messages {
		hitKind, _ := cat.classifyMessageHit(m.ExternalKey, m.PeerTopicID)
		if !sessionKindMatchesFilter(hitKind, kind) {
			continue
		}
		seenTopics[m.TopicID] = true
		cwd := firstProjectPath(m.Projects)
		role := firstNonEmpty(m.SenderName, m.AgentID, string(m.SenderType))
		out = append(out, unifiedSessionHit{
			Source: "clowder", Kind: hitKind, KindLabel: sessionKindLabel(hitKind),
			Ref: "clowder:" + m.TopicID, Title: cat.displayTitle(m.ExternalKey, m.TopicTitle), Cwd: cwd,
			TurnIndex: int(m.Seq), Role: role, Snippet: m.Snippet, Archived: m.Archived, Timestamp: m.CreatedAt,
		})
	}
	for _, t := range res.Topics {
		if seenTopics[t.TopicID] {
			continue
		}
		hitKind, _ := cat.classifyExternalKey(t.ExternalKey)
		if !sessionKindMatchesFilter(hitKind, kind) {
			continue
		}
		seenTopics[t.TopicID] = true
		display := cat.displayTitle(t.ExternalKey, t.Title)
		out = append(out, unifiedSessionHit{
			Source: "clowder", Kind: hitKind, KindLabel: sessionKindLabel(hitKind),
			Ref: "clowder:" + t.TopicID, Title: display, Cwd: firstProjectPath(t.Projects),
			TurnIndex: 0, Role: "topic", Snippet: "[标题命中] " + display, Archived: t.Archived, Timestamp: t.UpdatedAt,
		})
	}
	// Match local friend remark names / device names whose underlying SQLite title is generic (e.g. "好友对话").
	if kind == sessionKindAll || kind == sessionKindFriend || kind == sessionKindFriendThread || kind == sessionKindDevice {
		out = cat.appendDisplayNameMatches(ctx, ro, query, kind, projectPath, since, seenTopics, out)
	}
	return out, nil
}

func listRecentClowderSessionHits(ctx context.Context, ro *store.Store, cat *sessionCatalog, kind, projectPath, viewerAgentID string, since time.Time, limit int) ([]unifiedSessionHit, error) {
	keyedOnly := kind != sessionKindAll && kind != sessionKindTopic && projectPath == ""
	var topics []store.Topic
	var err error
	if keyedOnly {
		topics, err = ro.ListKeyedTopics(ctx, "")
	} else {
		topics, err = ro.ListAllTopics(ctx)
	}
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var out []unifiedSessionHit
	appendHit := func(t store.Topic, hitKind string) {
		seen[t.ID] = true
		out = append(out, unifiedSessionHit{
			Source: "clowder", Kind: hitKind, KindLabel: sessionKindLabel(hitKind),
			Ref: "clowder:" + t.ID, Title: cat.displayTitle(t.ExternalKey, t.Title), Cwd: firstProjectPath(t.Projects),
			TurnIndex: 0, Role: "topic", Snippet: t.StatusNote, Archived: t.Archived, Timestamp: t.UpdatedAt,
		})
	}
	for _, t := range topics {
		hitKind, _ := cat.classifyExternalKey(t.ExternalKey)
		if !sessionKindMatchesFilter(hitKind, kind) || (!since.IsZero() && t.UpdatedAt.Before(since)) {
			continue
		}
		if projectPath != "" && !topicMatchesProjectPath(t.Projects, projectPath) {
			continue
		}
		appendHit(t, hitKind)
		if !keyedOnly && len(out) >= limit {
			break
		}
	}
	if keyedOnly {
		peerPrefix, fallbackKind := "", ""
		switch kind {
		case sessionKindFriend, sessionKindFriendThread:
			peerPrefix, fallbackKind = "friend:", sessionKindFriendThread
		case sessionKindDevice:
			peerPrefix, fallbackKind = "device:", sessionKindDevice
		}
		if peerPrefix != "" {
			if peerTopics, perr := ro.ListTopicsByPeerTopic(ctx, peerPrefix, false, viewerAgentID, since, limit); perr == nil {
				for _, t := range peerTopics {
					if !seen[t.ID] {
						appendHit(t, fallbackKind)
					}
				}
			}
		}
		sortUnifiedHits(out)
		if len(out) > limit {
			out = out[:limit]
		}
	}
	return out, nil
}

func firstProjectPath(projects []store.Project) string {
	if len(projects) > 0 {
		return projects[0].Path
	}
	return ""
}

func topicMatchesProjectPath(projects []store.Project, filter string) bool {
	for _, p := range projects {
		if procutil.HasPathPrefix(p.Path, filter) {
			return true
		}
	}
	return false
}

func runSessionReadCLI(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	fs := flag.NewFlagSet("session read", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "Clowder SQLite database path")
	turnsFlag := fs.String("turns", "", "optional 1-based turn range (e.g. 10-15 or 12; default last 10)")
	maxChars := fs.Int("max-chars", 8000, "maximum total characters to emit")
	signals := fs.Bool("signals", false, "scan public Clowder signals (default all turns)")
	includeTools := fs.Bool("include-tools", false, "include tool call summaries")
	asJSON := fs.Bool("json", false, "output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-data": true, "--data": true, "-turns": true, "--turns": true, "-max-chars": true, "--max-chars": true,
	}, map[string]bool{
		"-signals": true, "--signals": true, "-include-tools": true, "--include-tools": true, "-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: clowder session read <ref> [--turns 10-15] [--max-chars 8000]")
	}
	ref := strings.TrimSpace(fs.Arg(0))
	source, id, ok := strings.Cut(ref, ":")
	if !ok || strings.TrimSpace(source) == "" || strings.TrimSpace(id) == "" {
		return fmt.Errorf("invalid ref %q (expected <source>:<id>, e.g. clowder:<topicId>, friend:<name>, group:<name>, device:<name>, or claude:<sessionId>)", ref)
	}
	source = runtime.NormalizeSessionSource(source)

	fromTurn, toTurn, err := parseTurnRange(*turnsFlag)
	if err != nil {
		return err
	}
	if *maxChars <= 0 {
		*maxChars = 8000
	}

	ctx := context.Background()
	var result runtime.SessionReadResult
	var meta sessionReadMeta
	switch source {
	case "clowder", "friend", "group", "device":
		result, meta, err = readClowderSessionTurns(ctx, *dataPath, source, id, fromTurn, toTurn, *includeTools, *signals)
	default:
		if *signals {
			return errors.New("--signals requires a Clowder ref (clowder/friend/group/device)")
		}
		result, err = runtime.ReadNativeSession(ctx, source, id, fromTurn, toTurn, *includeTools, dirs)
	}
	if err != nil {
		return err
	}
	// JSON historically returns complete turns. Honor an explicit signal text budget
	// without clipping structural metadata or producing invalid JSON.
	if *signals && *asJSON {
		fs.Visit(func(f *flag.Flag) {
			if f.Name != "max-chars" {
				return
			}
			remaining := *maxChars
			for i := range result.Turns {
				t := &result.Turns[i]
				if remaining <= 0 {
					result.Turns = result.Turns[:i]
					result.ToTurn = result.Turns[i-1].Index
					break
				}
				t.Text, _ = store.ClipRunes(t.Text, remaining)
				remaining -= utf8.RuneCountInString(t.Text)
			}
		})
	}
	return writeSessionReadOutput(result, meta, *maxChars, *asJSON, out)
}

func readClowderSessionTurns(ctx context.Context, dataPath, source, selector string, fromTurn, toTurn int, includeTools, signals bool) (runtime.SessionReadResult, sessionReadMeta, error) {
	ro, err := store.OpenReadOnly(dataPath)
	if err != nil {
		return runtime.SessionReadResult{}, sessionReadMeta{}, fmt.Errorf("open clowder db: %w", err)
	}
	defer ro.Close()
	viewer := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	cat := loadSessionCatalog(ctx, ro, dataPath)
	topic, related, err := cat.resolveReadTarget(ctx, ro, source, selector, viewer)
	if err != nil {
		return runtime.SessionReadResult{}, sessionReadMeta{}, err
	}
	msgs, err := ro.ListMessages(ctx, topic.ID, 0)
	if err != nil {
		return runtime.SessionReadResult{}, sessionReadMeta{}, err
	}
	cards := map[string]store.Approval{}
	if signals || includeTools {
		approvals, e := ro.ListApprovals(ctx, store.ApprovalFilter{TopicID: topic.ID, Limit: len(msgs) + 1})
		if e != nil {
			return runtime.SessionReadResult{}, sessionReadMeta{}, fmt.Errorf("list approvals: %w", e)
		}
		for _, a := range approvals {
			cards[a.ID] = engine.SanitizeApprovalForPublic(a)
		}
	}
	kind, groupID := cat.classifyExternalKey(topic.ExternalKey)
	var turns []runtime.SessionTurn
	seq := map[string]int64{}
	publicCards := map[string]store.Approval{}
	for _, m := range msgs {
		if m.Channel == store.ChannelDM && viewer != "" && m.AgentID != viewer && m.RecipientAgentID != viewer {
			continue
		}
		if signals && m.Channel != store.ChannelPublic {
			continue
		}
		if (signals || includeTools) && m.Channel == store.ChannelPublic {
			seq[m.ID] = m.Seq
			if a, ok := cards[m.ApprovalID]; ok && a.CardMessageID == m.ID {
				publicCards[m.ID] = a
			}
		}
		text, tools, keep := sessionEvidence(m, publicCards, seq, includeTools, signals)
		if !keep {
			continue
		}
		role := string(m.SenderType)
		if m.SenderName != "" {
			role = m.SenderName
		} else if m.AgentID != "" {
			role = m.AgentID
		}
		if m.Channel == store.ChannelDM {
			role = role + " (dm)"
		}
		atts := normalizeSessionAttachments(dataPath, topic.ID, groupID, m.Attachments)
		turns = append(turns, runtime.SessionTurn{
			Index: int(m.Seq), Role: role, Text: text, Tools: tools, Attachments: atts, Timestamp: m.CreatedAt,
		})
	}
	if signals && fromTurn == 0 && toTurn == 0 {
		fromTurn = 1
	}
	sliced, fIdx, tIdx := sliceTurnsByRange(turns, fromTurn, toTurn, true)
	meta := sessionReadMeta{
		Title:     cat.displayTitle(topic.ExternalKey, topic.Title),
		Kind:      kind,
		KindLabel: sessionKindLabel(kind),
		GroupID:   groupID,
		Related:   related,
	}
	return runtime.SessionReadResult{
		Source: "clowder", SessionID: topic.ID, Ref: "clowder:" + topic.ID,
		Cwd: firstProjectPath(topic.Projects), TotalTurns: len(turns),
		FromTurn: fIdx, ToTurn: tIdx, Turns: sliced,
	}, meta, nil
}

func sessionEvidence(m store.Message, cards map[string]store.Approval, seq map[string]int64, includeTools, signals bool) (string, []runtime.SessionTool, bool) {
	text := strings.TrimSpace(m.Content)
	failed := m.Status == store.StatusError || m.Status == store.StatusInterrupted || m.ErrorText != ""
	hasAtts := len(m.Attachments) > 0
	empty := text == ""
	if empty && !hasAtts && !failed && len(m.ToolEvents) == 0 && m.Action == nil && m.ApprovalID == "" && m.PingReason == "" {
		return "", nil, false
	}
	if empty && !hasAtts {
		text = "（无输出正文）"
	}
	if (!empty || hasAtts) && !failed && !signals && !includeTools {
		return text, nil, true
	}
	var notes []string
	if (empty && !hasAtts) || failed {
		notes = append(notes, "status="+string(m.Status))
	}
	if m.ErrorText != "" {
		notes = append(notes, m.ErrorText)
	}
	if m.PingReason != "" {
		notes = append(notes, "ping: "+m.PingReason)
	}
	if m.Action != nil {
		targets := m.Action.Targets
		if len(m.Action.Dispatches) > 0 {
			targets = nil
			for _, d := range m.Action.Dispatches {
				targets = append(targets, d.Target)
			}
		}
		notes = append(notes, m.Action.Action+" → "+strings.Join(targets, ", "))
	}
	if m.ApprovalID != "" {
		notes = append(notes, "approval="+m.ApprovalID)
	}
	if m.SenderType == store.SenderSystem && m.Channel == store.ChannelPublic {
		if a, ok := cards[m.TriggerMessageID]; ok {
			label := string(a.Status)
			if a.Kind == store.ApprovalKindDecision && (a.Status == store.ApprovalSteered || a.Status == store.ApprovalRejected) && strings.TrimSpace(a.DecisionReason) != "" {
				label = "自定义回复"
			}
			notes = append(notes, fmt.Sprintf("approval=%s %s %s %s", a.ID, label, a.Title, a.ChosenOption))
			if a.DecisionReason != "" && !strings.Contains(text, a.DecisionReason) {
				notes = append(notes, "附言："+a.DecisionReason)
			}
		}
	}
	if parent := seq[m.TriggerMessageID]; parent > 0 {
		notes = append(notes, fmt.Sprintf("↩ #%d", parent))
	}
	tools := sessionTools(m.ToolEvents, includeTools, signals)
	if signals && m.SenderType != store.SenderUser && !failed && m.Action == nil && m.PingReason == "" && m.ApprovalID == "" && seq[m.TriggerMessageID] == 0 && len(tools) == 0 {
		return "", nil, false
	}
	if signals && m.SenderType == store.SenderAgent {
		text, _ = store.ClipRunes(text, 180)
	}
	if len(notes) > 0 {
		if text != "" {
			text = strings.Join(notes, " | ") + "\n" + text
		} else {
			text = strings.Join(notes, " | ")
		}
	}
	return text, tools, true
}

func sessionTools(events []store.ToolEvent, all, signals bool) []runtime.SessionTool {
	if !all && !signals {
		return nil
	}
	var tools []runtime.SessionTool
	pending := map[string]int{}
	for _, e := range events {
		if e.Type != "tool_use" && e.Type != "tool_result" {
			continue
		}
		bad := e.Status == "error" || (e.ExitCode != nil && *e.ExitCode != 0)
		if !all && !bad {
			continue
		}
		tool := runtime.SessionTool{Name: e.ToolName, Status: e.Status, ExitCode: e.ExitCode, DurationMS: e.DurationMS}
		if bad {
			tool.Status = "error"
			line, _, _ := strings.Cut(strings.TrimSpace(e.Output), "\n")
			tool.Error, _ = store.ClipRunes(line, 160)
		}
		if e.ID != "" {
			if idx, ok := pending[e.ID]; ok && e.Type == "tool_result" {
				if tool.Name == "" {
					tool.Name = tools[idx].Name
				}
				tools[idx] = tool
				delete(pending, e.ID)
				continue
			}
			if e.Type == "tool_use" {
				pending[e.ID] = len(tools)
			}
		}
		tools = append(tools, tool)
	}
	return tools
}

func sliceTurnsByRange(turns []runtime.SessionTurn, from, to int, matchByIndex bool) ([]runtime.SessionTurn, int, int) {
	if len(turns) == 0 {
		return []runtime.SessionTurn{}, 0, 0
	}
	if from <= 0 && to <= 0 {
		start := len(turns) - 10
		if start < 0 {
			start = 0
		}
		sub := turns[start:]
		return sub, sub[0].Index, sub[len(sub)-1].Index
	}
	if matchByIndex {
		var sub []runtime.SessionTurn
		for _, t := range turns {
			if from > 0 && t.Index < from {
				continue
			}
			if to > 0 && t.Index > to {
				continue
			}
			sub = append(sub, t)
		}
		if len(sub) == 0 {
			return sub, from, to
		}
		return sub, sub[0].Index, sub[len(sub)-1].Index
	}
	if from <= 0 {
		from = 1
	}
	if to <= 0 || to > len(turns) {
		to = len(turns)
	}
	if from > len(turns) {
		from = len(turns)
	}
	if to < from {
		to = from
	}
	sub := turns[from-1 : to]
	return sub, from, to
}

func parseTurnRange(raw string) (int, int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, 0, nil
	}
	if left, right, ok := strings.Cut(raw, "-"); ok {
		a, err1 := strconv.Atoi(strings.TrimSpace(left))
		b, err2 := strconv.Atoi(strings.TrimSpace(right))
		if err1 != nil || err2 != nil || a <= 0 || b <= 0 {
			return 0, 0, fmt.Errorf("invalid --turns %q (expected e.g. 10-15 or 12)", raw)
		}
		if b < a {
			a, b = b, a
		}
		return a, b, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return 0, 0, fmt.Errorf("invalid --turns %q (expected e.g. 10-15 or 12)", raw)
	}
	return n, n, nil
}

func parseSinceFlag(raw string, now time.Time) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if strings.HasSuffix(s, "d") {
		n, err := strconv.Atoi(strings.TrimSuffix(s, "d"))
		if err == nil && n > 0 {
			return now.Add(-time.Duration(n) * 24 * time.Hour), nil
		}
	}
	if d, err := time.ParseDuration(s); err == nil && d > 0 {
		return now.Add(-d), nil
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02"} {
		if ts, err := time.Parse(layout, s); err == nil {
			return ts, nil
		}
	}
	return time.Time{}, errors.New("expected duration like 24h, 7d, or date 2026-12-01")
}

func isDashWhitespaceText(s string) bool {
	if len(s) < 2 || s[0] != '-' {
		return false
	}
	switch s[1] {
	case ' ', '\t', '\n', '\r':
		return true
	default:
		return false
	}
}

func looksLikeFlagToken(s string) bool {
	if len(s) < 2 || s[0] != '-' {
		return false
	}
	// Quoted prose starting with "- " / "-\t" / "-\n" / "-\r" (e.g. Markdown bullets
	// like "- 已完成：A") is never a valid CLI flag name.
	return !isDashWhitespaceText(s)
}

// parseFlags parses fs after hoisting any registered flags placed after positional
// arguments. Flag kinds are derived directly from fs so callers cannot drift out of sync.
func parseFlags(fs *flag.FlagSet, args []string) error {
	valueFlags := map[string]bool{}
	boolFlags := map[string]bool{}
	fs.VisitAll(func(f *flag.Flag) {
		if bf, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && bf.IsBoolFlag() {
			boolFlags["-"+f.Name], boolFlags["--"+f.Name] = true, true
		} else {
			valueFlags["-"+f.Name], valueFlags["--"+f.Name] = true, true
		}
	})
	return fs.Parse(reorderFlagsFirst(args, valueFlags, boolFlags))
}

// reorderFlagsFirst allows callers (and Agents) to place flags either before or after positional arguments.
// When "--" appears, it is preserved between hoisted flags and positional arguments so flag.FlagSet.Parse
// treats everything after "--" as positional args (even if starting with "-" or "--help"), while still
// letting flag.FlagSet.Parse reject unknown flags placed before "--".
func reorderFlagsFirst(args []string, valueFlags, boolFlags map[string]bool) []string {
	var flags, pos, afterDD []string
	seenDD := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			seenDD = true
			afterDD = args[i+1:]
			break
		}
		if boolFlags[a] || (isHelpFlag(a) && !valueFlags[a]) {
			flags = append(flags, a)
			continue
		}
		if valueFlags[a] {
			flags = append(flags, a)
			if i+1 < len(args) {
				i++
				flags = append(flags, args[i])
				continue
			}
			// Keep a trailing value flag at the end without positional args after it
			// so flag.FlagSet reports a missing argument instead of swallowing pos[0].
			return flags
		}
		if eq := strings.IndexByte(a, '='); eq > 0 && (valueFlags[a[:eq]] || boolFlags[a[:eq]]) {
			flags = append(flags, a)
			continue
		}
		pos = append(pos, a)
	}
	out := make([]string, 0, len(flags)+len(pos)+len(afterDD)+1)
	out = append(out, flags...)
	if seenDD {
		if len(pos) == 0 || !looksLikeFlagToken(pos[0]) {
			out = append(out, "--")
		}
		out = append(out, pos...)
		out = append(out, afterDD...)
		return out
	}
	if len(pos) > 0 && isDashWhitespaceText(pos[0]) {
		out = append(out, "--")
	}
	out = append(out, pos...)
	return out
}

func sortUnifiedHits(hits []unifiedSessionHit) {
	for i := 1; i < len(hits); i++ {
		cur := hits[i]
		j := i - 1
		for j >= 0 && cur.Timestamp.After(hits[j].Timestamp) {
			hits[j+1] = hits[j]
			j--
		}
		hits[j+1] = cur
	}
}
