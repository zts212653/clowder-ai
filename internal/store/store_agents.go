package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

const settingAgentsAutoSeeded = "agents_auto_seeded"

func starterAgentCatalog() []Agent {
	presets := AllCatCafePresets()
	catalog := make([]Agent, 0, len(presets))
	for _, pr := range presets {
		shortName := strings.TrimSpace(pr.MinimalName)
		if shortName == "" {
			shortName = pr.Adapter
		}
		color := strings.TrimSpace(pr.BrandColor)
		if color == "" {
			color = strings.TrimSpace(pr.AccentColor)
		}
		if color == "" {
			color = "#6b6962"
		}
		catalog = append(catalog, Agent{
			ID:          pr.Adapter,
			Name:        shortName,
			DisplayName: shortName,
			Avatar:      "",
			Color:       color,
			Adapter:     pr.Adapter,
			Model:       "",
			Aliases:     []string{},
			Available:   true,
		})
	}
	return catalog
}

// SeedDefaultAgents inserts starter agents when the agents table is empty.
func (s *Store) SeedDefaultAgents(ctx context.Context) error {
	return s.SeedAgentsForAdapters(ctx, nil)
}

// SeedAgentsForAdapters seeds starter agents only for the detected local adapters
// (falling back to starter templates when installedAdapters is empty, used by unit tests).
func (s *Store) SeedAgentsForAdapters(ctx context.Context, installedAdapters []string) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}

	catalog := starterAgentCatalog()
	allow := map[string]bool{}
	for _, id := range installedAdapters {
		allow[strings.ToLower(strings.TrimSpace(id))] = true
	}

	var toSeed []Agent
	if len(allow) > 0 {
		for _, a := range catalog {
			if allow[a.Adapter] {
				toSeed = append(toSeed, a)
			}
		}
	}
	if len(toSeed) == 0 {
		// Fallback starter set when no local CLI is detected (e.g. unit tests / CI).
		for _, a := range catalog {
			if a.ID == "claude" || a.ID == "codex" || a.ID == "gemini" {
				toSeed = append(toSeed, a)
			}
		}
	}

	for _, a := range toSeed {
		if _, err := s.CreateAgent(ctx, a); err != nil {
			return err
		}
	}
	return nil
}

// NeedsAutoProvisionAgents reports whether this store is still a blank installation
// eligible for one-shot starter agent auto-provisioning (0 agents and not yet seeded).
// When agents already exist, it backfills agents_auto_seeded="1".
func (s *Store) NeedsAutoProvisionAgents(ctx context.Context) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&count); err != nil {
		return false, err
	}
	if count > 0 {
		_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
		return false, nil
	}

	seededFlag, err := s.GetSetting(ctx, settingAgentsAutoSeeded)
	if err != nil {
		return false, err
	}
	return seededFlag != "1", nil
}

// AutoProvisionAgents provisions starter team members once on a blank installation
// strictly from the locally detected CLI adapters, preserving the caller's order.
func (s *Store) AutoProvisionAgents(ctx context.Context, installedAdapters []string) ([]Agent, error) {
	return s.AutoProvisionAgentsWithAccounts(ctx, installedAdapters, nil)
}

// AutoProvisionAgentsWithAccounts provisions starter team members once on a blank installation,
// preserving the caller's adapter order and optionally binding validated account IDs by adapter.
func (s *Store) AutoProvisionAgentsWithAccounts(ctx context.Context, installedAdapters []string, accountByAdapter map[string]string) ([]Agent, error) {
	need, err := s.NeedsAutoProvisionAgents(ctx)
	if err != nil {
		return nil, err
	}
	if !need {
		return []Agent{}, nil
	}

	catalog := starterAgentCatalog()
	byAdapter := make(map[string]Agent, len(catalog))
	for _, a := range catalog {
		byAdapter[strings.ToLower(strings.TrimSpace(a.Adapter))] = a
	}

	seen := map[string]bool{}
	created := []Agent{}
	for _, raw := range installedAdapters {
		adp := strings.ToLower(strings.TrimSpace(raw))
		if adp == "" || seen[adp] {
			continue
		}
		seen[adp] = true
		tmpl, ok := byAdapter[adp]
		if !ok {
			continue
		}
		if acctID := strings.TrimSpace(accountByAdapter[adp]); acctID != "" {
			tmpl.AccountID = acctID
		}
		ag, err := s.CreateAgent(ctx, tmpl)
		if err != nil {
			return created, err
		}
		created = append(created, ag)
	}
	if len(created) > 0 {
		if err := s.SetSetting(ctx, settingAgentsAutoSeeded, "1"); err != nil {
			return created, err
		}
	}
	return created, nil
}

