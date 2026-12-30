package memory

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

const (
	maxEventFieldRunes        = 16000
	defaultWorkerTickInterval = 30 * time.Second
	defaultExtractIdleWindow  = 10 * time.Minute
	defaultExtractMaxChars    = 2000
	defaultExtractMaxItems    = 12
	defaultDreamRetryBackoff  = 15 * time.Minute
)

type extractEntry struct {
	text  string
	runes int
}

type extractBucket struct {
	items      []extractEntry
	fullIndex  map[string]int
	plainIndex map[string]int
	chars      int
	lastAt     time.Time
}

func normalizeSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func StripLeadingMentions(s string) string {
	s = strings.TrimSpace(s)
	for strings.HasPrefix(s, "@") {
		idx := strings.IndexFunc(s, unicode.IsSpace)
		token := s
		if idx >= 0 {
			token = s[:idx]
		}
		// Never treat scoped packages like @scope/pkg as a resend mention prefix.
		if strings.ContainsRune(token, '/') {
			break
		}
		if idx < 0 {
			return ""
		}
		s = strings.TrimSpace(s[idx:])
	}
	return s
}

func (b *extractBucket) mergeInto(idx int, original string, runes int, now time.Time) {
	if runes > b.items[idx].runes {
		b.chars += runes - b.items[idx].runes
		b.items[idx].text = original
		b.items[idx].runes = runes
	}
	b.lastAt = now
}

func (b *extractBucket) add(raw string, now time.Time) {
	original := strings.TrimSpace(raw)
	if original == "" {
		return
	}
	if b.fullIndex == nil {
		b.fullIndex = make(map[string]int)
	}
	// Regular dedup identity is the full whitespace-normalized original text (including any @prefix).
	fullKey := normalizeSpaces(original)
	runes := len([]rune(original))
	if idx, ok := b.fullIndex[fullKey]; ok {
		b.mergeInto(idx, original, runes, now)
		return
	}
	// Only allow a resend that prepends a plain @mention to merge into an existing unprefixed entry.
	// Two distinct @prefixes (e.g. "@alice ..." vs "@bob ...") must never be merged by body alone.
	stripped := StripLeadingMentions(original)
	bodyKey := normalizeSpaces(stripped)
	hasMention := bodyKey != "" && bodyKey != fullKey
	if hasMention {
		if idx, ok := b.plainIndex[bodyKey]; ok {
			delete(b.plainIndex, bodyKey)
			b.fullIndex[fullKey] = idx
			b.mergeInto(idx, original, runes, now)
			return
		}
	}
	idx := len(b.items)
	b.fullIndex[fullKey] = idx
	if !hasMention {
		if b.plainIndex == nil {
			b.plainIndex = make(map[string]int)
		}
		b.plainIndex[fullKey] = idx
	}
	b.items = append(b.items, extractEntry{
		text:  original,
		runes: runes,
	})
	b.chars += runes
	b.lastAt = now
}

func (b *extractBucket) messages() []string {
	out := make([]string, 0, len(b.items))
	for _, it := range b.items {
		out = append(out, it.text)
	}
	return out
}

func (b *extractBucket) shouldFlushImmediate() bool {
	return len(b.items) >= defaultExtractMaxItems || b.chars >= defaultExtractMaxChars
}

