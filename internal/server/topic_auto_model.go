package server

import (
	"context"
	"errors"
	"slices"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

var errAutoEffort = errors.New("No lightweight effort available. Choose another member.")

func (s *Server) autoGroupEffort(ctx context.Context, a store.Agent) (string, error) {
	light := []string{"low", "minimal", "none", "off"}
	if a.ReasoningEffort == "" || slices.Contains(light, a.ReasoningEffort) {
		return a.ReasoningEffort, nil
	}
	spec, _ := runtime.FindSpec(a.Adapter)
	s.harnessState.mu.Lock()
	cached := s.harnessState.cache
	s.harnessState.mu.Unlock()
	// Reuse shared detection when cache is cold.
	if len(cached) == 0 && len(spec.DefaultEffortLevels) == 0 {
		var err error
		cached, err = s.getHarnesses(ctx, false)
		if err != nil {
			return "", err
		}
	}
	var levels []string
	for _, h := range cached {
		if h.ID != a.Adapter {
			continue
		}
		levels = h.DefaultEffortLevels
		if opt := runtime.ResolveModelOption(h.ModelOptions, a.Model); opt != nil && len(opt.EffortLevels) > 0 {
			levels = opt.EffortLevels
		}
		break
	}
	if len(levels) == 0 {
		levels = spec.DefaultEffortLevels
	}
	for _, e := range light {
		if slices.Contains(levels, e) {
			return e, nil
		}
	}
	return "", errAutoEffort
}

func (s *Server) classifyAuto(ctx context.Context, agentID string, groups []string, titles map[string]string) (map[string]string, error) {
	if len(groups) == 0 || len(titles) == 0 {
		return nil, nil
	}
	if agentID == "" {
		return nil, errors.New("missing automatic grouping agent")
	}
	opts := groupOptions{Mode: "existing_only", AgentID: agentID}
	a, _, err := s.pickSuggestionAgent(ctx, "", &opts)
	if err != nil {
		return nil, err
	}
	a.ReasoningEffort, err = s.autoGroupEffort(ctx, a)
	if err != nil {
		return nil, err
	}
	batch := make([]groupCandidate, 0, len(titles))
	for id, title := range titles {
		batch = append(batch, groupCandidate{ID: id, Title: title})
	}
	locale := string(s.store.GetResolvedLocale(ctx))
	task := suggestTask{names: groups}
	v := suggestResult{Options: opts, Other: otherGroup(groups, locale)}
	rows, err := s.runSuggestionBatch(ctx, &task, &v, batch, 1, a, map[string]string{"CLOWDER_LOCALE": locale}, func(string) {})
	if err != nil {
		return nil, err
	}
	matches := make(map[string]string, len(rows))
	for _, row := range rows {
		matches[row.TopicID] = row.GroupName
	}
	return matches, nil
}