// SyncInstalledAgents creates starter team members for any detected local CLI adapter
// not yet represented in the current team, preserving caller order without touching existing members.
// When a starter member's default name collides with an existing member, it automatically picks
// a unique numbered name (with CustomName=true) rather than creating duplicate names.
func (s *Store) SyncInstalledAgents(ctx context.Context, installedAdapters []string) ([]Agent, error) {
	existing, err := s.ListAgents(ctx)
	if err != nil {
		return nil, err
	}
	existingAdapters := map[string]bool{}
	existingIDs := map[string]bool{}
	for _, a := range existing {
		existingAdapters[strings.ToLower(strings.TrimSpace(a.Adapter))] = true
		existingIDs[strings.ToLower(strings.TrimSpace(a.ID))] = true
	}

	style, _ := s.GetUIStyle(ctx)
	loc := s.GetResolvedLocale(ctx)
	known := append([]Agent(nil), existing...)

	catalog := starterAgentCatalog()
	byAdapter := make(map[string]Agent, len(catalog))
	for _, tmpl := range catalog {
		byAdapter[strings.ToLower(strings.TrimSpace(tmpl.Adapter))] = tmpl
	}

	seen := map[string]bool{}
	created := []Agent{}
	for _, raw := range installedAdapters {
		adp := strings.ToLower(strings.TrimSpace(raw))
		if adp == "" || seen[adp] || existingAdapters[adp] {
			continue
		}
		seen[adp] = true
		tmpl, ok := byAdapter[adp]
		if !ok {
			continue
		}
		if existingIDs[strings.ToLower(tmpl.ID)] {
			tmpl.ID = ""
		}
		applyUniqueStarterAgentName(&tmpl, known, style, loc)
		ag, err := s.CreateAgent(ctx, tmpl)
		if err != nil {
			return created, err
		}
		existingAdapters[tmpl.Adapter] = true
		existingIDs[strings.ToLower(ag.ID)] = true
		known = append(known, ag)
		created = append(created, ag)
	}
	if len(created) > 0 {
		_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
	}
	return created, nil
}

// NormalizeAgentNameKey normalizes a member display name or handle for case-insensitive
// duplicate detection, trimming whitespace and any leading '@' characters.
func NormalizeAgentNameKey(raw string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(raw), "@")))
}

// DeriveAgentMentionHandle converts a display name into a whitespace-free mention handle.
func DeriveAgentMentionHandle(displayName string) string {
	fields := strings.Fields(strings.TrimSpace(displayName))
	if len(fields) == 0 {
		return ""
	}
	return strings.Join(fields, "-")
}

func agentIdentityKeys(a Agent) []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range []string{a.DisplayName, a.Name} {
		if k := NormalizeAgentNameKey(raw); k != "" && !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}

// FindDuplicateAgentName checks whether candidate conflicts with any existing member's
// resolved Name or DisplayName under (style, loc), excluding excludeID when non-empty.
func FindDuplicateAgentName(candidate Agent, existing []Agent, excludeID string, style UIStyle, loc i18n.Locale) (string, bool) {
	resolvedCand := ResolveAgentForStyleAndLocale(candidate, style, loc)
	candKeys := agentIdentityKeys(resolvedCand)
	if len(candKeys) == 0 {
		return "", false
	}
	for _, other := range existing {
		if excludeID != "" && other.ID == excludeID {
			continue
		}
		resolvedOther := ResolveAgentForStyleAndLocale(other, style, loc)
		otherKeys := map[string]bool{}
		for _, k := range agentIdentityKeys(resolvedOther) {
			otherKeys[k] = true
		}
		for _, ck := range candKeys {
			if otherKeys[ck] {
				label := strings.TrimSpace(resolvedCand.DisplayName)
				if NormalizeAgentNameKey(label) != ck {
					label = strings.TrimSpace(resolvedCand.Name)
				}
				if label == "" {
					label = ck
				}
				return label, true
			}
		}
	}
	return "", false
}

