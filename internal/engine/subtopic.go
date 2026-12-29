package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	MaxAgentSpawnDepth  = 3
	maxSourceMsgRunes   = 1200
	maxLineageRelations = 18
)

// TopicLineageContext carries lightweight native parent/child provenance and family
// relations injected into the agent's L0 system prompt (no full parent history copy).
type TopicLineageContext struct {
	SourceTopicTitle string
	SourceAuthor     string
	SourceMessage    string
	Relations        []store.TopicRelation
	IsRSIChild       bool
}

// SpawnSubtopicRequest describes creating a child topic from an existing source topic,
// or opening a clean cross-project / standalone topic (e.g. triaged from the daily companion topic).
type SpawnSubtopicRequest struct {
	SourceTopicID     string            `json:"sourceTopicId"`
	SourceMessageID   string            `json:"sourceMessageId,omitempty"`
	Title             string            `json:"title"`
	AutoTitle         bool              `json:"autoTitle,omitempty"`
	Targets           []string          `json:"targets,omitempty"`
	Prompt            string            `json:"prompt,omitempty"`
	LeadAgentID       *string           `json:"leadAgentId,omitempty"`
	ProjectIDs        []string          `json:"projectIds,omitempty"`
	Standalone        bool              `json:"standalone,omitempty"`
	ThenNotify        string            `json:"thenNotify,omitempty"`
	PreferredAgentIDs []string          `json:"preferredAgentIds,omitempty"`
	AgentEfforts      map[string]string `json:"agentEfforts,omitempty"`
	FromAgent         bool              `json:"fromAgent,omitempty"`
	FromAgentID       string            `json:"fromAgentId,omitempty"`
}

// SpawnSubtopicResult returns the created subtopic and any initial awakened agents.
type SpawnSubtopicResult struct {
	Topic       store.Topic `json:"topic"`
	WokeTargets []string    `json:"wokeTargets,omitempty"`
}

// ArchiveSubtreeResult reports topics archived together via native parent/child lineage.
type ArchiveSubtreeResult struct {
	ArchivedIDs []string `json:"archivedIds"`
}

func (e *Engine) buildTopicLineage(ctx context.Context, tp store.Topic) TopicLineageContext {
	var out TopicLineageContext
	rels, err := e.store.ListRelatedTopics(ctx, tp)
	isRSIChild := err == nil && hasEndlessParent(rels)
	if err == nil && len(rels) > 0 {
		rels = filterRSISiblingRelations(tp, rels)
		if len(rels) > maxLineageRelations {
			rels = rels[:maxLineageRelations]
		}
		out.Relations = rels
	}
	if strings.TrimSpace(tp.SourceTopicID) != "" {
		if src, sErr := e.store.GetTopic(ctx, tp.SourceTopicID); sErr == nil {
			out.SourceTopicTitle = src.Title
			isRSIChild = isRSIChild || src.EndlessMode
		}
	}
	out.IsRSIChild = isRSIChild
	if strings.TrimSpace(tp.SourceMessageID) != "" && !isRSIChild {
		if srcMsg, mErr := e.store.GetMessage(ctx, tp.SourceMessageID); mErr == nil {
			out.SourceAuthor = strings.TrimSpace(srcMsg.SenderName)
			if out.SourceAuthor == "" && srcMsg.SenderType == store.SenderUser {
				out.SourceAuthor = "用户"
			}
			body := strings.TrimSpace(srcMsg.Content)
			if utf8.RuneCountInString(body) > maxSourceMsgRunes {
				body = truncateRunes(body, maxSourceMsgRunes) + "…"
			}
			out.SourceMessage = body
		}
	}
	return out
}

// ListSubtopicRelations returns active topics directly related to topicID via native parent/child lineage.
func (e *Engine) ListSubtopicRelations(ctx context.Context, topicID string) ([]store.TopicRelation, error) {
	tp, err := e.store.GetTopic(ctx, topicID)
	if err != nil {
		return nil, err
	}
	rels, err := e.store.ListRelatedTopics(ctx, tp)
	if err != nil {
		return nil, err
	}
	return filterRSISiblingRelations(tp, rels), nil
}

func hasEndlessParent(rels []store.TopicRelation) bool {
	for _, rel := range rels {
		if rel.Role == store.TopicRelParent && rel.Topic.EndlessMode {
			return true
		}
	}
	return false
}

