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
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("member-%02d", i)
		if _, err := st.CreateAgent(ctx, Agent{
			ID: id, Name: id, DisplayName: id, Adapter: "mock", Available: true,
		}); err != nil {
			b.Fatalf("CreateAgent: %v", err)
		}
		if !full {
			summary := "日常协作与审查"
			strengths := "源码定位与回归验证"
			cautions := "不绕过门禁"
			if _, err := st.UpdateAgentProfile(ctx, id, AgentProfilePatch{Summary: &summary, Strengths: &strengths, Cautions: &cautions}); err != nil {
				b.Fatalf("seed profile: %v", err)
			}
			continue
		}
		// 12 content edits retain the full 10-snapshot history cap.
		for k := 0; k < 12; k++ {
			summary := fmt.Sprintf("日常协作与审查 v%d", k+1)
			strengths := fmt.Sprintf("源码定位与回归验证 %d", k+1)
			cautions := "不绕过门禁，不静默覆盖手改"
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
