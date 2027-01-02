package memory

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

func decodeUserMessages(t *testing.T, raw string) []string {
	t.Helper()
	var payload struct {
		UserMessages []string `json:"userMessages"`
	}
	must(t, json.Unmarshal([]byte(raw), &payload) == nil, "decode batch payload %q", raw)
	return payload.UserMessages
}

func TestExtractBatchTriggersByCountCharsAndIdle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("count_12", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			var calls [][]string
			var events chan<- Event
			comp := func(_ context.Context, _, _, user string) (string, error) {
				mu.Lock()
				calls = append(calls, decodeUserMessages(t, user))
				mu.Unlock()
				return `{"facts":[]}`, nil
			}
			svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
			_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "set config: %v", err)
			proj := filepath.Join(dir, "p-count")
			for i := 1; i <= 11; i++ {
				events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: fmt.Sprintf("第%d条长期约束", i)}
			}
			synctest.Wait()
			mu.Lock()
			must(t, len(calls) == 0, "expected 0 calls before 12 items, got %d", len(calls))
			mu.Unlock()
			events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "第12条长期约束"}
			synctest.Wait()
			mu.Lock()
			defer mu.Unlock()
			must(t, len(calls) == 1 && len(calls[0]) == 12, "expected 1 call with 12 msgs, got %+v", calls)
		})
	})

	t.Run("chars_2000", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			var calls [][]string
			var events chan<- Event
			comp := func(_ context.Context, _, _, user string) (string, error) {
				mu.Lock()
				calls = append(calls, decodeUserMessages(t, user))
				mu.Unlock()
				return `{"facts":[]}`, nil
			}
			svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
			_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "set config: %v", err)
			proj := filepath.Join(dir, "p-chars")
			events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: strings.Repeat("记", 1999)}
			synctest.Wait()
			mu.Lock()
			must(t, len(calls) == 0, "expected 0 calls at 1999 runes, got %d", len(calls))
			mu.Unlock()
			events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "住"}
			synctest.Wait()
			mu.Lock()
			defer mu.Unlock()
			must(t, len(calls) == 1 && len(calls[0]) == 2, "expected 1 call with 2 msgs, got %+v", calls)
		})
	})

	t.Run("idle_10m", func(t *testing.T) {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			var calls [][]string
			var events chan<- Event
			comp := func(_ context.Context, _, _, user string) (string, error) {
				mu.Lock()
				calls = append(calls, decodeUserMessages(t, user))
				mu.Unlock()
				return `{"facts":[]}`, nil
			}
			svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
			_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
			must(t, err == nil, "set config: %v", err)
			proj := filepath.Join(dir, "p-idle")
			events <- Event{Kind: "turn", Project: proj, Channel: "public", UserText: "以后发布前先看 CI"}
			synctest.Wait()
			time.Sleep(9*time.Minute + 59*time.Second)
			synctest.Wait()
			mu.Lock()
			must(t, len(calls) == 0, "expected 0 calls before 10m idle, got %d", len(calls))
			mu.Unlock()
			time.Sleep(defaultWorkerTickInterval)
			synctest.Wait()
			mu.Lock()
			defer mu.Unlock()
			must(t, len(calls) == 1 && len(calls[0]) == 1 && calls[0][0] == "以后发布前先看 CI", "unexpected idle batch: %+v", calls)
		})
	})
}

func TestExtractBatchDedupPreservesSubjectsAndSpaces(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		var mu sync.Mutex
		var calls [][]string
		var events chan<- Event
		comp := func(_ context.Context, _, _, user string) (string, error) {
			msgs := decodeUserMessages(t, user)
			mu.Lock()
			calls = append(calls, msgs)
			mu.Unlock()
			return `{"facts":[]}`, nil
		}
		svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)

		projA := filepath.Join(dir, "p-a")
		projB := filepath.Join(dir, "p-b")
		pref := "方案拍板后先派 SE 和 UX 复核，不要跳过实机截图验证"
		resent := "@Antigravity-PM  " + pref

		// Real preference followed 15s later by a resend with leading @mention -> deduped to 1 item keeping fuller text.
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: pref}
		synctest.Wait()
		time.Sleep(15 * time.Second)
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: resent}

		// Leading @scope/pkg and distinct @alice/@bob subjects MUST all stay intact (never merged by body alone).
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "@scope/pkg 必须锁定 2.1 版本"}
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "@alice 负责发布审批"}
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "@bob 负责发布审批"}

		// Meaningful whitespace differences MUST NOT be merged.
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "git checkout main"}
		events <- Event{Kind: "turn", Project: projA, Channel: "public", UserText: "gitcheckout main"}

		// Short rule MUST NOT be dropped; isolated under a different actor (projB).
		events <- Event{Kind: "turn", Project: projB, Channel: "public", UserText: "不要用英文"}

		synctest.Wait()
		time.Sleep(defaultExtractIdleWindow + defaultWorkerTickInterval)
		synctest.Wait()

		mu.Lock()
		defer mu.Unlock()
		must(t, len(calls) == 2, "expected 2 isolated actor calls, got %d (%+v)", len(calls), calls)
		var sawA, sawB bool
		for _, batch := range calls {
			switch len(batch) {
			case 6:
				sawA = true
				got := map[string]bool{}
				for _, m := range batch {
					got[m] = true
				}
				for _, want := range []string{
					resent,
					"@scope/pkg 必须锁定 2.1 版本",
					"@alice 负责发布审批",
					"@bob 负责发布审批",
					"git checkout main",
					"gitcheckout main",
				} {
					must(t, got[want], "batch A missing %q: %+v", want, batch)
				}
			case 1:
				sawB = true
				must(t, batch[0] == "不要用英文", "unexpected batch B: %+v", batch)
			default:
				t.Fatalf("unexpected batch size: %+v", batch)
			}
		}
		must(t, sawA && sawB, "missing expected actor batches: %+v", calls)
	})
}

