package engine

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestMergeTimeIntervalsMS(t *testing.T) {
	t.Parallel()
	ms := func(v int64) time.Duration { return time.Duration(v) * time.Millisecond }
	tests := []struct {
		name      string
		intervals []timeInterval
		clampEnd  time.Duration
		want      int64
	}{
		{
			name:     "empty",
			clampEnd: ms(1000),
			want:     0,
		},
		{
			name:      "serial disjoint intervals",
			intervals: []timeInterval{{ms(100), ms(350)}, {ms(500), ms(900)}},
			clampEnd:  ms(1000),
			want:      650,
		},
		{
			name:      "partially overlapping parallel intervals",
			intervals: []timeInterval{{ms(100), ms(500)}, {ms(300), ms(700)}},
			clampEnd:  ms(1000),
			want:      600,
		},
		{
			name:      "nested parallel intervals unordered",
			intervals: []timeInterval{{ms(200), ms(400)}, {ms(100), ms(800)}, {ms(250), ms(350)}},
			clampEnd:  ms(1000),
			want:      700,
		},
		{
			name: "three-way heavy overlap never exceeds wall",
			intervals: []timeInterval{
				{ms(100), ms(600)},
				{ms(120), ms(620)},
				{ms(150), ms(650)},
			},
			clampEnd: ms(800),
			want:     550,
		},
		{
			name:      "touching intervals merge cleanly",
			intervals: []timeInterval{{ms(100), ms(300)}, {ms(300), ms(600)}},
			clampEnd:  ms(1000),
			want:      500,
		},
		{
			name:      "clamped to [0, clampEnd] and ignores invalid",
			intervals: []timeInterval{{ms(-50), ms(200)}, {ms(900), ms(1500)}, {ms(500), ms(400)}, {ms(300), ms(300)}},
			clampEnd:  ms(1000),
			want:      300,
		},
		{
			name:      "sub-millisecond intervals accumulate before truncation",
			intervals: []timeInterval{{0, 600 * time.Microsecond}, {ms(2), ms(2) + 600*time.Microsecond}},
			clampEnd:  ms(10),
			want:      1,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := mergeTimeIntervalsMS(tc.intervals, tc.clampEnd); got != tc.want {
				t.Fatalf("mergeTimeIntervalsMS() = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestTurnRunnerToolDurationUnionAndAPIDuration(t *testing.T) {
	t.Run("parallel and serial tools record union duration without exceeding wall", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-union"})
			// Serial tool 1: ~40ms
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "bash"})
			time.Sleep(40 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t1", ToolName: "bash", ToolStatus: "ok"})

			// Two overlapping parallel tools: t2 starts, 20ms later t3 starts, 40ms later t2 ends, 20ms later t3 ends.
			// Sum of individual tool durations ~= 40 + 60 + 60 = 160ms; union ~= 40 + 80 = 120ms.
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t2", ToolName: "bash"})
			time.Sleep(20 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t3", ToolName: "bash"})
			time.Sleep(40 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t2", ToolName: "bash", ToolStatus: "ok"})
			time.Sleep(20 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "t3", ToolName: "bash", ToolStatus: "ok"})

			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "all done"})
			emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 200})
		})

		ctx := context.Background()
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "union-test"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude run tools"}); err != nil {
			t.Fatal(err)
		}
		msg := waitForAgentCompleteMsg(t, st, tp.ID)
		if msg.Usage == nil {
			t.Fatal("expected usage on completed message")
		}
		var sumTools int64
		for _, ev := range msg.ToolEvents {
			if ev.Type == "tool_result" {
				sumTools += ev.DurationMS
			}
		}
		if msg.Usage.ToolDurationMS <= 0 {
			t.Fatalf("expected positive ToolDurationMS, got %+v", msg.Usage)
		}
		if msg.Usage.ToolDurationMS >= sumTools {
			t.Fatalf("expected union ToolDurationMS (%d) < naive sum (%d)", msg.Usage.ToolDurationMS, sumTools)
		}
		if msg.Usage.ToolDurationMS > msg.Usage.DurationMS {
			t.Fatalf("ToolDurationMS (%d) must not exceed DurationMS (%d)", msg.Usage.ToolDurationMS, msg.Usage.DurationMS)
		}
		if msg.Usage.APIDurationMS != 0 {
			t.Fatalf("expected APIDurationMS=0 for non-reporting adapter, got %d", msg.Usage.APIDurationMS)
		}
	})

	t.Run("preserves adapter DurationMS and accumulates APIDurationMS across attempts", func(t *testing.T) {
		var calls atomic.Int32
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			n := calls.Add(1)
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-api"})
			if n == 1 {
				// Empty reply triggers one automatic retry attempt.
				emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 10, DurationMS: 3000, APIDurationMS: 1200})
				return
			}
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "recovered reply"})
			emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 190, DurationMS: 5000, APIDurationMS: 2300})
		})

		ctx := context.Background()
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "api-dur-test"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude say hi"}); err != nil {
			t.Fatal(err)
		}
		msg := waitForAgentCompleteMsg(t, st, tp.ID)
		if msg.Usage == nil {
			t.Fatal("expected usage on completed message")
		}
		if msg.Usage.DurationMS != 8000 || msg.Usage.APIDurationMS != 3500 {
			t.Fatalf("got DurationMS=%d APIDurationMS=%d, want 8000 and 3500", msg.Usage.DurationMS, msg.Usage.APIDurationMS)
		}
		if msg.Usage.ToolDurationMS != 0 {
			t.Fatalf("expected ToolDurationMS=0 on no-tool turn, got %d", msg.Usage.ToolDurationMS)
		}
	})

	t.Run("background shell overlapping model generation is excluded while foreground parallel tools stay unioned", func(t *testing.T) {
		eng, st := setupTestEngine(t, func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-bg-replay"})
			// Background shell stays open across active model commentary, usage increments, and foreground tools.
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "bg-shell", ToolName: "shell"})
			time.Sleep(15 * time.Millisecond)
			// Model keeps generating (text + usage increment), proving bg-shell did not block the model.
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "Started background server, running checks..."})
			emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 120})
			time.Sleep(80 * time.Millisecond)

			// Meanwhile, model issues two truly blocking parallel foreground tools (~50ms union) with no model output during them.
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "fg-1", ToolName: "shell"})
			time.Sleep(15 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "fg-2", ToolName: "shell"})
			time.Sleep(25 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "fg-1", ToolName: "shell", ToolStatus: "ok"})
			time.Sleep(10 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "fg-2", ToolName: "shell", ToolStatus: "ok"})

			// Another background shell with NO visible text/thinking, only a usage advance during its lifetime.
			emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "bg-usage-only", ToolName: "shell"})
			time.Sleep(15 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 320})
			time.Sleep(70 * time.Millisecond)
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "bg-usage-only", ToolName: "shell", ToolStatus: "ok"})

			// Background shell finally exits after >215ms total.
			emit(runtime.Event{Kind: runtime.EventToolResult, ToolUseID: "bg-shell", ToolName: "shell", ToolStatus: "ok"})
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "\nAll checks passed."})
			emit(runtime.Event{Kind: runtime.EventUsage, OutputTokens: 450})
		})

		ctx := context.Background()
		tp, err := st.CreateTopic(ctx, store.Topic{Title: "bg-shell-replay"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := eng.PostUserMessage(ctx, PostInput{TopicID: tp.ID, Content: "@claude run checks"}); err != nil {
			t.Fatal(err)
		}
		msg := waitForAgentCompleteMsg(t, st, tp.ID)
		if msg.Usage == nil {
			t.Fatal("expected usage on completed message")
		}
		var bgDur, fg1Dur, fg2Dur int64
		for _, ev := range msg.ToolEvents {
			if ev.Type != "tool_result" {
				continue
			}
			switch ev.ID {
			case "bg-shell":
				bgDur = ev.DurationMS
			case "fg-1":
				fg1Dur = ev.DurationMS
			case "fg-2":
				fg2Dur = ev.DurationMS
			}
		}
		if bgDur < 180 {
			t.Fatalf("expected long bg-shell duration >= 180ms for realistic replay, got %d", bgDur)
		}
		// ToolDurationMS must exclude both background shells and only reflect the foreground union (~50ms).
		if msg.Usage.ToolDurationMS <= 0 {
			t.Fatalf("expected foreground parallel tools to be recorded in ToolDurationMS, got %d", msg.Usage.ToolDurationMS)
		}
		if msg.Usage.ToolDurationMS >= bgDur {
			t.Fatalf("ToolDurationMS (%d) must exclude background shell (%d)", msg.Usage.ToolDurationMS, bgDur)
		}
		if msg.Usage.ToolDurationMS >= fg1Dur+fg2Dur {
			t.Fatalf("ToolDurationMS (%d) must be union (< fg1+fg2 = %d)", msg.Usage.ToolDurationMS, fg1Dur+fg2Dur)
		}
	})
}