// HasCrossStyleDefaultNameCollision reports whether any built-in/plugin default name for adapter
// (across UI styles and locales) is already occupied by another member in existing.
func HasCrossStyleDefaultNameCollision(adapter string, existing []Agent, excludeID string, style UIStyle, loc i18n.Locale) bool {
	defaults := DefaultResolvedNamesForAdapter(adapter)
	if len(defaults) == 0 {
		return false
	}
	defaultKeys := make(map[string]bool, len(defaults))
	for _, d := range defaults {
		if k := NormalizeAgentNameKey(d); k != "" {
			defaultKeys[k] = true
		}
	}
	for _, other := range existing {
		if excludeID != "" && other.ID == excludeID {
			continue
		}
		for _, k := range agentIdentityKeys(ResolveAgentForStyleAndLocale(other, style, loc)) {
			if defaultKeys[k] {
				return true
			}
		}
		if other.CustomName {
			for _, k := range agentIdentityKeys(other) {
				if defaultKeys[k] {
					return true
				}
			}
		} else {
			for _, d := range DefaultResolvedNamesForAdapter(other.Adapter) {
				if k := NormalizeAgentNameKey(d); k != "" && defaultKeys[k] {
					return true
				}
			}
		}
	}
	return false
}

// PickUniqueAgentName picks a non-colliding displayName and mention handle starting from baseName,
// avoiding collisions with any existing member's resolved Name or DisplayName under (style, loc).
func PickUniqueAgentName(baseName string, existing []Agent, style UIStyle, loc i18n.Locale) (displayName, handle string, usedBase bool) {
	base := strings.TrimSpace(baseName)
	if base == "" {
		base = "Member"
	}
	used := make(map[string]bool, len(existing)*2)
	for _, other := range existing {
		resolved := ResolveAgentForStyleAndLocale(other, style, loc)
		for _, k := range agentIdentityKeys(resolved) {
			used[k] = true
		}
	}
	isFree := func(display string) bool {
		h := DeriveAgentMentionHandle(display)
		return !used[NormalizeAgentNameKey(display)] && !used[NormalizeAgentNameKey(h)]
	}
	if isFree(base) {
		return base, DeriveAgentMentionHandle(base), true
	}
	for n := 2; n < 10000; n++ {
		display := fmt.Sprintf("%s %d", base, n)
		if isFree(display) {
			return display, DeriveAgentMentionHandle(display), false
		}
	}
	fallback := fmt.Sprintf("%s %d", base, time.Now().UnixMilli())
	return fallback, DeriveAgentMentionHandle(fallback), false
}

func applyUniqueStarterAgentName(tmpl *Agent, existing []Agent, style UIStyle, loc i18n.Locale) {
	resolved := ResolveAgentForStyleAndLocale(*tmpl, style, loc)
	base := strings.TrimSpace(resolved.DisplayName)
	if base == "" {
		base = strings.TrimSpace(resolved.Name)
	}
	if _, dup := FindDuplicateAgentName(*tmpl, existing, "", style, loc); dup {
		displayName, handle, _ := PickUniqueAgentName(base, existing, style, loc)
		tmpl.DisplayName = displayName
		tmpl.Name = handle
		tmpl.CustomName = true
		return
	}
	if !tmpl.CustomName && HasCrossStyleDefaultNameCollision(tmpl.Adapter, existing, "", style, loc) {
		tmpl.DisplayName = base
		if h := DeriveAgentMentionHandle(base); h != "" {
			tmpl.Name = h
		} else {
			tmpl.Name = base
		}
		tmpl.CustomName = true
	}
}

// --- Agents ---