func TestExtractBatchDropsPendingOnDisableAndClose(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		var calls atomic.Int32
		var events chan<- Event
		comp := func(_ context.Context, _, _, _ string) (string, error) {
			calls.Add(1)
			return `{"facts":[]}`, nil
		}
		svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)
		events <- Event{Kind: "turn", Project: filepath.Join(dir, "p-drop"), Channel: "public", UserText: "未刷盘消息"}
		synctest.Wait()

		// Disabling stops worker and discards pending unflushed batch.
		_, err = svc.SetConfig(ctx, Config{Enabled: false, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil && !svc.WorkerRunning(), "disable worker: %v", err)
		must(t, calls.Load() == 0, "pending batch should be discarded on disable, got %d calls", calls.Load())

		// Re-enable, queue another pending batch, then Close -> discarded cleanly with no leak.
		_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "re-enable: %v", err)
		events <- Event{Kind: "turn", Project: filepath.Join(dir, "p-drop2"), Channel: "public", UserText: "停机丢弃消息"}
		synctest.Wait()
		must(t, svc.Close() == nil && !svc.WorkerRunning(), "close worker")
		must(t, calls.Load() == 0, "pending batch should be discarded on close, got %d calls", calls.Load())
	})
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestExtractBatchLogsFailureWithoutUserText(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	var logBuf lockedBuffer
	restore := applog.AddOutputTapForTest(func(line string) { _, _ = logBuf.Write([]byte(line + "\n")) })
	defer restore()

	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		var events chan<- Event
		const secretMsg = "仅测试日志不泄漏的敏感正文"
		comp := func(_ context.Context, _, _, _ string) (string, error) {
			return "", errors.New("upstream echoed: " + secretMsg)
		}
		svc := openSvc(t, dir, WithNotifier(func(ch chan<- Event) { events = ch }), WithCompleter(comp))
		_, err := svc.SetConfig(ctx, Config{Enabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)

		events <- Event{Kind: "turn", Project: filepath.Join(dir, "p-log"), Channel: "public", UserText: secretMsg}
		synctest.Wait()
		time.Sleep(defaultExtractIdleWindow + defaultWorkerTickInterval)
		synctest.Wait()

		logged := logBuf.String()
		must(t, strings.Contains(logged, "extract.batch_failed") && strings.Contains(logged, "count=1") && strings.Contains(logged, "reason=extract_failed"), "expected failure log, got %q", logged)
		must(t, !strings.Contains(logged, secretMsg), "failure log leaked user text: %q", logged)
	})
}

