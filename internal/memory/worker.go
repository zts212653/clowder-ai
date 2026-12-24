package memory

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const (
	maxEventFieldRunes        = 16000
	defaultWorkerTickInterval = 30 * time.Second
)

func sanitizeEvent(ev Event) Event {
	ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
	for _, p := range []*string{&ev.TopicID, &ev.MessageID} {
		if len(*p) > 256 || !safeID(*p) {
			*p = ""
		}
	}
	ev.AgentID, ev.Project, ev.Channel = strings.TrimSpace(ev.AgentID), cleanProject(ev.Project), strings.ToLower(strings.TrimSpace(ev.Channel))
	for _, p := range []*string{&ev.UserText, &ev.AssistantText} {
		r := []rune(redactText(strings.TrimSpace(*p)))
		if len(r) > maxEventFieldRunes {
			r = r[:maxEventFieldRunes]
		}
		*p = string(r)
	}
	return ev
}
func (s *Service) runWorker(ctx context.Context, done chan struct{}, st *Store, events <-chan Event, comp Completer, nowFn func() time.Time, tickInterval time.Duration) {
	defer close(done)
	if tickInterval <= 0 {
		tickInterval = defaultWorkerTickInterval
	}
	ticker := time.NewTicker(tickInterval)
	defer ticker.Stop()
	lastDream := nowFn()
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			if ev.Kind == "turn" {
				_ = s.handleTurn(ctx, st, comp, ev)
			}
		case <-ticker.C:
			now := nowFn()
			cfg, err := st.config(ctx)
			if err != nil || !cfg.DreamEnabled || cfg.AgentID == "" || now.Sub(lastDream) < time.Duration(cfg.DreamIntervalMinutes)*time.Minute {
				continue
			}
			lastDream = now
			_ = s.autoDream(ctx, st, cfg, comp)
		}
	}
}
func (s *Service) handleTurn(ctx context.Context, st *Store, comp Completer, ev Event) error {
	cfg, err := st.config(ctx)
	if err != nil || !cfg.Enabled || cfg.AgentID == "" || comp == nil || strings.EqualFold(strings.TrimSpace(ev.Channel), "dm") || (strings.TrimSpace(ev.UserText) == "" && strings.TrimSpace(ev.AssistantText) == "") {
		return nil
	}
	actor, err := normalizeActor(Actor{Agent: ev.AgentID, Project: ev.Project})
	if err != nil {
		return err
	}
	// A local user public message in a topic with no bound project (or an event without an
	// agent) arrives with both fields empty. Attribute it to the memory organizer agent
	// instead of silently dropping it; project-bound events keep their existing project owner.
	if actor.Project == "" && actor.Agent == "" {
		actor.Agent = cfg.AgentID
	}
	ev = sanitizeEvent(ev)
	extractCtx, cancel := withBudget(ctx, s.extractTimeout)
	defer cancel()
	loc := s.resolvedLocale(ctx)
	analysis, err := extractWith(extractCtx, comp, cfg.AgentID, loc, ev)
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	scope, owner := scopeOf(actor)
	return st.write(ctx, func(tx *sql.Tx) error {
		// Re-check inside the write transaction (same tx conn) so disabling the
		// service or switching its agent while the model call is in flight cannot
		// commit stale extraction results.
		cur, err := readConfigFrom(ctx, tx)
		if err != nil {
			return err
		}
		if !cur.Enabled || cur.AgentID != cfg.AgentID {
			return nil
		}
		for _, f := range analysis.Facts {
			if _, err := st.saveTx(ctx, tx, actor, Memory{Scope: scope, Owner: owner, Kind: f.Kind, Text: f.Text, Key: f.Key}); err != nil && !errors.Is(err, ErrInvalid) {
				return err
			}
		}
		return nil
	})
}
func (s *Service) autoDream(ctx context.Context, st *Store, cfg Config, comp Completer) error {
	if !s.dreamMu.TryLock() {
		return nil
	}
	defer s.dreamMu.Unlock()
	dreamCtx, cancel := withBudget(ctx, s.dreamTimeout)
	defer cancel()
	groups, err := st.scopeGroups(dreamCtx)
	if err != nil {
		return err
	}
	for _, g := range groups {
		if g.Count < 2 {
			continue
		}
		if dreamCtx.Err() != nil {
			return nil
		}
		last, err := st.lastDreamAt(dreamCtx, g.Scope, g.Owner)
		if err != nil || g.Updated <= last {
			continue
		}
		if _, err := s.dreamScope(dreamCtx, cfg, comp, g.Scope, g.Owner, "idle"); err != nil && dreamCtx.Err() != nil {
			return nil
		}
	}
	return nil
}