func sanitizeEvent(ev Event) Event {
	ev.TopicID, ev.MessageID = strings.TrimSpace(ev.TopicID), strings.TrimSpace(ev.MessageID)
	for _, p := range []*string{&ev.TopicID, &ev.MessageID} {
		if len(*p) > 256 || !safeID(*p) {
			*p = ""
		}
	}
	ev.AgentID, ev.Project, ev.Channel = strings.TrimSpace(ev.AgentID), cleanProject(ev.Project), strings.ToLower(strings.TrimSpace(ev.Channel))
	r := []rune(redactText(strings.TrimSpace(ev.UserText)))
	if len(r) > maxEventFieldRunes {
		r = r[:maxEventFieldRunes]
	}
	ev.UserText = string(r)
	return ev
}
func prepareTurnEvent(ctx context.Context, st *Store, comp Completer, ev Event) (Config, Actor, Event, bool, error) {
	if ev.Kind != "turn" {
		return Config{}, Actor{}, Event{}, false, nil
	}
	cfg, err := st.config(ctx)
	if err != nil || !cfg.Enabled || cfg.AgentID == "" || comp == nil || strings.EqualFold(strings.TrimSpace(ev.Channel), "dm") || strings.TrimSpace(ev.UserText) == "" {
		return Config{}, Actor{}, Event{}, false, nil
	}
	actor, err := normalizeActor(Actor{Agent: ev.AgentID, Project: ev.Project})
	if err != nil {
		return Config{}, Actor{}, Event{}, false, err
	}
	// A local user public message in a topic with no bound project (or an event without an
	// agent) arrives with both fields empty. Attribute it to the memory organizer agent
	// instead of silently dropping it; project-bound events keep their existing project owner.
	if actor.Project == "" && actor.Agent == "" {
		actor.Agent = cfg.AgentID
	}
	ev = sanitizeEvent(ev)
	if ev.UserText == "" {
		return Config{}, Actor{}, Event{}, false, nil
	}
	return cfg, actor, ev, true, nil
}
func extractFailureReason(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, ErrInvalid):
		return "invalid"
	default:
		return "extract_failed"
	}
}

func dreamFailureReason(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, ErrDreamTimeout), errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, ErrDreamConflict):
		return "conflict"
	case errors.Is(err, ErrAgentRequired):
		return "agent_required"
	case errors.Is(err, errBadOutput):
		return "invalid_output"
	default:
		return "dream_failed"
	}
}

func (s *Service) runWorker(ctx context.Context, done chan struct{}, st *Store, events <-chan Event, comp Completer, nowFn func() time.Time, tickInterval time.Duration) {
	defer close(done)
	if tickInterval <= 0 {
		tickInterval = defaultWorkerTickInterval
	}
	ticker := time.NewTicker(tickInterval)
	defer ticker.Stop()
	var dreamRetryAfter time.Time
	buckets := make(map[Actor]*extractBucket)
	flushBucket := func(actor Actor) {
		b := buckets[actor]
		if b == nil || len(b.items) == 0 {
			delete(buckets, actor)
			return
		}
		msgs := b.messages()
		delete(buckets, actor)
		cfg, err := st.config(ctx)
		if err != nil || !cfg.Enabled || cfg.AgentID == "" || comp == nil {
			return
		}
		if err := s.extractBatch(ctx, st, comp, cfg, actor, msgs); err != nil {
			applog.Warn("memory", "extract.batch_failed",
				"count", len(msgs),
				"agent", applog.ShortID(actor.Agent),
				"reason", extractFailureReason(err),
			)
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			_, actor, ev, ready, err := prepareTurnEvent(ctx, st, comp, ev)
			if err != nil || !ready {
				continue
			}
			b := buckets[actor]
			if b == nil {
				b = &extractBucket{}
				buckets[actor] = b
			}
			b.add(ev.UserText, nowFn())
			if b.shouldFlushImmediate() {
				flushBucket(actor)
			}
		case <-ticker.C:
			now := nowFn()
			for actor, b := range buckets {
				if ctx.Err() != nil {
					return
				}
				if now.Sub(b.lastAt) >= defaultExtractIdleWindow {
					flushBucket(actor)
				}
			}
			cfg, err := st.config(ctx)
			if err != nil || !cfg.DreamEnabled || cfg.AgentID == "" {
				continue
			}
			if !dreamRetryAfter.IsZero() && now.Before(dreamRetryAfter) {
				continue
			}
			lastDreamMs, err := loadDreamLastAt(ctx, st.db)
			interval := time.Duration(cfg.DreamIntervalMinutes) * time.Minute
			if err != nil || (lastDreamMs > 0 && now.UnixMilli()-lastDreamMs < interval.Milliseconds()) {
				continue
			}
			if err := s.autoDream(ctx, st, cfg, comp); err != nil {
				dreamRetryAfter = now.Add(min(interval, defaultDreamRetryBackoff))
			} else {
				dreamRetryAfter = time.Time{}
			}
		}
	}
}
func (s *Service) handleTurn(ctx context.Context, st *Store, comp Completer, ev Event) error {
	cfg, actor, ev, ready, err := prepareTurnEvent(ctx, st, comp, ev)
	if err != nil || !ready {
		return err
	}
	return s.extractBatch(ctx, st, comp, cfg, actor, []string{ev.UserText})
}
func (s *Service) extractBatch(ctx context.Context, st *Store, comp Completer, cfg Config, actor Actor, messages []string) error {
	if len(messages) == 0 {
		return nil
	}
	existing, err := st.loadExtractContext(ctx, actor, messages)
	if err != nil {
		return err
	}
	existingByID := make(map[string]Memory, len(existing))
	for _, m := range existing {
		existingByID[m.ID] = m
	}
	extractCtx, cancel := withBudget(ctx, s.extractTimeout)
	defer cancel()
	loc := s.resolvedLocale(ctx)
	analysis, err := extractWith(extractCtx, comp, cfg.AgentID, loc, messages, existing)
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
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
		if err := st.applyExtractUpdatesTx(ctx, tx, actor, existingByID, analysis.Updates); err != nil {
			return err
		}
		for _, f := range analysis.Facts {
			if _, err := st.saveTx(ctx, tx, actor, Memory{Kind: f.Kind, Text: f.Text, Key: f.Key}, true); err != nil && !errors.Is(err, ErrInvalid) {
				return err
			}
		}
		return nil
	})
}