func (s *Store) ListAgents(ctx context.Context) ([]Agent, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier, claude_cache_ttl,
		       routes_json, route_policy, aliases_json, profile_json, available, sort_order, created_at, updated_at
		FROM agents ORDER BY sort_order ASC, created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Agent{}
	for rows.Next() {
		a, err := scanAgent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) GetAgent(ctx context.Context, id string) (Agent, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier, claude_cache_ttl,
		       routes_json, route_policy, aliases_json, profile_json, available, sort_order, created_at, updated_at
		FROM agents WHERE id = ?`, id)
	a, err := scanAgent(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Agent{}, ErrNotFound
	}
	return a, err
}

// ValidateAgentFields checks text length bounds and sanitizes the avatar field in place.
func ValidateAgentFields(a *Agent) error {
	if err := CheckMaxRunes("name", a.Name, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("displayName", a.DisplayName, MaxTitleRunes); err != nil {
		return err
	}
	cleanAvatar, err := SanitizeAgentAvatar(a.Avatar)
	if err != nil {
		return err
	}
	a.Avatar = cleanAvatar
	if err := CheckMaxRunes("color", a.Color, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("model", a.Model, MaxTitleRunes); err != nil {
		return err
	}
	if err := CheckMaxRuneList("aliases", a.Aliases, MaxTitleRunes); err != nil {
		return err
	}
	switch NormalizeAgentRoutePolicy(a.RoutePolicy) {
	case "", RoutePolicyBalance:
	default:
		return errors.New("invalid routePolicy")
	}
	if err := validateAgentRouteOptions(a.CodexServiceTier, a.ClaudeCacheTTL); err != nil {
		return err
	}
	if len(a.Routes) > MaxAgentRoutes {
		return fmt.Errorf("routes exceeds maximum of %d", MaxAgentRoutes)
	}
	for _, r := range a.Routes {
		if strings.TrimSpace(r.Adapter) == "" {
			return errors.New("route adapter is required")
		}
		if err := CheckMaxRunes("model", r.Model, MaxTitleRunes); err != nil {
			return err
		}
		if err := validateAgentRouteOptions(r.CodexServiceTier, r.ClaudeCacheTTL); err != nil {
			return err
		}
	}
	return nil
}

func validateAgentRouteOptions(codexServiceTier, claudeCacheTTL string) error {
	switch strings.TrimSpace(codexServiceTier) {
	case "", "default", "priority":
	default:
		return errors.New("invalid codexServiceTier")
	}
	switch strings.TrimSpace(claudeCacheTTL) {
	case "", "5m", "1h":
	default:
		return errors.New("invalid claudeCacheTtl")
	}
	return nil
}

func (s *Store) CreateAgent(ctx context.Context, a Agent) (Agent, error) {
	if err := ValidateAgentFields(&a); err != nil {
		return Agent{}, err
	}
	a.SyncRoutes()
	now := time.Now().UTC()
	if strings.TrimSpace(a.ID) == "" {
		a.ID = uuid.NewString()[:8]
	}
	if strings.TrimSpace(a.Name) == "" {
		a.Name = a.ID
	}
	if strings.TrimSpace(a.DisplayName) == "" {
		a.DisplayName = a.Name
	}
	if strings.TrimSpace(a.Color) == "" {
		a.Color = "#2383e2"
	}
	if a.Aliases == nil {
		a.Aliases = []string{}
	}
	if isZeroAgentProfile(a.Profile) {
		a.Profile = DefaultAgentProfile()
	} else {
		if err := validateAgentProfile(a.Profile); err != nil {
			return Agent{}, err
		}
		a.Profile = NormalizeAgentProfile(a.Profile)
	}
	if a.SortOrder <= 0 {
		var maxOrder int
		_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(sort_order), 0) FROM agents`).Scan(&maxOrder)
		a.SortOrder = maxOrder + 1
	}
	a.CreatedAt = now
	a.UpdatedAt = now

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agents (
			id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier, claude_cache_ttl,
			routes_json, route_policy, aliases_json, profile_json, available, sort_order, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.ID, a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier, a.ClaudeCacheTTL,
		marshalAgentRoutes(a.Routes), a.RoutePolicy, marshalJSON(a.Aliases, "[]"), marshalAgentProfile(a.Profile),
		boolToInt(a.Available), a.SortOrder, formatSortableTimestamp(now), formatSortableTimestamp(now),
	)
	if err != nil {
		return Agent{}, err
	}
	_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
	return a, nil
}

