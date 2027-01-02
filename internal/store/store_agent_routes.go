package store

import (
	"context"
	"strings"
	"time"
)

func marshalAgentRoutes(routes []AgentRoute) string {
	if len(routes) <= 1 {
		return ""
	}
	return marshalJSON(routes, "")
}

func unmarshalAgentRoutes(raw string) []AgentRoute {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" {
		return nil
	}
	var parsed []AgentRoute
	unmarshalJSON(raw, &parsed)
	if len(parsed) == 0 {
		return nil
	}
	out := make([]AgentRoute, 0, len(parsed))
	for _, r := range parsed {
		nr := NormalizeAgentRoute(r)
		if nr.Adapter == "" {
			continue
		}
		out = append(out, nr)
	}
	if len(out) <= 1 {
		return nil
	}
	return out
}

func marshalAgentSessionRoute(r *AgentRoute) string {
	if r == nil {
		return ""
	}
	nr := NormalizeAgentRoute(*r)
	if nr.Adapter == "" {
		return ""
	}
	return marshalJSON(nr, "")
}

func unmarshalAgentSessionRoute(raw string) *AgentRoute {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var r AgentRoute
	unmarshalJSON(raw, &r)
	nr := NormalizeAgentRoute(r)
	if nr.Adapter == "" {
		return nil
	}
	return &nr
}

func dedupeAgentRoutes(routes []AgentRoute) []AgentRoute {
	if len(routes) <= 1 {
		return routes
	}
	out := make([]AgentRoute, 0, len(routes))
	for _, r := range routes {
		nr := NormalizeAgentRoute(r)
		if nr.Adapter == "" {
			continue
		}
		dup := false
		for _, prev := range out {
			if prev == nr {
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, nr)
		}
	}
	return out
}

// ClearAgentAccountID resets references to a deleted account or API key across both
// top-level account_id and multi-route chains, and clears affected CLI sessions so
// subsequent turns never reuse stale credentials.
func (s *Store) ClearAgentAccountID(ctx context.Context, accountID string) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, adapter, account_id, model, reasoning_effort, codex_service_tier, claude_cache_ttl, routes_json
		FROM agents
		WHERE account_id = ? OR instr(routes_json, ?) > 0`, accountID, accountID)
	if err != nil {
		return err
	}
	type agentRow struct {
		id, adapter, accountID, model, effort, tier, cacheTTL, routesRaw string
	}
	var candidates []agentRow
	for rows.Next() {
		var r agentRow
		if err := rows.Scan(&r.id, &r.adapter, &r.accountID, &r.model, &r.effort, &r.tier, &r.cacheTTL, &r.routesRaw); err == nil {
			candidates = append(candidates, r)
		}
	}
	_ = rows.Close()

	now := formatSortableTimestamp(time.Now())
	var affected []string
	for _, row := range candidates {
		routes := unmarshalAgentRoutes(row.routesRaw)
		changed := false
		if strings.TrimSpace(row.accountID) == accountID {
			row.accountID = ""
			changed = true
		}
		if len(routes) > 0 {
			for i := range routes {
				if strings.TrimSpace(routes[i].AccountID) == accountID {
					routes[i].AccountID = ""
					changed = true
				}
			}
			if changed {
				routes = dedupeAgentRoutes(routes)
				if len(routes) > 0 {
					row.adapter = routes[0].Adapter
					row.accountID = routes[0].AccountID
					row.model = routes[0].Model
					row.effort = routes[0].ReasoningEffort
					row.tier = routes[0].CodexServiceTier
					row.cacheTTL = routes[0].ClaudeCacheTTL
				}
			}
		}
		if !changed {
			continue
		}
		if _, err := s.db.ExecContext(ctx, `
			UPDATE agents
			SET adapter = ?, account_id = ?, model = ?, reasoning_effort = ?, codex_service_tier = ?, claude_cache_ttl = ?, routes_json = ?, updated_at = ?
			WHERE id = ?`,
			row.adapter, row.accountID, row.model, row.effort, row.tier, row.cacheTTL, marshalAgentRoutes(routes), now, row.id,
		); err != nil {
			return err
		}
		affected = append(affected, row.id)
	}
	for _, agentID := range affected {
		_ = s.ClearAllAgentSessions(ctx, agentID)
	}
	sessRows, err := s.db.QueryContext(ctx, `SELECT topic_id, agent_id, route_json FROM agent_sessions WHERE instr(route_json, ?) > 0`, accountID)
	if err == nil {
		type sessKey struct{ topicID, agentID string }
		var stale []sessKey
		for sessRows.Next() {
			var tid, aid, raw string
			if sessRows.Scan(&tid, &aid, &raw) == nil {
				if r := unmarshalAgentSessionRoute(raw); r != nil && r.AccountID == accountID {
					stale = append(stale, sessKey{tid, aid})
				}
			}
		}
		_ = sessRows.Close()
		for _, k := range stale {
			_ = s.ClearAgentSession(ctx, k.topicID, k.agentID)
		}
	}
	return nil
}

// ClearUnboundAdapterSessions clears cached CLI sessions and seen-message markers
// for sessions bound to adapter without a dedicated account_id (called when the host
// active account for that adapter changes so turns start cleanly without disturbing
// sessions pinned to dedicated accounts on other routes).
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

	agentSet := map[string]bool{}
	aRows, err := tx.QueryContext(ctx,
		`SELECT id FROM agents WHERE LOWER(adapter) = ? AND TRIM(COALESCE(account_id, '')) = ''`,
		adapter,
	)
	if err != nil {
		return 0, 0, err
	}
	for aRows.Next() {
		var id string
		if aRows.Scan(&id) == nil {
			agentSet[id] = true
		}
	}
	_ = aRows.Close()

	sRows, err := tx.QueryContext(ctx, `
		SELECT s.topic_id, s.agent_id, s.route_json, a.adapter, a.account_id
		FROM agent_sessions s
		JOIN agents a ON a.id = s.agent_id`)
	if err != nil {
		return 0, 0, err
	}
	type sessPair struct{ topicID, agentID string }
	var toDelete []sessPair
	for sRows.Next() {
		var tid, aid, routeRaw, agAdp, agAcc string
		if sRows.Scan(&tid, &aid, &routeRaw, &agAdp, &agAcc) != nil {
			continue
		}
		if r := unmarshalAgentSessionRoute(routeRaw); r != nil {
			if strings.EqualFold(r.Adapter, adapter) && strings.TrimSpace(r.AccountID) == "" {
				toDelete = append(toDelete, sessPair{tid, aid})
				agentSet[aid] = true
			}
		} else if strings.EqualFold(strings.TrimSpace(agAdp), adapter) && strings.TrimSpace(agAcc) == "" {
			toDelete = append(toDelete, sessPair{tid, aid})
			agentSet[aid] = true
		}
	}
	_ = sRows.Close()

	var deleted int64
	for _, p := range toDelete {
		if _, err := tx.ExecContext(ctx, `DELETE FROM agent_seen_messages WHERE topic_id = ? AND agent_id = ?`, p.topicID, p.agentID); err != nil {
			return 0, 0, err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM agent_sessions WHERE topic_id = ? AND agent_id = ?`, p.topicID, p.agentID)
		if err != nil {
			return 0, 0, err
		}
		if n, rErr := res.RowsAffected(); rErr == nil {
			deleted += n
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return len(agentSet), int(deleted), nil
}