// filterRSISiblingRelations hides parallel sibling subtopics from a subtopic whose direct
// parent is in RSI (Endless) mode, preventing cross-branch copying. Root/parent views and
// non-RSI families remain untouched.
func filterRSISiblingRelations(tp store.Topic, rels []store.TopicRelation) []store.TopicRelation {
	if strings.TrimSpace(tp.SourceTopicID) == "" || !hasEndlessParent(rels) {
		return rels
	}
	out := make([]store.TopicRelation, 0, len(rels))
	for _, rel := range rels {
		if rel.Role != store.TopicRelSibling {
			out = append(out, rel)
		}
	}
	return out
}

// SetTopicParent updates a topic's parent link (empty parentTopicID detaches it into a standalone topic)
// and publishes an SSE update.
func (e *Engine) SetTopicParent(ctx context.Context, topicID, parentTopicID string) (store.Topic, error) {
	updated, err := e.store.SetTopicParent(ctx, topicID, parentTopicID)
	if err != nil {
		return store.Topic{}, err
	}
	e.publishTopicUpdated(updated)
	return updated, nil
}

// SpawnSubtopic creates a child topic inheriting workspace/lead/effort context from sourceTopic,
// enforces agent spawn guardrails, broadcasts SSE updates, and optionally triggers an initial
// prompt on target agent(s).
//
// When spawned with Standalone=true (or from a keyed topic such as the daily companion
// topic), it opens an independent topic (IsSubtopic=false). Cross-project spawns from a
// regular topic without Standalone=true remain child subtopics (with SpawnDepth=0).
func (e *Engine) SpawnSubtopic(ctx context.Context, req SpawnSubtopicRequest) (SpawnSubtopicResult, error) {
	srcID := strings.TrimSpace(req.SourceTopicID)
	if srcID == "" {
		return SpawnSubtopicResult{}, errors.New("sourceTopicId is required")
	}
	src, err := e.store.GetTopic(ctx, srcID)
	if err != nil {
		return SpawnSubtopicResult{}, err
	}

	rawTitle := strings.TrimSpace(req.Title)
	if err := store.CheckMaxRunes("title", rawTitle, store.MaxTitleRunes); err != nil {
		return SpawnSubtopicResult{}, err
	}
	if err := store.CheckMaxBytes("prompt", req.Prompt, store.MaxContentBytes); err != nil {
		return SpawnSubtopicResult{}, err
	}
	if err := e.validateSpawnSubtopicInputs(ctx, src.ID, &req); err != nil {
		return SpawnSubtopicResult{}, err
	}
	isAutoTitle := req.AutoTitle || rawTitle == ""
	title := rawTitle
	if title == "" {
		title = "新子话题"
	}

	isDaily := strings.TrimSpace(src.ExternalKey) == store.CompanionTopicExternalKey

	// Resolve explicit project references (accepting ID, name, or directory path) before
	// mutating quota so invalid project names fail fast and cleanly.
	var explicitPIDs []string
	if len(req.ProjectIDs) > 0 {
		var pErr error
		explicitPIDs, pErr = e.resolveSpawnProjectIDs(ctx, req.ProjectIDs)
		if pErr != nil {
			return SpawnSubtopicResult{}, pErr
		}
	}
	var returnTopicID, returnAgentID string
	if rawThen := strings.TrimSpace(req.ThenNotify); rawThen != "" {
		if src.Archived {
			return SpawnSubtopicResult{}, errors.New("源话题已归档，无法设置 --then 回传")
		}
		agents, aErr := e.listResolvedAgents(ctx)
		if aErr != nil {
			return SpawnSubtopicResult{}, aErr
		}
		resolvedThen := resolveSingleAgent(rawThen, agents)
		if resolvedThen == "" {
			return SpawnSubtopicResult{}, fmt.Errorf("未找到可用的 --then 回传成员 %q", rawThen)
		}
		returnTopicID = src.ID
		returnAgentID = resolvedThen
	}

	isCrossProject := len(explicitPIDs) > 0 && !sameProjectIDSet(explicitPIDs, src.Projects)
	detached := req.Standalone || isDaily

	nextDepth := 0
	if !detached && !isCrossProject {
		nextDepth = src.SpawnDepth + 1
	}
	if req.FromAgent && !detached && src.SpawnDepth >= MaxAgentSpawnDepth {
		return SpawnSubtopicResult{}, fmt.Errorf("已达猫自主派生嵌套深度上限（%d 层），请勿继续递归拆分", MaxAgentSpawnDepth)
	}

	topicSpec, pids := buildSpawnedTopicSpec(src, req, title, isAutoTitle, explicitPIDs, detached, nextDepth, returnTopicID, returnAgentID)
	created, err := e.store.CreateTopic(ctx, topicSpec, pids)
	if err != nil {
		return SpawnSubtopicResult{}, err
	}
	e.publishTopicUpdated(created)
	e.notifyTopicCreated(ctx, created)

	res := SpawnSubtopicResult{
		Topic: created,
	}

	if strings.TrimSpace(req.Prompt) != "" {
		refreshed, wokeTargets, tErr := e.triggerSpawnedTopicPrompt(ctx, created, req, isDaily, isCrossProject)
		res.Topic = refreshed
		res.WokeTargets = wokeTargets
		if tErr != nil {
			return res, tErr
		}
	}
	return res, nil
}