func (s *Store) UpdateAgent(ctx context.Context, a Agent) (Agent, error) {
	if err := ValidateAgentFields(&a); err != nil {
		return Agent{}, err
	}
	existing, err := s.GetAgent(ctx, a.ID)
	if err != nil {
		return Agent{}, err
	}
	a.SyncRoutes()
	a.SortOrder = existing.SortOrder
	a.CreatedAt = existing.CreatedAt
	a.UpdatedAt = time.Now().UTC()
	if a.Aliases == nil {
		a.Aliases = []string{}
	}
	// Reject explicit oversized profiles before dropping profile_json from the SQL;
	// profile_json itself is never written by ordinary member updates (ADR 019).
	if !isZeroAgentProfile(a.Profile) {
		if err := validateAgentProfile(a.Profile); err != nil {
			return Agent{}, err
		}
	}
	// ADR 019: profile_json is owned exclusively by UpdateAgentProfile/RestoreAgentProfile.
	// Ordinary member updates never include profile_json in the SQL SET list, so a
	// concurrent profile update cannot be overwritten by a routine settings save.
	_, err = s.db.ExecContext(ctx, `
		UPDATE agents SET
			name = ?, display_name = ?, custom_name = ?, avatar = ?, color = ?, adapter = ?, account_id = ?, model = ?, reasoning_effort = ?, codex_service_tier = ?, claude_cache_ttl = ?,
			routes_json = ?, route_policy = ?, aliases_json = ?, available = ?, updated_at = ?
		WHERE id = ?`,
		a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier, a.ClaudeCacheTTL,
		marshalAgentRoutes(a.Routes), a.RoutePolicy, marshalJSON(a.Aliases, "[]"),
		boolToInt(a.Available), formatSortableTimestamp(a.UpdatedAt), a.ID,
	)
	if err != nil {
		return Agent{}, err
	}
	updated, err := s.GetAgent(ctx, a.ID)
	if err == nil {
		updated.UpdatedAt = a.UpdatedAt
	}
	return updated, err
}

