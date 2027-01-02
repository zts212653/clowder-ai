package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestAgentRoutesPersistenceSyncAndCleanup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "routes.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	// 1. Single-route agent remains legacy-compatible (Routes omitted/nil).
	single, err := st.CreateAgent(ctx, Agent{
		ID: "single", Name: "Single", DisplayName: "Single",
		Adapter: "codex", AccountID: "acc-1", Model: "gpt-6.3-astra",
		Routes:    []AgentRoute{{Adapter: "codex", AccountID: "acc-1", Model: "gpt-6.3-astra", ReasoningEffort: "high"}},
		Available: true,
	})
	if err != nil {
		t.Fatalf("create single: %v", err)
	}
	gotSingle, err := st.GetAgent(ctx, single.ID)
	if err != nil {
		t.Fatalf("get single: %v", err)
	}
	if len(gotSingle.Routes) != 0 || gotSingle.Adapter != "codex" || gotSingle.AccountID != "acc-1" || gotSingle.ReasoningEffort != "high" {
		t.Fatalf("unexpected single-route state: %+v", gotSingle)
	}

	// 2. Multi-route agent mirrors Routes[0] into top-level fields and persists routePolicy.
	multi, err := st.CreateAgent(ctx, Agent{
		ID: "multi", Name: "Multi", DisplayName: "Multi",
		RoutePolicy: RoutePolicyBalance,
		Routes: []AgentRoute{
			{Adapter: "antigravity", AccountID: "agy-1", Model: "claude-opus-5-5", ReasoningEffort: "xhigh"},
			{Adapter: "antigravity", AccountID: "agy-2", Model: "claude-opus-5-5", ReasoningEffort: "xhigh"},
			{Adapter: "pi", AccountID: "provkey:or:k1", Model: "anthropic/claude-opus-4-6", ReasoningEffort: "high"},
		},
		Available: true,
	})
	if err != nil {
		t.Fatalf("create multi: %v", err)
	}
	gotMulti, err := st.GetAgent(ctx, multi.ID)
	if err != nil {
		t.Fatalf("get multi: %v", err)
	}
	if gotMulti.Adapter != "antigravity" || gotMulti.AccountID != "agy-1" || gotMulti.Model != "claude-opus-5-5" || gotMulti.RoutePolicy != RoutePolicyBalance || len(gotMulti.Routes) != 3 {
		t.Fatalf("unexpected multi-route state: %+v", gotMulti)
	}

	// 3. PruneInvalidAgentSessions keeps valid sticky sessions and clears removed ones.
	tpKeep, _ := st.CreateTopic(ctx, Topic{Title: "keep"}, nil)
	tpDrop, _ := st.CreateTopic(ctx, Topic{Title: "drop"}, nil)
	rKeep := gotMulti.Routes[0]
	rDrop := gotMulti.Routes[1]
	_ = st.UpsertAgentSession(ctx, AgentSession{TopicID: tpKeep.ID, AgentID: multi.ID, CLISessionID: "sess-keep", Route: &rKeep})
	_ = st.UpsertAgentSession(ctx, AgentSession{TopicID: tpDrop.ID, AgentID: multi.ID, CLISessionID: "sess-drop", Route: &rDrop})

	nextMulti := gotMulti
	nextMulti.Routes = []AgentRoute{gotMulti.Routes[0], gotMulti.Routes[2]}
	nextMulti, err = st.UpdateAgent(ctx, nextMulti)
	if err != nil {
		t.Fatalf("update multi: %v", err)
	}
	if err := st.PruneInvalidAgentSessions(ctx, multi.ID, gotMulti, nextMulti); err != nil {
		t.Fatalf("prune sessions: %v", err)
	}
	if s, _ := st.GetAgentSession(ctx, tpKeep.ID, multi.ID); s.CLISessionID != "sess-keep" {
		t.Fatalf("expected valid sticky session preserved, got %+v", s)
	}
	if s, _ := st.GetAgentSession(ctx, tpDrop.ID, multi.ID); s.CLISessionID != "" || s.Route != nil {
		t.Fatalf("expected removed route session cleared, got %+v", s)
	}

	// 4. ClearUnboundAdapterSessions clears only unbound sessions, sparing pinned route sessions.
	tpUnbound, _ := st.CreateTopic(ctx, Topic{Title: "unbound"}, nil)
	rUnbound := AgentRoute{Adapter: "antigravity", AccountID: "", Model: "claude-opus-5-5"}
	_ = st.UpsertAgentSession(ctx, AgentSession{TopicID: tpUnbound.ID, AgentID: multi.ID, CLISessionID: "sess-unbound", Route: &rUnbound})
	if _, deleted, err := st.ClearUnboundAdapterSessions(ctx, "antigravity"); err != nil || deleted != 1 {
		t.Fatalf("ClearUnboundAdapterSessions = deleted:%d err:%v, want 1/nil", deleted, err)
	}
	if s, _ := st.GetAgentSession(ctx, tpKeep.ID, multi.ID); s.CLISessionID != "sess-keep" {
		t.Fatalf("expected pinned route session preserved across host switch, got %+v", s)
	}
	if s, _ := st.GetAgentSession(ctx, tpUnbound.ID, multi.ID); s.CLISessionID != "" {
		t.Fatalf("expected unbound route session cleared, got %+v", s)
	}

	// 5. ClearAgentAccountID clears references inside routes_json and top-level account_id + sessions.
	if err := st.ClearAgentAccountID(ctx, "provkey:or:k1"); err != nil {
		t.Fatalf("clear provider binding: %v", err)
	}
	afterProvDel, _ := st.GetAgent(ctx, multi.ID)
	if len(afterProvDel.Routes) != 2 || afterProvDel.Routes[1].AccountID != "" {
		t.Fatalf("expected provider accountId cleared from route[1], got %+v", afterProvDel)
	}
	if s, _ := st.GetAgentSession(ctx, tpKeep.ID, multi.ID); s.CLISessionID != "" {
		t.Fatalf("expected affected agent session cleared on account deletion, got %+v", s)
	}
	if err := st.ClearAgentAccountID(ctx, "agy-1"); err != nil {
		t.Fatalf("clear primary account: %v", err)
	}
	afterPrimaryDel, _ := st.GetAgent(ctx, multi.ID)
	if afterPrimaryDel.AccountID != "" || afterPrimaryDel.Routes[0].AccountID != "" {
		t.Fatalf("expected primary account cleared in both top-level and routes[0], got %+v", afterPrimaryDel)
	}

	// 5b. ClearAgentAccountID preserves route-scoped claude_cache_ttl.
	clMulti, err := st.CreateAgent(ctx, Agent{
		ID: "cl-multi", Name: "ClaudeMulti", DisplayName: "ClaudeMulti",
		Routes: []AgentRoute{
			{Adapter: "claude", AccountID: "cl-1", Model: "claude-opus-4-6", ClaudeCacheTTL: "1h"},
			{Adapter: "claude", AccountID: "cl-2", Model: "claude-sonnet-4-6", ClaudeCacheTTL: "5m"},
		},
		Available: true,
	})
	if err != nil {
		t.Fatalf("create cl-multi: %v", err)
	}
	if clMulti.ClaudeCacheTTL != "1h" || len(clMulti.Routes) != 2 || clMulti.Routes[1].ClaudeCacheTTL != "5m" {
		t.Fatalf("unexpected cl-multi routes: %+v", clMulti)
	}
	if err := st.ClearAgentAccountID(ctx, "cl-1"); err != nil {
		t.Fatalf("clear cl-1: %v", err)
	}
	afterClDel, _ := st.GetAgent(ctx, clMulti.ID)
	if afterClDel.AccountID != "" || afterClDel.ClaudeCacheTTL != "1h" || afterClDel.Routes[0].ClaudeCacheTTL != "1h" || afterClDel.Routes[1].ClaudeCacheTTL != "5m" {
		t.Fatalf("expected claude_cache_ttl preserved after ClearAgentAccountID, got %+v", afterClDel)
	}

	// 6. Legacy empty route_json backfills route ownership on 1->N upgrade and clears if unattributed on N->1 shrink.
	tpLeg, _ := st.CreateTopic(ctx, Topic{Title: "legacy-upgrade"}, nil)
	_ = st.UpsertAgentSession(ctx, AgentSession{TopicID: tpLeg.ID, AgentID: single.ID, CLISessionID: "sess-legacy-a"})
	upgraded := gotSingle
	upgraded.Routes = []AgentRoute{
		{Adapter: "codex", AccountID: "acc-2", Model: "gpt-6.3-astra", ReasoningEffort: "high"},
		gotSingle.PrimaryRoute(),
	}
	upgraded, err = st.UpdateAgent(ctx, upgraded)
	if err != nil {
		t.Fatalf("upgrade single to multi: %v", err)
	}
	if err := st.PruneInvalidAgentSessions(ctx, single.ID, gotSingle, upgraded); err != nil {
		t.Fatalf("prune legacy upgrade: %v", err)
	}
	legSess, _ := st.GetAgentSession(ctx, tpLeg.ID, single.ID)
	if legSess.CLISessionID != "sess-legacy-a" || legSess.Route == nil || legSess.Route.AccountID != "acc-1" {
		t.Fatalf("expected legacy session backfilled to acc-1, got %+v", legSess)
	}
	_, _ = st.db.ExecContext(ctx, `UPDATE agent_sessions SET route_json = '' WHERE topic_id = ? AND agent_id = ?`, tpLeg.ID, single.ID)
	shrunk := upgraded
	shrunk.Routes = []AgentRoute{upgraded.Routes[0]}
	shrunk, err = st.UpdateAgent(ctx, shrunk)
	if err != nil {
		t.Fatalf("shrink multi to single: %v", err)
	}
	if err := st.PruneInvalidAgentSessions(ctx, single.ID, upgraded, shrunk); err != nil {
		t.Fatalf("prune unattributed multi shrink: %v", err)
	}
	if s, _ := st.GetAgentSession(ctx, tpLeg.ID, single.ID); s.CLISessionID != "" {
		t.Fatalf("expected unattributed multi-route session cleared on shrink, got %+v", s)
	}
}
