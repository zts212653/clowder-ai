package store

import (
	"context"
	"fmt"
	"testing"
)

func benchAgentsWithProfileHistory(b *testing.B, full bool, count int) *Store {
	b.Helper()
	st, err := Open(":memory:")
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	ctx := context.Background()
	const finalSummary = "日常协作与审查"
	const finalStrengths = "源码定位与回归验证"
	const finalCautions = "不绕过门禁，不静默覆盖手改"
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("member-%02d", i)
		if _, err := st.CreateAgent(ctx, Agent{
			ID: id, Name: id, DisplayName: id, Adapter: "mock", Available: true,
		}); err != nil {
			b.Fatalf("CreateAgent: %v", err)
		}
		if !full {
			summary, strengths, cautions := finalSummary, finalStrengths, finalCautions
			if _, err := st.UpdateAgentProfile(ctx, id, AgentProfilePatch{Summary: &summary, Strengths: &strengths, Cautions: &cautions}); err != nil {
				b.Fatalf("seed profile: %v", err)
			}
			continue
		}
		// 11 content edits finish with the exact same current content while retaining 10 snapshots.
		for k := 0; k < 11; k++ {
			summary, strengths, cautions := finalSummary, finalStrengths, finalCautions
			if k < 10 {
				summary = fmt.Sprintf("%s 草稿%d", finalSummary, k)
				strengths = fmt.Sprintf("%s 草稿%d", finalStrengths, k)
			}
			if _, err := st.UpdateAgentProfile(ctx, id, AgentProfilePatch{Summary: &summary, Strengths: &strengths, Cautions: &cautions}); err != nil {
				b.Fatalf("seed editable profile: %v", err)
			}
		}
	}
	return st
}

func BenchmarkListAgentsWithProfileHistory(b *testing.B) {
	for _, tc := range []struct {
		name string
		full bool
	}{
		{"baseline_no_history", false},
		{"full_10_snapshot_history", true},
	} {
		b.Run(tc.name, func(b *testing.B) {
			st := benchAgentsWithProfileHistory(b, tc.full, 20)
			defer st.Close()
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := st.ListAgents(ctx); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkGetAgentProfileHistoryFull(b *testing.B) {
	st := benchAgentsWithProfileHistory(b, true, 1)
	defer st.Close()
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		view, err := st.GetAgentProfileHistory(ctx, "member-00")
		if err != nil || len(view.History) != AgentProfileHistoryLimit {
			b.Fatalf("history view: %+v err=%v", view, err)
		}
	}
}
