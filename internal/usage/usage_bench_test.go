package usage

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func seedUsageBenchStore(b *testing.B, callsCount int) (*store.Store, time.Time) {
	b.Helper()
	ctx := context.Background()
	st, err := store.Open(filepath.Join(b.TempDir(), "usage-bench.db"))
	if err != nil {
		b.Fatalf("open usage store: %v", err)
	}
	b.Cleanup(func() { _ = st.Close() })

	projs := make([]store.Project, 4)
	for i := range projs {
		p, err := st.EnsureProject(ctx, fmt.Sprintf("proj-%d", i), b.TempDir())
		if err != nil {
			b.Fatalf("ensure project: %v", err)
		}
		projs[i] = p
	}
	agents := []store.Agent{
		{ID: "antigravity", Name: "斑斑", Adapter: "antigravity", Model: "gemini-4-neon"},
		{ID: "codex", Name: "砚砚", Adapter: "codex", Model: "gpt-6.3-astra"},
		{ID: "claude", Name: "宪宪", Adapter: "claude", Model: "claude-opus-5-5"},
		{ID: "deepseek", Name: "鲸鲸", Adapter: "deepseek", Model: "deepseek-chat"},
	}
	for _, ag := range agents {
		if _, err := st.CreateAgent(ctx, ag); err != nil {
			b.Fatalf("create agent %s: %v", ag.ID, err)
		}
	}

	topics := make([]store.Topic, 40)
	for i := range topics {
		tp, err := st.CreateTopic(ctx, store.Topic{
			Title: fmt.Sprintf("用量基准话题 %02d", i),
		}, []string{projs[i%len(projs)].ID})
		if err != nil {
			b.Fatalf("create topic %d: %v", i, err)
		}
		topics[i] = tp
	}

	now := time.Now().UTC()
	for i := 0; i < callsCount; i++ {
		ag := agents[i%len(agents)]
		tp := topics[i%len(topics)]
		if _, err := st.CreateMessage(ctx, store.Message{
			TopicID:    tp.ID,
			Channel:    store.ChannelPublic,
			SenderType: store.SenderAgent,
			AgentID:    ag.ID,
			Content:    "usage benchmark turn",
			Status:     store.StatusComplete,
			Usage: &store.Usage{
				Adapter:          ag.Adapter,
				Model:            ag.Model,
				InputTokens:      12000 + (i%50)*300,
				OutputTokens:     900 + (i%30)*80,
				CacheReadTokens:  8000 + (i%40)*200,
				CacheWriteTokens: 1200,
				ReasoningTokens:  400,
				CostUSD:          0.045,
				DurationMS:       8200,
				APIDurationMS:    6100,
				ToolDurationMS:   1200,
				TTFTMS:           640,
				ToolCalls:        3,
			},
		}); err != nil {
			b.Fatalf("create usage message %d: %v", i, err)
		}
	}
	return st, now
}

func BenchmarkBuildSummary3000Calls(b *testing.B) {
	ctx := context.Background()
	st, now := seedUsageBenchStore(b, 3000)
	loc := time.UTC
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := BuildSummary(ctx, st, "30d", "", "", loc, now)
		if err != nil || res.Totals.Calls != 3000 {
			b.Fatalf("BuildSummary: calls=%d err=%v", res.Totals.Calls, err)
		}
	}
}