func TestTurnRunnerMergeUsageDropsIncompleteDurationsInBothOrders(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name       string
		first      *store.Usage
		second     *store.Usage
		wantOut    int
		wantDurMS  int64
		wantAPIDur int64
	}{
		{
			name:       "api duration present then missing drops APIDurationMS",
			first:      &store.Usage{OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
			second:     &store.Usage{OutputTokens: 900, DurationMS: 9000},
			wantOut:    1000,
			wantDurMS:  19000,
			wantAPIDur: 0,
		},
		{
			name:       "api duration missing then present drops APIDurationMS",
			first:      &store.Usage{OutputTokens: 900, DurationMS: 9000},
			second:     &store.Usage{OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
			wantOut:    1000,
			wantDurMS:  19000,
			wantAPIDur: 0,
		},
		{
			name:       "total duration present then missing falls back to wallMS",
			first:      &store.Usage{OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
			second:     &store.Usage{OutputTokens: 900, APIDurationMS: 4000},
			wantOut:    1000,
			wantDurMS:  0,
			wantAPIDur: 5000,
		},
		{
			name:       "total duration missing then present falls back to wallMS",
			first:      &store.Usage{OutputTokens: 900, APIDurationMS: 4000},
			second:     &store.Usage{OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
			wantOut:    1000,
			wantDurMS:  0,
			wantAPIDur: 5000,
		},
		{
			name:       "both segments complete keeps summed DurationMS and APIDurationMS",
			first:      &store.Usage{OutputTokens: 100, DurationMS: 10000, APIDurationMS: 1000},
			second:     &store.Usage{OutputTokens: 900, DurationMS: 9000, APIDurationMS: 4000},
			wantOut:    1000,
			wantDurMS:  19000,
			wantAPIDur: 5000,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tr := &turnRunner{turnStart: time.Now().Add(-50 * time.Millisecond)}
			tr.mergeUsage(tc.first)
			tr.mergeUsage(tc.second)
			if tr.accUsage.OutputTokens != tc.wantOut || tr.accUsage.DurationMS != tc.wantDurMS || tr.accUsage.APIDurationMS != tc.wantAPIDur {
				t.Fatalf("accUsage = out:%d dur:%d api:%d, want out:%d dur:%d api:%d",
					tr.accUsage.OutputTokens, tr.accUsage.DurationMS, tr.accUsage.APIDurationMS,
					tc.wantOut, tc.wantDurMS, tc.wantAPIDur)
			}
			_, _, _, finalUsage := tr.buildFinalUsage()
			if tc.wantDurMS == 0 {
				if finalUsage.DurationMS < 40 {
					t.Fatalf("expected buildFinalUsage to fall back to wallMS (>=40ms), got %d", finalUsage.DurationMS)
				}
			} else if finalUsage.DurationMS != tc.wantDurMS {
				t.Fatalf("finalUsage.DurationMS = %d, want %d", finalUsage.DurationMS, tc.wantDurMS)
			}
			if finalUsage.APIDurationMS != tc.wantAPIDur {
				t.Fatalf("finalUsage.APIDurationMS = %d, want %d", finalUsage.APIDurationMS, tc.wantAPIDur)
			}
		})
	}
}

func TestToolTimingRetainsMonotonicClock(t *testing.T) {
	t.Parallel()
	now := time.Now()
	if !strings.Contains(now.String(), "m=") {
		t.Fatalf("expected monotonic clock reading in time.Now(): %s", now.String())
	}
	tr := &turnRunner{turnStart: now}
	st := &attemptStreamState{
		toolSpans: map[string]*activeToolSpan{},
		toolUses:  map[string]toolUseRecord{},
	}
	st.toolSpans["t1"] = &activeToolSpan{startedAt: time.Now()}
	if !strings.Contains(st.toolSpans["t1"].startedAt.String(), "m=") {
		t.Fatalf("expected activeToolSpan.startedAt to keep monotonic clock: %s", st.toolSpans["t1"].startedAt.String())
	}
	// Verify stripping monotonic via UTC() would differ from keeping monotonic reading.
	if strings.Contains(st.toolSpans["t1"].startedAt.UTC().String(), "m=") {
		t.Fatalf("unexpected monotonic reading after UTC()")
	}
	tr.recordToolInterval(st.toolSpans["t1"].startedAt, time.Now().Add(10*time.Millisecond))
	if len(tr.toolIntervals) != 1 || tr.toolIntervals[0].end <= tr.toolIntervals[0].start {
		t.Fatalf("expected valid monotonic interval, got %+v", tr.toolIntervals)
	}
}

func waitForAgentCompleteMsg(t *testing.T, st *store.Store, topicID string) store.Message {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		msgs, err := st.ListMessages(context.Background(), topicID, 0)
		if err == nil {
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].SenderType == store.SenderAgent && msgs[i].Status == store.StatusComplete {
					return msgs[i]
				}
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for completed agent message in topic %s", topicID)
	return store.Message{}
}
