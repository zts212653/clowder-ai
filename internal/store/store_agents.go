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

// AutoProvisionAgents provisions starter team members once on a blank installation
// strictly from the locally detected CLI adapters, preserving the caller's order.
func (s *Store) AutoProvisionAgents(ctx context.Context, installedAdapters []string) ([]Agent, error) {
	return s.AutoProvisionAgentsWithAccounts(ctx, installedAdapters, nil)
}

// AutoProvisionAgentsWithAccounts provisions starter team members once on a blank installation,
// preserving the caller's adapter order and optionally binding validated account IDs by adapter.
func (s *Store) AutoProvisionAgentsWithAccounts(ctx context.Context, installedAdapters []string, accountByAdapter map[string]string) ([]Agent, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents`).Scan(&count); err != nil {
		return nil, err
	}
	if count > 0 {
		_ = s.SetSetting(ctx, settingAgentsAutoSeeded, "1")
		return []Agent{}, nil
	}

	seededFlag, err := s.GetSetting(ctx, settingAgentsAutoSeeded)
	if err != nil {
		return nil, err
	}
	if seededFlag == "1" {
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
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
		       aliases_json, profile_json, available, sort_order, created_at, updated_at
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
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
		       aliases_json, profile_json, available, sort_order, created_at, updated_at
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
	return nil
}

func (s *Store) CreateAgent(ctx context.Context, a Agent) (Agent, error) {
	if err := ValidateAgentFields(&a); err != nil {
		return Agent{}, err
	}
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

	a.AccountID = strings.TrimSpace(a.AccountID)
	a.Model = strings.TrimSpace(a.Model)
	a.ReasoningEffort = strings.TrimSpace(a.ReasoningEffort)
	a.CodexServiceTier = strings.TrimSpace(a.CodexServiceTier)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agents (
			id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier,
			aliases_json, profile_json, available, sort_order, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.ID, a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier,
		marshalJSON(a.Aliases, "[]"), marshalAgentProfile(a.Profile),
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
	a.AccountID = strings.TrimSpace(a.AccountID)
	a.Model = strings.TrimSpace(a.Model)
	a.ReasoningEffort = strings.TrimSpace(a.ReasoningEffort)
	a.CodexServiceTier = strings.TrimSpace(a.CodexServiceTier)
	_, err = s.db.ExecContext(ctx, `
		UPDATE agents SET
			name = ?, display_name = ?, custom_name = ?, avatar = ?, color = ?, adapter = ?, account_id = ?, model = ?, reasoning_effort = ?, codex_service_tier = ?,
			aliases_json = ?, available = ?, updated_at = ?
		WHERE id = ?`,
		a.Name, a.DisplayName, boolToInt(a.CustomName), a.Avatar, a.Color, a.Adapter, a.AccountID, a.Model, a.ReasoningEffort, a.CodexServiceTier,
		marshalJSON(a.Aliases, "[]"),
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

// ClearAgentAccountID resets account_id to "" for any agent bound to a deleted account
// and clears their cached CLI sessions so the next turn starts cleanly on the active account.
func (s *Store) ClearAgentAccountID(ctx context.Context, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id FROM agents WHERE account_id = ?`, accountID)
	if err != nil {
		return err
	}
	var affected []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			affected = append(affected, id)
		}
	}
	_ = rows.Close()

	now := formatSortableTimestamp(time.Now())
	if _, err := s.db.ExecContext(ctx, `UPDATE agents SET account_id = '', updated_at = ? WHERE account_id = ?`, now, accountID); err != nil {
		return err
	}
	for _, agentID := range affected {
		_ = s.ClearAllAgentSessions(ctx, agentID)
	}
	return nil
}

// ClearUnboundAdapterSessions clears cached CLI sessions and seen-message markers
// for all agents using adapter without a dedicated account_id binding (called when
// the host active account for that adapter changes so turns start cleanly).
func (s *Store) ClearUnboundAdapterSessions(ctx context.Context, adapter string) (affectedAgents int, deletedSessions int, err error) {
	adapter = strings.ToLower(strings.TrimSpace(adapter))
	if adapter == "" {
		return 0, 0, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var affected int64
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM agents WHERE LOWER(adapter) = ? AND TRIM(COALESCE(account_id, '')) = ''`,
		adapter,
	).Scan(&affected); err != nil {
		return 0, 0, err
	}
	if affected == 0 {
		if err := tx.Commit(); err != nil {
			return 0, 0, err
		}
		return 0, 0, nil
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM agent_seen_messages WHERE agent_id IN (SELECT id FROM agents WHERE LOWER(adapter) = ? AND TRIM(COALESCE(account_id, '')) = '')`,
		adapter,
	); err != nil {
		return 0, 0, err
	}
	res, err := tx.ExecContext(ctx,
		`DELETE FROM agent_sessions WHERE agent_id IN (SELECT id FROM agents WHERE LOWER(adapter) = ? AND TRIM(COALESCE(account_id, '')) = '')`,
		adapter,
	)
	if err != nil {
		return 0, 0, err
	}
	deleted, err := res.RowsAffected()
	if err != nil {
		return 0, 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return int(affected), int(deleted), nil
}

// --- Agent Sessions & Seen Messages ---

func (s *Store) GetAgentSession(ctx context.Context, topicID, agentID string) (AgentSession, error) {
	var sess AgentSession
	var updatedRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, updated_at
		FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`, topicID, agentID,
	).Scan(&sess.TopicID, &sess.AgentID, &sess.CLISessionID, &sess.LastSeenSeq, &sess.LastEffort, &sess.LastContextHash, &updatedRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentSession{TopicID: topicID, AgentID: agentID}, nil
	}
	if err != nil {
		return AgentSession{}, err
	}
	sess.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return sess, nil
}

func (s *Store) UpsertAgentSession(ctx context.Context, sess AgentSession) error {
	now := formatSortableTimestamp(time.Now())
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO agent_sessions (topic_id, agent_id, cli_session_id, last_seen_seq, last_effort, last_context_hash, updated_at)
		SELECT ?, ?, ?, ?, ?, ?, ?
		WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?)
		ON CONFLICT(topic_id, agent_id) DO UPDATE SET
			cli_session_id = CASE WHEN excluded.cli_session_id != '' THEN excluded.cli_session_id ELSE agent_sessions.cli_session_id END,
			last_seen_seq = MAX(agent_sessions.last_seen_seq, excluded.last_seen_seq),
			last_effort = excluded.last_effort,
			last_context_hash = CASE WHEN excluded.last_context_hash != '' THEN excluded.last_context_hash ELSE agent_sessions.last_context_hash END,
			updated_at = excluded.updated_at`,
		sess.TopicID, sess.AgentID, sess.CLISessionID, sess.LastSeenSeq, strings.TrimSpace(sess.LastEffort), sess.LastContextHash, now,
		sess.AgentID,
	)
	return err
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