func (s *Store) applyExtractUpdatesTx(ctx context.Context, tx *sql.Tx, actor Actor, existingByID map[string]Memory, updates []FactUpdate) error {
	if len(updates) == 0 || len(existingByID) == 0 {
		return nil
	}
	type scopeOwner struct{ scope, owner string }
	seen := make(map[string]bool, len(updates))
	order := []scopeOwner{}
	byScope := map[scopeOwner][]dreamChange{}

	for _, u := range updates {
		snap, ok := existingByID[u.ID]
		if !ok || seen[u.ID] {
			continue
		}
		seen[u.ID] = true

		cur, err := loadMemory(ctx, tx, u.ID)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		// Optimistic version lock: skip if modified, archived, or deleted concurrently.
		if cur.Archived != "" || cur.Version != snap.Version {
			continue
		}
		nextKind := u.Kind
		if nextKind == "" {
			nextKind = cur.Kind
		}
		nextKey := u.Key
		if nextKey == "" {
			nextKey = cur.Key
		}
		if u.Text == cur.Text && nextKind == cur.Kind && nextKey == cur.Key {
			continue
		}
		blocked, err := isForgottenForActor(ctx, tx, actor, cur.Scope, cur.Owner, u.Text, true)
		if err != nil {
			return err
		}
		if blocked {
			continue
		}
		updated, err := s.nextActiveUpdated(ctx, tx, true)
		if err != nil {
			return err
		}
		after := cur
		after.Text = u.Text
		after.Kind = nextKind
		after.Key = nextKey
		after.Updated = updated
		if err := s.put(ctx, tx, &after); err != nil {
			return err
		}
		k := scopeOwner{scope: cur.Scope, owner: cur.Owner}
		if _, exists := byScope[k]; !exists {
			order = append(order, k)
		}
		byScope[k] = append(byScope[k], dreamChange{
			Before: cur,
			After:  after,
			Action: "update",
		})
	}
	for _, k := range order {
		changes := byScope[k]
		if _, err := s.recordDream(ctx, tx, k.scope, k.owner, "correction", dreamSummary(changes), changes); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) autoDream(ctx context.Context, _ *Store, cfg Config, comp Completer) error {
	if !s.dreamMu.TryLock() {
		return nil
	}
	defer s.dreamMu.Unlock()
	dreamCtx, cancel := withBudget(ctx, s.dreamTimeout)
	defer cancel()
	if _, err := s.runDream(dreamCtx, cfg, comp, "idle"); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		applog.Warn("memory", "dream.auto_failed",
			"reason", dreamFailureReason(err),
		)
		return err
	}
	return nil
}