// PruneInvalidAgentSessions removes cached sessions for agentID whose sticky route is
// no longer present after updating agent routes, preserving unaffected topic sessions
// and single-route same-account model updates.
func (s *Store) PruneInvalidAgentSessions(ctx context.Context, agentID string, prev, next Agent) error {
	prevRoutes := prev.EffectiveRoutes()
	nextRoutes := next.EffectiveRoutes()
	if len(prevRoutes) == 1 && len(nextRoutes) == 1 {
		if prevRoutes[0].SameIdentity(nextRoutes[0]) {
			return nil
		}
		return s.ClearAllAgentSessions(ctx, agentID)
	}

	rows, err := s.db.QueryContext(ctx, `SELECT topic_id, route_json FROM agent_sessions WHERE agent_id = ?`, agentID)
	if err != nil {
		return err
	}
	type sessItem struct {
		topicID  string
		routeRaw string
	}
	var items []sessItem
	for rows.Next() {
		var it sessItem
		if rows.Scan(&it.topicID, &it.routeRaw) == nil {
			items = append(items, it)
		}
	}
	_ = rows.Close()

	for _, it := range items {
		sticky := unmarshalAgentSessionRoute(it.routeRaw)
		keep := false
		backfillLegacy := false
		if sticky != nil {
			for _, cand := range nextRoutes {
				if cand.SameSlot(*sticky) {
					keep = true
					break
				}
			}
		} else if len(prevRoutes) == 1 {
			eff := prev.PrimaryRoute()
			for _, cand := range nextRoutes {
				if cand.SameSlot(eff) {
					keep = true
					backfillLegacy = len(nextRoutes) > 1
					break
				}
			}
		}
		if !keep {
			if err := s.ClearAgentSession(ctx, it.topicID, agentID); err != nil {
				return err
			}
		} else if backfillLegacy {
			eff := prev.PrimaryRoute()
			if _, err := s.db.ExecContext(ctx,
				`UPDATE agent_sessions SET route_json = ? WHERE topic_id = ? AND agent_id = ?`,
				marshalAgentSessionRoute(&eff), it.topicID, agentID,
			); err != nil {
				return err
			}
		}
	}
	return nil
}