func (e *Engine) validateSpawnSubtopicInputs(ctx context.Context, srcTopicID string, req *SpawnSubtopicRequest) error {
	if req.LeadAgentID != nil {
		leadID := strings.TrimSpace(*req.LeadAgentID)
		if leadID != "" {
			if _, err := e.store.GetAgent(ctx, leadID); errors.Is(err, store.ErrNotFound) {
				return fmt.Errorf("unknown leadAgentId %q", leadID)
			} else if err != nil {
				return err
			}
		}
		normalizedLead := leadID
		req.LeadAgentID = &normalizedLead
	}
	if req.PreferredAgentIDs != nil {
		normalized := make([]string, 0, len(req.PreferredAgentIDs))
		seen := make(map[string]struct{}, len(req.PreferredAgentIDs))
		for _, rawID := range req.PreferredAgentIDs {
			agentID := strings.TrimSpace(rawID)
			if agentID == "" {
				return errors.New("preferredAgentIds must not contain empty agent ID")
			}
			if _, dup := seen[agentID]; dup {
				continue
			}
			seen[agentID] = struct{}{}
			if _, err := e.store.GetAgent(ctx, agentID); errors.Is(err, store.ErrNotFound) {
				return fmt.Errorf("unknown agent %q in preferredAgentIds", agentID)
			} else if err != nil {
				return err
			}
			normalized = append(normalized, agentID)
		}
		req.PreferredAgentIDs = normalized
	}
	if !req.Standalone {
		srcMsgID := strings.TrimSpace(req.SourceMessageID)
		if srcMsgID != "" {
			msg, err := e.store.GetMessage(ctx, srcMsgID)
			if errors.Is(err, store.ErrNotFound) {
				return fmt.Errorf("unknown sourceMessageId %q", srcMsgID)
			}
			if err != nil {
				return err
			}
			if msg.TopicID != srcTopicID {
				return fmt.Errorf("sourceMessageId %q does not belong to sourceTopicId %q", srcMsgID, srcTopicID)
			}
		}
		req.SourceMessageID = srcMsgID
	}
	if req.FromAgent && len(req.Targets) > 0 {
		if _, err := e.resolveSpawnTargets(ctx, req.Targets, store.Topic{}, req.FromAgentID, true); err != nil {
			return err
		}
	}
	return nil
}

