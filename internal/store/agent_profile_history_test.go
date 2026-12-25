package store

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
)

func seedProfileAgent(t *testing.T, st *Store, id string) Agent {
	t.Helper()
	ag, err := st.CreateAgent(context.Background(), Agent{
		ID:          id,
		Name:        "测试猫",
		DisplayName: "测试猫",
		Adapter:     "mock",
		Available:   true,
	})
	if err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	return ag
}

func TestAgentProfileConcurrentMemberAndProfileWrites(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	seedProfileAgent(t, st, "pm")

	summary := "统筹与验收"
	first, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &summary})
	if err != nil {
		t.Fatalf("initial summary: %v", err)
	}
	if first.Profile.Version != 1 {
		t.Fatalf("expected legacy v0 first edit to become v1, got %d", first.Profile.Version)
	}

	// Stale member struct captured before a profile update: routine member settings
	// must not write profile_json at all, so both changes survive.
	stale, err := st.GetAgent(ctx, "pm")
	if err != nil {
		t.Fatalf("GetAgent: %v", err)
	}
	strengths := "边界检查与回归测试"
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: &strengths, ExpectedVersion: &first.Profile.Version}); err != nil {
		t.Fatalf("profile update: %v", err)
	}
	stale.Model = "mock-v2"
	stale.Profile.Summary = "被覆盖的旧摘要"
	saved, err := st.UpdateAgent(ctx, stale)
	if err != nil {
		t.Fatalf("UpdateAgent: %v", err)
	}
	if saved.Model != "mock-v2" {
		t.Fatalf("expected member setting applied, got %q", saved.Model)
	}
	if saved.Profile.Summary != summary || saved.Profile.Strengths != strengths || saved.Profile.Version != 2 {
		t.Fatalf("member update clobbered profile: %+v", saved.Profile)
	}

	// Real concurrent goroutines keep both writes as well.
	var wg sync.WaitGroup
	updatedModel := "mock-v3"
	updatedCautions := "禁止跳过验证"
	wg.Add(2)
	go func() {
		defer wg.Done()
		ag, gerr := st.GetAgent(ctx, "pm")
		if gerr != nil {
			t.Errorf("concurrent GetAgent: %v", gerr)
			return
		}
		ag.Model = updatedModel
		if _, uerr := st.UpdateAgent(ctx, ag); uerr != nil {
			t.Errorf("concurrent UpdateAgent: %v", uerr)
		}
	}()
	go func() {
		defer wg.Done()
		if _, uerr := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Cautions: &updatedCautions, ExpectedVersion: &saved.Profile.Version}); uerr != nil {
			t.Errorf("concurrent UpdateAgentProfile: %v", uerr)
		}
	}()
	wg.Wait()

	final, err := st.GetAgent(ctx, "pm")
	if err != nil {
		t.Fatalf("final GetAgent: %v", err)
	}
	if final.Model != updatedModel || final.Profile.Summary != summary || final.Profile.Strengths != strengths || final.Profile.Cautions != updatedCautions {
		t.Fatalf("concurrent writes lost data: model=%q profile=%+v", final.Model, final.Profile)
	}
}

func TestAgentProfileOptimisticLockAndCASConflict(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	seedProfileAgent(t, st, "pm")

	summary := "初次写入"
	v1, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &summary})
	if err != nil {
		t.Fatalf("v1: %v", err)
	}
	if v1.Profile.Version != 1 {
		t.Fatalf("expected v1, got %d", v1.Profile.Version)
	}
	base := v1.Profile.Version

	// Two writers submit the same baseline version: exactly one wins.
	a := "方案甲"
	b := "方案乙"
	var wg sync.WaitGroup
	results := make([]error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, results[0] = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: &a, ExpectedVersion: &base})
	}()
	go func() {
		defer wg.Done()
		_, results[1] = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Cautions: &b, ExpectedVersion: &base})
	}()
	wg.Wait()
	wins, conflicts := 0, 0
	for _, werr := range results {
		switch {
		case werr == nil:
			wins++
		case errors.Is(werr, ErrAgentProfileConflict):
			conflicts++
		default:
			t.Fatalf("unexpected error: %v", werr)
		}
	}
	if wins != 1 || conflicts != 1 {
		t.Fatalf("expected 1 win + 1 conflict, got wins=%d conflicts=%d errors=%v", wins, conflicts, results)
	}

	// A stale expectedVersion is rejected with conflict and returns the fresh content.
	stale := base
	after, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: &a, ExpectedVersion: &stale})
	if !errors.Is(err, ErrAgentProfileConflict) {
		t.Fatalf("expected conflict on stale version, got %v", err)
	}
	if after.Profile.Version != base+1 {
		t.Fatalf("conflict result should carry current version %d, got %d", base+1, after.Profile.Version)
	}
}

func TestAgentProfilePinnedFieldProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	seedProfileAgent(t, st, "pm")

	summary := "统筹与验收"
	strengths := "边界检查"
	cautions := "珍贵底线"
	saved, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary:   &summary,
		Strengths: &strengths,
		Cautions:  &cautions,
	})
	if err != nil {
		t.Fatalf("seed fields: %v", err)
	}
	pins := []string{"summary", "cautions"}
	pinned, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		PinnedFields:    &pins,
		ExpectedVersion: &saved.Profile.Version,
	})
	if err != nil {
		t.Fatalf("pin fields: %v", err)
	}
	if len(pinned.Profile.PinnedFields) != 2 || pinned.Profile.Version <= saved.Profile.Version {
		t.Fatalf("expected pinned config version bump, got %+v", pinned.Profile)
	}
	if len(pinned.Profile.History) != len(saved.Profile.History) {
		t.Fatalf("metadata-only change must not create a history snapshot: %+v", pinned.Profile.History)
	}
	badPins := []string{"permissions"}
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{PinnedFields: &badPins}); !errors.Is(err, ErrAgentProfileBadRequest) {
		t.Fatalf("expected unknown pinned field rejected as bad request, got %v", err)
	}

	newVal := "想改固定项"
	for name, patch := range map[string]AgentProfilePatch{
		"modify pinned cautions": {Cautions: &newVal, ByAgent: true},
		"empty pinned field":     {Cautions: strPtr(""), ByAgent: true},
		"clear pinned fields":    {Clear: true, ByAgent: true},
		"self unlock":            {ByAgent: true, AutoUpdate: boolPtr(true)},
		"agent repin":            {ByAgent: true, PinnedFields: &[]string{}},
	} {
		if _, err := st.UpdateAgentProfile(ctx, "pm", patch); !errors.Is(err, ErrAgentProfileLocked) {
			t.Fatalf("%s: expected ErrAgentProfileLocked, got %v", name, err)
		}
	}
	// A pinned summary stays silently protected by the existing summary rule;
	// the agent cannot alter it even as part of a mixed patch.
	otherSummary := "篡改摘要"
	dynamicMix := "动态优势"
	afterSummaryAttempt, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &otherSummary, Strengths: &dynamicMix, ByAgent: true})
	if err != nil {
		t.Fatalf("agent mixed patch with pinned summary: %v", err)
	}
	if afterSummaryAttempt.Profile.Summary != summary || afterSummaryAttempt.Profile.Strengths != dynamicMix {
		t.Fatalf("pinned summary changed or dynamic field lost: %+v", afterSummaryAttempt.Profile)
	}

	// Non-pinned dynamic field can still evolve for an unlocked member.
	dynamic := "动态优势二"
	afterAgent, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: &dynamic, ByAgent: true})
	if err != nil {
		t.Fatalf("agent update non-pinned field: %v", err)
	}
	if afterAgent.Profile.Strengths != dynamic || afterAgent.Profile.Cautions != cautions || afterAgent.Profile.Summary != summary {
		t.Fatalf("pinned content changed unexpectedly: %+v", afterAgent.Profile)
	}

	// Human lock state is respected; restoring does not change lock/pin state.
	pinnedOff := false
	locked, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{AutoUpdate: &pinnedOff})
	if err != nil {
		t.Fatalf("human lock: %v", err)
	}
	if locked.Profile.AutoUpdate {
		t.Fatalf("expected locked profile")
	}
}

