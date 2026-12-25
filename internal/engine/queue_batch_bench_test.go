package engine

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	modernsqlite "modernc.org/sqlite"
)

var (
	benchCommitHookOnce sync.Once
	benchCommitArmed    atomic.Bool
	benchCommitCount    atomic.Int64
)

func installBenchCommitHook() {
	benchCommitHookOnce.Do(func() {
		modernsqlite.RegisterConnectionHook(func(conn modernsqlite.ExecQuerierContext, _ string) error {
			if hr, ok := conn.(modernsqlite.HookRegisterer); ok {
				hr.RegisterCommitHook(func() int32 {
					if benchCommitArmed.Load() {
						benchCommitCount.Add(1)
					}
					return 0
				})
			}
			return nil
		})
	})
}

type benchReturnEntry struct {
	agent   string
	content string
	goal    string
}

func makeBenchEntries(n int, agent string, content string, goal string) []benchReturnEntry {
	entries := make([]benchReturnEntry, 0, n)
	for i := 0; i < n; i++ {
		entries = append(entries, benchReturnEntry{
			agent:   agent,
			content: fmt.Sprintf("%s-%d", content, i),
			goal:    goal,
		})
	}
	return entries
}

func makeMultiTargetBenchEntries(perAgent int, agents []string, content string) []benchReturnEntry {
	var entries []benchReturnEntry
	for _, agent := range agents {
		for i := 0; i < perAgent; i++ {
			entries = append(entries, benchReturnEntry{
				agent:   agent,
				content: fmt.Sprintf("%s-%s-%d", content, agent, i),
			})
		}
	}
	return entries
}

// BenchmarkSpawnReturnQueueBatch measures the queue-drain path for queued subtopic
// system returns across small single-target batches, multi-target queues, real-length
// (about 1.5KB content+goal) entries and budget-split batches. Setup happens outside
// the timed region; the timed region covers queue drain through mock turn completion.
// sql-commits/op counts SQLite commit hook callbacks during the timed region;
// turns/op counts launched agent turns.
func BenchmarkSpawnReturnQueueBatch(b *testing.B) {
	installBenchCommitHook()
	smallContent := "子话题 [bench](clowder://topic/bench) 已完成收口：\n\n" + strings.Repeat("x", 64)
	realContent := "子话题 [bench](clowder://topic/bench) 已完成收口：\n\n" + strings.Repeat("x", 1360)
	realGoal := strings.Repeat("g", 100)

	cases := []struct {
		name    string
		entries []benchReturnEntry
	}{
		{"returns=1", makeBenchEntries(1, "claude", smallContent, "")},
		{"returns=4", makeBenchEntries(4, "claude", smallContent, "")},
		{"returns=9", makeBenchEntries(9, "claude", smallContent, "")},
		{"returns=100", makeBenchEntries(100, "claude", smallContent, "")},
		{"returns=9-multi3", makeMultiTargetBenchEntries(3, []string{"claude", "codex", "gemini"}, smallContent)},
		{"returns=9-real1_5k", makeBenchEntries(9, "claude", realContent, realGoal)},
		{"returns=100-real1_5k", makeBenchEntries(100, "claude", realContent, realGoal)},
	}

	for _, tc := range cases {
		tc := tc
		b.Run(tc.name, func(b *testing.B) {
			st := openTestStore(b, "")
			seedAgents(b, st, defaultTestAgents()...)
			var turns atomic.Int64
			eng := newMockEngine(st, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				turns.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
			defer eng.Wait()

			base := time.Now().UTC()
			var totalCommits, totalTurns int64
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				tp, err := st.CreateTopic(context.Background(), store.Topic{Title: fmt.Sprintf("bench-%s-%d", tc.name, i)}, nil)
				if err != nil {
					b.Fatalf("create topic: %v", err)
				}
				for j, spec := range tc.entries {
					if _, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
						TopicID:        tp.ID,
						SourceType:     store.QueueSourceSystem,
						SenderName:     "子话题回传",
						Content:        spec.content,
						HandoffGoal:    spec.goal,
						PendingTargets: []string{spec.agent},
						Mode:           string(ModeExecute),
						CreatedAt:      base.Add(time.Duration(i*len(tc.entries)+j) * time.Microsecond),
					}); err != nil {
						b.Fatalf("enqueue return %d: %v", j, err)
					}
				}
				turns.Store(0)
				benchCommitCount.Store(0)
				benchCommitArmed.Store(true)
				b.StartTimer()
				eng.tryDrainTopic(tp.ID)
				eng.Wait()
				b.StopTimer()
				benchCommitArmed.Store(false)
				totalCommits += benchCommitCount.Load()
				totalTurns += turns.Load()
			}
			b.ReportMetric(float64(totalCommits)/float64(b.N), "sql-commits/op")
			b.ReportMetric(float64(totalTurns)/float64(b.N), "turns/op")
		})
	}
}