func buildSpawnedTopicSpec(
	src store.Topic,
	req SpawnSubtopicRequest,
	title string,
	isAutoTitle bool,
	explicitPIDs []string,
	detached bool,
	nextDepth int,
	returnTopicID, returnAgentID string,
) (store.Topic, []string) {
	// Inherit projects, lead, preferred agents, and efforts unless explicitly specified or detached.
	pids := explicitPIDs
	if len(pids) == 0 && !req.Standalone && len(src.Projects) > 0 {
		pids = make([]string, 0, len(src.Projects))
		for _, p := range src.Projects {
			pids = append(pids, p.ID)
		}
	}
	leadID := ""
	if req.LeadAgentID != nil {
		leadID = strings.TrimSpace(*req.LeadAgentID)
	} else if !detached {
		leadID = src.LeadAgentID
	}
	var prefIDs []string
	if req.PreferredAgentIDs != nil {
		prefIDs = append([]string(nil), req.PreferredAgentIDs...)
	} else if !detached {
		prefIDs = append([]string(nil), src.PreferredAgentIDs...)
	}
	efforts := req.AgentEfforts
	if efforts == nil && !detached && len(src.AgentEfforts) > 0 {
		efforts = make(map[string]string, len(src.AgentEfforts))
		for k, v := range src.AgentEfforts {
			efforts[k] = v
		}
	}

	sourceTopicID := src.ID
	sourceMessageID := strings.TrimSpace(req.SourceMessageID)
	if req.Standalone {
		sourceTopicID = ""
		sourceMessageID = ""
	}

	titleSource := store.TitleSourceManual
	if isAutoTitle {
		titleSource = store.TitleSourceAuto
	} else if req.FromAgent {
		titleSource = store.TitleSourceAgent
	}
	return store.Topic{
		Title:             title,
		TitleSource:       titleSource,
		Status:            store.TopicIdle,
		LeadAgentID:       leadID,
		SourceTopicID:     sourceTopicID,
		SourceMessageID:   sourceMessageID,
		SpawnDepth:        nextDepth,
		ReturnTopicID:     returnTopicID,
		ReturnAgentID:     returnAgentID,
		PreferredAgentIDs: prefIDs,
		AgentEfforts:      efforts,
	}, pids
}

func (e *Engine) triggerSpawnedTopicPrompt(
	ctx context.Context,
	created store.Topic,
	req SpawnSubtopicRequest,
	isDaily, isCrossProject bool,
) (store.Topic, []string, error) {
	promptText := strings.TrimSpace(req.Prompt)
	resolvedTargets, tErr := e.resolveSpawnTargets(ctx, req.Targets, created, req.FromAgentID, req.FromAgent)
	if tErr != nil {
		return created, nil, tErr
	}
	if len(resolvedTargets) == 0 {
		return created, nil, nil
	}

	loc := e.resolvedLocale(ctx)
	senderName := i18n.Pick(loc, "你", "You")
	if req.FromAgent && strings.TrimSpace(req.FromAgentID) != "" {
		// 修改署名后缀时须同步更新 internal/store/search.go 的 appendMessageSearchFilters（SQL GLOB）与 web/src/lib/messagePresentation.ts 的 dispatchByline（正则）。
		suffix := i18n.Pick(loc, "（派生任务）", " (Spawned)")
		if isDaily {
			suffix = i18n.Pick(loc, "（伙伴转派）", " (Companion handoff)")
		} else if req.Standalone || isCrossProject {
			suffix = i18n.Pick(loc, "（转派任务）", " (Delegated)")
		}
		if a, aErr := e.store.GetAgent(ctx, strings.TrimSpace(req.FromAgentID)); aErr == nil && a.DisplayName != "" {
			senderName = a.DisplayName + suffix
		} else {
			senderName = strings.TrimSpace(req.FromAgentID) + suffix
		}
	}
	agentID := ""
	if req.FromAgent {
		agentID = strings.TrimSpace(req.FromAgentID)
		if agentID == "" {
			agentID = "system:agent-spawn"
		}
	}
	msg, mErr := e.store.CreateMessage(ctx, store.Message{
		TopicID:    created.ID,
		SenderType: store.SenderUser,
		SenderName: senderName,
		AgentID:    agentID,
		Content:    promptText,
		Status:     store.StatusComplete,
	})
	if mErr != nil {
		return created, nil, mErr
	}
	e.broker.Publish(created.ID, SSEEvent{Type: "message_created", Data: msg})

	routingNote := i18n.Pick(loc, "子话题初始化", "Subtopic initialized")
	if req.FromAgent {
		switch {
		case isDaily:
			routingNote = i18n.Pick(loc, "由伙伴对话转派", "Delegated from Companion")
		case req.Standalone || isCrossProject:
			routingNote = i18n.Pick(loc, "跨项目转派新会话", "Cross-project delegated session")
		default:
			routingNote = i18n.Pick(loc, "由父话题自主派生", "Spawned from parent topic")
		}
	}
	mode := ModeExecute
	if len(resolvedTargets) > 1 {
		mode = ModeIdeate
	}
	triggerMsg := msg
	if req.FromAgent {
		if fromID := strings.TrimSpace(req.FromAgentID); fromID != "" {
			triggerMsg.SenderType, triggerMsg.AgentID = store.SenderAgent, fromID
		} else {
			triggerMsg.SenderType = store.SenderSystem
		}
	}
	_ = e.dispatch(dispatchRequest{
		topicID:     created.ID,
		targets:     resolvedTargets,
		mode:        mode,
		trigger:     triggerMsg,
		routingNote: routingNote,
	})
	if refreshed, gErr := e.store.GetTopic(ctx, created.ID); gErr == nil {
		created = refreshed
		e.publishTopicUpdated(refreshed)
	}
	return created, resolvedTargets, nil
}

