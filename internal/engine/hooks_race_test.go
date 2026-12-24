package engine

import (
	"context"
	"sync"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEngineSplitLocksConcurrentAccess(t *testing.T) {
	eng := New(nil, runtime.NewDefaultRegistry())
	ctx := context.Background()
	sampleAgent := store.Agent{ID: "ag1", Adapter: "mock", Model: "m1"}

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				eng.SetBeforeRunHook(func(context.Context, store.Agent) (TurnAccountBinding, error) {
					return TurnAccountBinding{AccountLabel: "acct"}, nil
				})
				eng.SetOnQuotaExhaustedHook(func(context.Context, store.Agent) (TurnAccountBinding, bool) {
					return TurnAccountBinding{}, false
				})
				eng.SetDefaultEffortLookup(func(context.Context, string, string) string { return "high" })
				eng.SetAgentReadinessResolver(func(_ context.Context, agents []store.Agent) []store.Agent { return agents })
				eng.SetFallbackInstructionsResolver(func(string) string { return "" })
				eng.SetCompanionPromptResolver(func(string, string) string { return "" })
				eng.SetFriendsPromptResolver(func(i18n.Locale) string { return "" })
				eng.SetAuthFailureObserver(func(store.Agent, string) {})
				eng.SetQuotaExhaustedObserver(func(store.Agent, string) {})
				eng.SetTurnSuccessObserver(func(store.Agent) {})
				eng.SetPublicTurnCompletedObserver(func(string) {})
				eng.SetTurnRecorder(func(TurnRecord) {})
				eng.AddTopicUpdatedHook(func(store.Topic) {})

				_, _ = eng.ResolveTurnAccountBinding(ctx, sampleAgent)
				_ = eng.EvaluateAgentsReadiness(ctx, []store.Agent{sampleAgent})
				_ = eng.snapshotPromptHooks()
				eng.notifyAuthFailure(sampleAgent, "err")
				eng.notifyQuotaExhausted(sampleAgent, "quota exceeded")
				eng.notifyTurnSuccess(sampleAgent)
				eng.notifyPublicCompleted("t1")
				eng.notifyTurnRecord(TurnRecord{TopicID: "t1"})

				// Interleave spawnQuota.mu and e.mu reads to verify lock independence.
				_, _ = eng.consumeSpawnQuota("t1")
				eng.resetSpawnQuota("t1")
				_ = eng.ActiveAgents("t1")
				_ = eng.IsTopicBusy("t1")
			}
		}(i)
	}
	wg.Wait()
}