func TestAutoDreamPersistsScheduleAcrossRestarts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("survives_frequent_restarts", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var calls atomic.Int32
			comp := func(_ context.Context, _, _, user string) (string, error) {
				calls.Add(1)
				return mockDuplicateProposals(user, "restart-pair"), nil
			}
			svc := openSvc(t, dir, WithCompleter(comp))
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "restart-pair alpha"})
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "restart-pair-alpha"})
			_, err := svc.SetConfig(ctx, Config{DreamEnabled: true, DreamIntervalMinutes: 5, AgentID: "agent-a"})
			must(t, err == nil, "set config: %v", err)

			// Restart every 1m for 4m total; none of the single uptimes reach 5m.
			for range 4 {
				time.Sleep(1 * time.Minute)
				synctest.Wait()
				must(t, calls.Load() == 0, "dream fired early after restart loop: calls=%d", calls.Load())
				must(t, svc.Close() == nil, "close before restart")
				svc = openSvc(t, dir, WithCompleter(comp))
			}

			// Final 1m reaches 5m elapsed since enable despite only 1m uptime after last restart.
			time.Sleep(1*time.Minute + defaultWorkerTickInterval)
			synctest.Wait()
			must(t, calls.Load() == 1, "expected 1 auto dream after 5m across restarts, got %d", calls.Load())
			runs, err := svc.ListDreams(ctx)
			must(t, err == nil && len(runs) == 1 && runs[0].Reason == "idle", "runs=%+v err=%v", runs, err)
			items, err := svc.ListItems(ctx, "", ScopeGlobal)
			must(t, err == nil && len(items) == 1, "consolidated items=%+v err=%v", items, err)
		})
	})

	t.Run("legacy_enabled_without_anchor_runs_promptly", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var calls atomic.Int32
			comp := func(_ context.Context, _, _, user string) (string, error) {
				calls.Add(1)
				return mockDuplicateProposals(user, "legacy-pair"), nil
			}
			svc := openSvc(t, dir, WithCompleter(comp))
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "legacy-pair alpha"})
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "legacy-pair-alpha"})
			// Simulate a pre-fix DB where dreamEnabled=true was persisted without dream_last_at.
			must(t, svc.write(ctx, func(tx *sql.Tx) error {
				_, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO settings(key,value) VALUES('config',?)",
					`{"enabled":true,"dreamEnabled":true,"dreamIntervalMinutes":600,"agentId":"agent-a"}`)
				return err
			}) == nil, "seed legacy config")
			must(t, svc.Close() == nil, "close seeded store")

			svc = openSvc(t, dir, WithCompleter(comp))
			time.Sleep(defaultWorkerTickInterval)
			synctest.Wait()
			must(t, calls.Load() == 1, "expected legacy enabled DB to dream on first tick, got %d", calls.Load())
		})
	})

	t.Run("config_update_preserves_elapsed_interval", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			var calls atomic.Int32
			comp := func(_ context.Context, _, _, user string) (string, error) {
				calls.Add(1)
				return mockDuplicateProposals(user, "shorten-pair"), nil
			}
			svc := openSvc(t, dir, WithCompleter(comp))
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "shorten-pair one"})
			save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "shorten-pair-one"})
			_, err := svc.SetConfig(ctx, Config{DreamEnabled: true, DreamIntervalMinutes: 10, AgentID: "agent-a"})
			must(t, err == nil, "enable dream: %v", err)

			time.Sleep(3 * time.Minute)
			synctest.Wait()
			must(t, calls.Load() == 0, "should not fire before 10m")

			// Toggling Enabled restarts the worker and lowering interval to 2m makes 3m elapsed immediately due.
			_, err = svc.SetConfig(ctx, Config{Enabled: true, DreamEnabled: true, DreamIntervalMinutes: 2, AgentID: "agent-a"})
			must(t, err == nil, "update config: %v", err)
			time.Sleep(defaultWorkerTickInterval)
			synctest.Wait()
			must(t, calls.Load() == 1, "expected immediate dream after lowering interval below elapsed time, got %d", calls.Load())
		})
	})
}

func TestAutoDreamLogsFailureAndRetriesAfterBackoff(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	var logBuf lockedBuffer
	restore := applog.AddOutputTapForTest(func(line string) { _, _ = logBuf.Write([]byte(line + "\n")) })
	defer restore()

	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		const secretErr = "仅测试做梦失败不泄漏的敏感内容"
		var calls atomic.Int32
		comp := func(_ context.Context, _, _, user string) (string, error) {
			if calls.Add(1) == 1 {
				return "", errors.New("upstream failed: " + secretErr)
			}
			return mockDuplicateProposals(user, "retry-pair"), nil
		}
		svc := openSvc(t, dir, WithCompleter(comp))
		save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "retry-pair one"})
		save(t, svc, Actor{}, Input{Scope: ScopeGlobal, Text: "retry-pair-one"})
		_, err := svc.SetConfig(ctx, Config{DreamEnabled: true, DreamIntervalMinutes: 60, AgentID: "agent-a"})
		must(t, err == nil, "set config: %v", err)

		// First attempt at 1h fails, logs without leaking raw text, and backs off 15m instead of 1h.
		time.Sleep(60*time.Minute + defaultWorkerTickInterval)
		synctest.Wait()
		must(t, calls.Load() == 1, "expected 1st attempt at 1h, got %d", calls.Load())
		logged := logBuf.String()
		must(t, strings.Contains(logged, "dream.auto_failed") && strings.Contains(logged, "reason=dream_failed"), "expected dream.auto_failed log, got %q", logged)
		must(t, !strings.Contains(logged, secretErr), "dream failure log leaked detail: %q", logged)

		// Still in backoff window at +5m.
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		must(t, calls.Load() == 1, "must stay backed off at +5m, got %d", calls.Load())

		// Retries and succeeds after 15m backoff without waiting another 10h.
		time.Sleep(10*time.Minute + defaultWorkerTickInterval)
		synctest.Wait()
		must(t, calls.Load() == 2, "expected retry after 15m backoff, got %d", calls.Load())
		items, err := svc.ListItems(ctx, "", ScopeGlobal)
		must(t, err == nil && len(items) == 1, "expected consolidated items after retry, got %+v %v", items, err)
	})
}