func (e *Engine) resolveSpawnProjectIDs(ctx context.Context, rawRefs []string) ([]string, error) {
	cleaned := make([]string, 0, len(rawRefs))
	for _, r := range rawRefs {
		r = strings.TrimSpace(r)
		if r != "" {
			cleaned = append(cleaned, r)
		}
	}
	if len(cleaned) == 0 {
		return nil, nil
	}
	projects, err := e.store.ListProjects(ctx)
	if err != nil {
		return nil, err
	}

	out := make([]string, 0, len(cleaned))
	seen := make(map[string]struct{}, len(cleaned))
	add := func(id string) {
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}

	for _, ref := range cleaned {
		if matched, ok := matchProjectByID(projects, ref); ok {
			add(matched.ID)
			continue
		}
		if matched, ambig, ok := matchProjectByName(projects, ref); ok {
			add(matched.ID)
			continue
		} else if ambig {
			return nil, fmt.Errorf("项目名 %q 存在多个同名项目，请改用项目 ID 或完整目录路径（可运行 `clowder project list` 查看）", ref)
		}
		expanded := expandSpawnProjectPath(ref)
		if matched, ok := matchProjectByPath(projects, expanded); ok {
			add(matched.ID)
			continue
		}
		if matched, ambig, ok := matchProjectByBaseName(projects, ref); ok {
			add(matched.ID)
			continue
		} else if ambig {
			return nil, fmt.Errorf("目录名 %q 匹配到多个项目，请改用项目 ID 或完整目录路径（可运行 `clowder project list` 查看）", ref)
		}
		return nil, fmt.Errorf("未找到已注册项目 %q（可运行 `clowder project list` 查看已注册项目）", ref)
	}
	return out, nil
}

func matchProjectByID(projects []store.Project, ref string) (store.Project, bool) {
	for _, p := range projects {
		if p.ID == ref {
			return p, true
		}
	}
	return store.Project{}, false
}

func matchProjectByName(projects []store.Project, ref string) (store.Project, bool, bool) {
	var hits []store.Project
	for _, p := range projects {
		if strings.EqualFold(strings.TrimSpace(p.Name), ref) {
			hits = append(hits, p)
		}
	}
	if len(hits) == 1 {
		return hits[0], false, true
	}
	return store.Project{}, len(hits) > 1, false
}

func matchProjectByPath(projects []store.Project, refPath string) (store.Project, bool) {
	for _, p := range projects {
		if procutil.SamePath(p.Path, refPath) {
			return p, true
		}
	}
	return store.Project{}, false
}

func matchProjectByBaseName(projects []store.Project, ref string) (store.Project, bool, bool) {
	var hits []store.Project
	for _, p := range projects {
		if strings.EqualFold(filepath.Base(strings.TrimSpace(p.Path)), ref) {
			hits = append(hits, p)
		}
	}
	if len(hits) == 1 {
		return hits[0], false, true
	}
	return store.Project{}, len(hits) > 1, false
}

func expandSpawnProjectPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "~" || strings.HasPrefix(s, "~/") || strings.HasPrefix(s, "~\\") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			rest := strings.TrimPrefix(strings.TrimPrefix(s[1:], "/"), "\\")
			if rest == "" {
				return home
			}
			return filepath.Join(home, rest)
		}
	}
	return s
}

func sameProjectIDSet(a []string, b []store.Project) bool {
	if len(a) != len(b) {
		return false
	}
	set := make(map[string]struct{}, len(b))
	for _, p := range b {
		set[p.ID] = struct{}{}
	}
	for _, id := range a {
		if _, ok := set[id]; !ok {
			return false
		}
	}
	return true
}