func TestAgentProfileHistoryEvictionAndRestore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	seedProfileAgent(t, st, "pm")

	// Create 12 content versions so history reaches its 10-snapshot cap.
	var last Agent
	for i := 0; i < 12; i++ {
		var val string
		if i == 0 {
			val = "v0-summary"
		} else {
			val = "v" + string(rune('a'+i)) + "-summary"
		}
		last, err = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &val})
		if err != nil {
			t.Fatalf("iteration %d: %v", i, err)
		}
	}
	if last.Profile.Version != 12 {
		t.Fatalf("expected version 12, got %d", last.Profile.Version)
	}
	if len(last.Profile.History) != AgentProfileHistoryLimit {
		t.Fatalf("expected history capped at %d, got %d", AgentProfileHistoryLimit, len(last.Profile.History))
	}
	oldest := last.Profile.History[0]
	if oldest.Version != 2 {
		t.Fatalf("expected oldest kept snapshot v2, got v%d", oldest.Version)
	}
	if _, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{
		SnapshotVersion: int64Ptr(1),
		ExpectedVersion: last.Profile.Version,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected evicted snapshot to return ErrNotFound, got %v", err)
	}

	// Restoring requires explicit expectedVersion and an existing snapshot.
	if _, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{SnapshotVersion: int64Ptr(5)}); !errors.Is(err, ErrAgentProfileBadRequest) {
		t.Fatalf("expected 400 for missing expectedVersion, got %v", err)
	}
	if _, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{SnapshotVersion: int64Ptr(5), ExpectedVersion: 1}); !errors.Is(err, ErrAgentProfileConflict) {
		t.Fatalf("expected conflict on stale expectedVersion, got %v", err)
	}
	if _, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{SnapshotVersion: int64Ptr(5), ExpectedVersion: last.Profile.Version, Field: "unknown"}); !errors.Is(err, ErrAgentProfileBadRequest) {
		t.Fatalf("expected 400 for unknown field, got %v", err)
	}

	// Restore a single field snapshot after a manual edit: the manual edit is
	// snapshotted first so it can be found in History, and lock state is untouched.
	pins := []string{"cautions"}
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{PinnedFields: &pins}); err != nil {
		t.Fatalf("pin cautions: %v", err)
	}
	current, err := st.GetAgent(ctx, "pm")
	if err != nil {
		t.Fatalf("GetAgent current: %v", err)
	}
	manualSummary := "手改后的摘要"
	edited, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
		Summary:         &manualSummary,
		Cautions:        strPtr("人工锁定的注意事项"),
		ExpectedVersion: &current.Profile.Version,
	})
	if err != nil {
		t.Fatalf("manual edit: %v", err)
	}
	if len(edited.Profile.History) == 0 {
		t.Fatalf("expected history after manual edit")
	}
	target := edited.Profile.History[len(edited.Profile.History)-1] // snapshot before manual edit
	// Restore summary from the pre-edit snapshot; cautions remain the manual value.
	restored, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{
		SnapshotVersion: int64Ptr(target.Version),
		ExpectedVersion: edited.Profile.Version,
		Field:           "summary",
	})
	if err != nil {
		t.Fatalf("restore field: %v", err)
	}
	if restored.Profile.Summary != target.Summary {
		t.Fatalf("restored summary %q, want %q", restored.Profile.Summary, target.Summary)
	}
	if restored.Profile.Cautions != "人工锁定的注意事项" {
		t.Fatalf("field restore changed other field: %q", restored.Profile.Cautions)
	}
	if restored.Profile.Version != edited.Profile.Version+1 {
		t.Fatalf("expected version bump after restore, got %d", restored.Profile.Version)
	}
	lastSnap := restored.Profile.History[len(restored.Profile.History)-1]
	if lastSnap.Summary != manualSummary || lastSnap.Reason != "restore" {
		t.Fatalf("expected pre-restore manual edit snapshot, got %+v", lastSnap)
	}
	if len(restored.Profile.PinnedFields) != 1 || restored.Profile.PinnedFields[0] != "cautions" {
		t.Fatalf("restore changed pinnedFields: %+v", restored.Profile.PinnedFields)
	}
	if restored.Profile.AutoUpdate != edited.Profile.AutoUpdate {
		t.Fatalf("restore changed lock state: %+v", restored.Profile)
	}
}

func TestAgentProfileHistoryStrippedFromPublicJSON(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	seedProfileAgent(t, st, "pm")
	summary := "摘要一"
	v1, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &summary})
	if err != nil {
		t.Fatalf("v1: %v", err)
	}
	summary2 := "摘要二"
	v2, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &summary2, ExpectedVersion: &v1.Profile.Version})
	if err != nil {
		t.Fatalf("v2: %v", err)
	}
	raw, err := json.Marshal(v2)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	prof := decoded["profile"].(map[string]any)
	if _, has := prof["history"]; has {
		t.Fatalf("public agent JSON leaked history: %s", string(raw))
	}
	if prof["version"] == nil {
		t.Fatalf("expected version in public profile JSON: %s", string(raw))
	}

	// Dedicated history read returns snapshots, and wire roundtrip preserves them.
	view, err := st.GetAgentProfileHistory(ctx, "pm")
	if err != nil {
		t.Fatalf("GetAgentProfileHistory: %v", err)
	}
	if len(view.History) != 1 || view.History[0].Summary != summary {
		t.Fatalf("unexpected history view: %+v", view)
	}
	rawProfile := marshalAgentProfile(v2.Profile)
	roundTrip := unmarshalAgentProfile(rawProfile)
	roundTrip.History = decodeProfileHistory(rawProfile)
	if roundTrip.Version != v2.Profile.Version || len(roundTrip.History) != len(v2.Profile.History) {
		t.Fatalf("wire roundtrip lost history/version: %+v", roundTrip)
	}
	if public := unmarshalAgentProfile(rawProfile); len(public.History) != 0 {
		t.Fatalf("public profile read must drop history: %+v", public.History)
	}
}

func boolPtr(v bool) *bool { return &v }

func int64Ptr(v int64) *int64 { return &v }