// ReorderAgents persists a new explicit display/execution order for agents.
// Valid IDs in orderedIDs are placed first (in order, deduplicated), followed by
// any remaining existing agents in their prior relative order.
func (s *Store) ReorderAgents(ctx context.Context, orderedIDs []string) error {
	existing, err := s.ListAgents(ctx)
	if err != nil {
		return err
	}
	if len(existing) == 0 {
		return nil
	}
	valid := make(map[string]bool, len(existing))
	for _, a := range existing {
		valid[a.ID] = true
	}
	seen := make(map[string]bool, len(existing))
	finalOrder := make([]string, 0, len(existing))
	for _, raw := range orderedIDs {
		id := strings.TrimSpace(raw)
		if id == "" || !valid[id] || seen[id] {
			continue
		}
		seen[id] = true
		finalOrder = append(finalOrder, id)
	}
	for _, a := range existing {
		if !seen[a.ID] {
			finalOrder = append(finalOrder, a.ID)
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `UPDATE agents SET sort_order = ? WHERE id = ?`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for idx, id := range finalOrder {
		if _, err := stmt.ExecContext(ctx, idx+1, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// --- Agent Sessions & Seen Messages ---

func (s *Store) GetAgentSession(ctx context.Context, topicID, agentID string) (AgentSession, error) {
	var sess AgentSession
	var routeRaw, updatedRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, route_json, updated_at
		FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`, topicID, agentID,
	).Scan(&sess.TopicID, &sess.AgentID, &sess.CLISessionID, &sess.LastSeenSeq, &sess.LastEffort, &sess.LastContextHash, &routeRaw, &updatedRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentSession{TopicID: topicID, AgentID: agentID}, nil
	}
	if err != nil {
		return AgentSession{}, err
	}
	sess.Route = unmarshalAgentSessionRoute(routeRaw)
	sess.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return sess, nil
}

func (s *Store) UpsertAgentSession(ctx context.Context, sess AgentSession) error {
	now := formatSortableTimestamp(time.Now())
	routeRaw := marshalAgentSessionRoute(sess.Route)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agent_sessions (topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, route_json, updated_at)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?
		WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?)
		ON CONFLICT(topic_id, agent_id) DO UPDATE SET
			cli_session_id = CASE WHEN excluded.cli_session_id != '' THEN excluded.cli_session_id ELSE agent_sessions.cli_session_id END,
			last_seen_seq = MAX(agent_sessions.last_seen_seq, excluded.last_seen_seq),
			last_effort = excluded.last_effort,
			last_context_hash = CASE WHEN excluded.last_context_hash != '' THEN excluded.last_context_hash ELSE agent_sessions.last_context_hash END,
			route_json = CASE WHEN excluded.route_json != '' THEN excluded.route_json ELSE agent_sessions.route_json END,
			updated_at = excluded.updated_at`,
		sess.TopicID, sess.AgentID, sess.CLISessionID, sess.LastSeenSeq, strings.TrimSpace(sess.LastEffort), sess.LastContextHash, routeRaw, now,
		sess.AgentID,
	)
	return err
}

// CLISessionRef summarizes a persisted CLI session binding alongside its topic liveness.
type CLISessionRef struct {
	SessionID      string
	TopicID        string
	TopicStatus    TopicStatus
	TopicArchived  bool
	SessionUpdated time.Time
	TopicUpdated   time.Time
}

// ListCLISessionRefs returns every non-empty persisted CLI session binding joined with its topic state.
func (s *Store) ListCLISessionRefs(ctx context.Context) ([]CLISessionRef, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT s.cli_session_id, s.topic_id, COALESCE(t.status, ''), COALESCE(t.archived_at, ''), s.updated_at, COALESCE(t.updated_at, '')
		FROM agent_sessions s
		LEFT JOIN topics t ON t.id = s.topic_id
		WHERE s.cli_session_id != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []CLISessionRef
	for rows.Next() {
		var ref CLISessionRef
		var statusRaw, archivedRaw, sessUpdatedRaw, topicUpdatedRaw string
		if err := rows.Scan(&ref.SessionID, &ref.TopicID, &statusRaw, &archivedRaw, &sessUpdatedRaw, &topicUpdatedRaw); err != nil {
			return nil, err
		}
		ref.TopicStatus = TopicStatus(statusRaw)
		ref.TopicArchived = strings.TrimSpace(archivedRaw) != ""
		ref.SessionUpdated, _ = time.Parse(time.RFC3339Nano, sessUpdatedRaw)
		ref.TopicUpdated, _ = time.Parse(time.RFC3339Nano, topicUpdatedRaw)
		out = append(out, ref)
	}
	return out, rows.Err()
}

// ClearAllAgentSessions clears all persisted CLI session bindings for an agent across
// every topic (used when the agent switches harness or independently bound account).
func (s *Store) ClearAllAgentSessions(ctx context.Context, agentID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_seen_messages WHERE agent_id = ?`, agentID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM agent_sessions WHERE agent_id = ?`, agentID); err != nil {
		return err
	}
	return tx.Commit()
}

// ClearAgentSession resets both the persisted CLI session binding and all exact
// delivered-message markers for (topicID, agentID) so the next turn rebuilds
// full topic context from scratch.
func (s *Store) ClearAgentSession(ctx context.Context, topicID, agentID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM agent_seen_messages WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	); err != nil {
		return err
	}
	return tx.Commit()
}

// ListSeenMessageIDs returns the exact set of message IDs already delivered to
// (topicID, agentID) in its current CLI session.
func (s *Store) ListSeenMessageIDs(ctx context.Context, topicID, agentID string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT message_id FROM agent_seen_messages WHERE topic_id = ? AND agent_id = ?`,
		topicID, agentID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

// MarkMessagesSeen atomically records that the given message IDs have been delivered
// to (topicID, agentID). Empty IDs are skipped; duplicates are ignored idempotently.
func (s *Store) MarkMessagesSeen(ctx context.Context, topicID, agentID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}
	now := formatSortableTimestamp(time.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT OR IGNORE INTO agent_seen_messages (topic_id, agent_id, message_id, seen_at)
		SELECT ?, ?, ?, ?
		WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, id := range messageIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, err := stmt.ExecContext(ctx, topicID, agentID, id, now, agentID); err != nil {
			return err
		}
	}
	return tx.Commit()
}