func (e *Engine) resolveSpawnTargets(ctx context.Context, rawTargets []string, tp store.Topic, fallbackAgentID string, fromAgent bool) ([]string, error) {
	allAgents, err := e.listResolvedAgents(ctx)
	if err != nil {
		return nil, err
	}
	callable := make(map[string]store.Agent, len(allAgents))
	for _, a := range allAgents {
		if a.IsCallable() {
			callable[a.ID] = a
		}
	}
	var out []string
	seen := make(map[string]struct{})
	add := func(id string) {
		if _, ok := callable[id]; !ok {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, raw := range rawTargets {
		for _, tok := range strings.Split(raw, ",") {
			tok = strings.TrimSpace(strings.TrimPrefix(tok, "@"))
			if tok == "" {
				continue
			}
			if _, ok := callable[tok]; ok {
				add(tok)
				continue
			}
			// Match by display name or alias.
			for _, a := range allAgents {
				if !a.IsCallable() {
					continue
				}
				if strings.EqualFold(a.Name, tok) || strings.EqualFold(a.DisplayName, tok) {
					add(a.ID)
					break
				}
				for _, al := range a.Aliases {
					if strings.EqualFold(al, tok) {
						add(a.ID)
						break
					}
				}
			}
		}
	}
	if len(out) > 0 {
		if fromAgent {
			if _, exhausted := splitExhausted(out, allAgents); len(exhausted) > 0 {
				return nil, quotaExhaustedDelegationError(exhausted, e.resolvedLocale(ctx))
			}
		}
		return out, nil
	}
	// Fallback: prefer non-exhausted callable agents first (lead -> caller -> preferred -> first callable).
	addIfHealthy := func(id string, requireHealthy bool) {
		ag, ok := callable[id]
		if !ok {
			return
		}
		if requireHealthy && ag.QuotaExhausted {
			return
		}
		add(id)
	}
	for _, requireHealthy := range []bool{true, false} {
		if tp.LeadAgentID != "" {
			addIfHealthy(tp.LeadAgentID, requireHealthy)
		}
		if len(out) == 0 && strings.TrimSpace(fallbackAgentID) != "" {
			addIfHealthy(strings.TrimSpace(fallbackAgentID), requireHealthy)
		}
		if len(out) == 0 {
			for _, id := range tp.PreferredAgentIDs {
				addIfHealthy(id, requireHealthy)
				if len(out) > 0 {
					break
				}
			}
		}
		if len(out) == 0 {
			for _, a := range allAgents {
				if a.IsCallable() && (!requireHealthy || !a.QuotaExhausted) {
					add(a.ID)
					break
				}
			}
		}
		if len(out) > 0 {
			break
		}
	}
	return out, nil
}

// ArchiveTopicSubtree archives rootTopicID together with all active descendant topics
// using one shared ArchivedAt timestamp.
func (e *Engine) ArchiveTopicSubtree(ctx context.Context, rootTopicID string) (ArchiveSubtreeResult, error) {
	archiveIDs, err := e.store.ListSubtreeArchiveTargets(ctx, rootTopicID)
	if err != nil {
		return ArchiveSubtreeResult{}, err
	}
	now := time.Now().UTC()
	archived := make([]string, 0, len(archiveIDs))
	for _, id := range archiveIDs {
		updated, canceledApprovals, aErr := e.store.ArchiveTopicTx(ctx, id, now, store.ApprovalArchivedTopicCancelReason)
		if errors.Is(aErr, store.ErrNotFound) {
			continue
		}
		if aErr != nil {
			return ArchiveSubtreeResult{ArchivedIDs: archived}, aErr
		}
		e.cancelSlots(id, "")
		e.CancelEndlessTimer(id)
		e.publishQueueUpdated(id)
		for _, apr := range canceledApprovals {
			e.publishApprovalUpdated(apr)
		}
		e.CleanupTopicScratch(ctx, updated)
		e.publishTopicUpdated(updated)
		archived = append(archived, updated.ID)
	}
	return ArchiveSubtreeResult{
		ArchivedIDs: archived,
	}, nil
}

// UnarchiveTopics restores one or more archived topics back to active state and publishes SSE updates.
func (e *Engine) UnarchiveTopics(ctx context.Context, topicIDs []string) ([]store.Topic, error) {
	restored := make([]store.Topic, 0, len(topicIDs))
	seen := make(map[string]struct{}, len(topicIDs))
	for _, rawID := range topicIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		tp, err := e.UnarchiveTopic(ctx, id)
		if err != nil {
			continue
		}
		restored = append(restored, tp)
	}
	return restored, nil
}
