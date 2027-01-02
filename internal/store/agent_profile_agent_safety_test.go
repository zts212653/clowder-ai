package store

import (
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"strings"
	"testing"
	"unsafe"
)

func TestAgentProfileGuardAndManualSnapshotProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, Agent{ID: "pm", Name: "pm", DisplayName: "PM"}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	humanSummary := "人工分工"
	cur, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &humanSummary, Sources: &[]string{"话题A"}})
	if err != nil {
		t.Fatalf("human seed: %v", err)
	}
	oldSources := []string{"话题A", "话题B"}
	cur, err = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Sources: &oldSources, ExpectedVersion: &cur.Profile.Version})
	if err != nil {
		t.Fatalf("human sources: %v", err)
	}
	var manualWire map[string]any
	if err := json.Unmarshal([]byte(marshalAgentProfile(cur.Profile)), &manualWire); err != nil {
		t.Fatalf("unmarshal manual profile: %v", err)
	}
	if _, ok := manualWire["source"]; ok {
		t.Fatalf("manual profile top-level JSON must omit source: %v", manualWire)
	}
	unchanged, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Clear: true, ByAgent: true})
	if !errors.Is(err, ErrAgentProfileLocked) || unchanged.Profile.Summary != humanSummary ||
		len(unchanged.Profile.Sources) != 2 || unchanged.Profile.AutoSourced {
		t.Fatalf("agent clear must be blocked with source/content unchanged: %+v err=%v", unchanged.Profile, err)
	}
	if _, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: strPtr(""), ByAgent: true}); !errors.Is(err, ErrAgentProfileLocked) {
		t.Fatalf("agent clear field: expected ErrAgentProfileLocked, got %v", err)
	}
	appendSources := []string{"话题B", "话题C", "话题C"}
	cur, err = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Sources: &appendSources, ByAgent: true})
	if err != nil {
		t.Fatalf("agent append sources: %v", err)
	}
	if len(cur.Profile.Sources) != 3 || cur.Profile.Sources[0] != "话题A" || cur.Profile.Sources[1] != "话题B" || cur.Profile.Sources[2] != "话题C" {
		t.Fatalf("agent sources must append preserving old entries: %+v", cur.Profile.Sources)
	}
	subset := []string{"话题A"}
	cur, err = st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Sources: &subset, ByAgent: true, ExpectedVersion: &cur.Profile.Version})
	if err != nil || len(cur.Profile.Sources) != 3 {
		t.Fatalf("agent cannot erase existing sources: %+v err=%v", cur.Profile.Sources, err)
	}

	curVersion := cur.Profile.Version
	for i := 0; i < 12; i++ {
		val := "自动版本" + string(rune('a'+i))
		updated, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{
			Strengths: &val, ByAgent: true, ExpectedVersion: &curVersion,
		})
		if err != nil {
			t.Fatalf("agent update %d: %v", i, err)
		}
		curVersion = updated.Profile.Version
	}
	hist, err := st.GetAgentProfileHistory(ctx, "pm")
	if err != nil {
		t.Fatalf("GetAgentProfileHistory: %v", err)
	}
	if len(hist.History) != AgentProfileHistoryLimit {
		t.Fatalf("expected capped history %d, got %d", AgentProfileHistoryLimit, len(hist.History))
	}
	foundManual := false
	for _, snap := range hist.History {
		if snap.Source == "manual" && snap.Summary == humanSummary {
			foundManual = true
		}
	}
	if !foundManual {
		t.Fatalf("latest manual snapshot must survive rolling eviction: %+v", hist.History)
	}
	autoRaw, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: strPtr("自动JSON"), ByAgent: true})
	if err != nil {
		t.Fatalf("auto update: %v", err)
	}
	if raw := marshalAgentProfile(autoRaw.Profile); !strings.Contains(raw, `"source":"auto"`) {
		t.Fatalf("auto profile JSON must persist source auto: %s", raw)
	}
	if runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64" {
		if unsafe.Sizeof(AgentProfile{}) != 184 || unsafe.Sizeof(Agent{}) != 528 {
			t.Fatalf("profile/agent layout grew: profile=%d agent=%d", unsafe.Sizeof(AgentProfile{}), unsafe.Sizeof(Agent{}))
		}
	}
}

func TestProfileAutoRollbackKeepsManualSnapshotThroughEviction(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	if _, err := st.CreateAgent(ctx, Agent{ID: "pm", Name: "pm", DisplayName: "PM"}); err != nil {
		t.Fatalf("CreateAgent: %v", err)
	}
	a := "人工A"
	cur, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Summary: &a})
	if err != nil {
		t.Fatalf("human seed: %v", err)
	}
	bVal, cVal := "自动B", "自动C"
	b, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Strengths: &bVal, ByAgent: true, ExpectedVersion: &cur.Profile.Version})
	if err != nil {
		t.Fatalf("auto B: %v", err)
	}
	c, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Cautions: &cVal, ByAgent: true, ExpectedVersion: &b.Profile.Version})
	if err != nil {
		t.Fatalf("auto C: %v", err)
	}
	snap := b.Profile.Version
	restored, err := st.RestoreAgentProfile(ctx, "pm", ProfileRestoreRequest{SnapshotVersion: &snap, ExpectedVersion: c.Profile.Version})
	if err != nil || restored.Profile.Strengths != "自动B" || restored.Profile.Cautions != "" {
		t.Fatalf("rollback to B failed: %+v err=%v", restored.Profile, err)
	}
	ver := restored.Profile.Version
	for i := 0; i < 11; i++ {
		val := "后自动" + string(rune('a'+i))
		updated, err := st.UpdateAgentProfile(ctx, "pm", AgentProfilePatch{Cautions: &val, ByAgent: true, ExpectedVersion: &ver})
		if err != nil {
			t.Fatalf("auto update %d: %v", i, err)
		}
		ver = updated.Profile.Version
	}
	hist, err := st.GetAgentProfileHistory(ctx, "pm")
	if err != nil {
		t.Fatalf("GetAgentProfileHistory: %v", err)
	}
	if len(hist.History) > AgentProfileHistoryLimit {
		t.Fatalf("history exceeded cap: %d", len(hist.History))
	}
	foundA := false
	for _, s := range hist.History {
		if s.Version == cur.Profile.Version && s.Source == "manual" && s.Summary == "人工A" && s.Strengths == "" && s.Cautions == "" {
			foundA = true
		}
	}
	if !foundA {
		t.Fatalf("manual A snapshot must survive rollback+11 auto updates: %+v", hist.History)
	}
}
