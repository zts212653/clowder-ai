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

// BenchmarkSpawnReturnQueueBatch measures the queue-drain path for 1/4/9/100
// pending subtopic system returns targeting the same idle agent. Setup (topic and
// queue row creation) happens outside the timed region; the timed region covers
// queue drain through one mock turn completion. sql-commits/op counts SQLite commit
// hook callbacks during the timed region; turns/op counts launched agent turns.
func BenchmarkSpawnReturnQueueBatch(b *testing.B) {
	installBenchCommitHook()
	for _, n := range []int{1, 4, 9, 100} {
		n := n
		b.Run(fmt.Sprintf("returns=%d", n), func(b *testing.B) {
			st := openTestStore(b, "")
			seedAgents(b, st, defaultTestAgents()...)
			var turns atomic.Int64
			eng := newMockEngine(st, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				turns.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
			})
			defer eng.Wait()

			base := time.Now().UTC()
			sample := "子话题 [bench](clowder://topic/bench) 已完成收口：\n\n" + strings.Repeat("x", 64)
			var totalCommits, totalTurns int64
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				tp, err := st.CreateTopic(context.Background(), store.Topic{Title: fmt.Sprintf("bench-%d-%d", n, i)}, nil)
				if err != nil {
					b.Fatalf("create topic: %v", err)
				}
				for j := 0; j < n; j++ {
					if _, _, err := st.EnqueueTopicEntry(context.Background(), store.QueueEntry{
						TopicID:        tp.ID,
						SourceType:     store.QueueSourceSystem,
						SenderName:     "子话题回传",
						Content:        fmt.Sprintf("%s-%d", sample, j),
						PendingTargets: []string{"claude"},
						Mode:           string(ModeExecute),
						CreatedAt:      base.Add(time.Duration(i*n+j) * time.Microsecond),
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
