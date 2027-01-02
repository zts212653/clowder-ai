//go:build darwin || linux

package engine

import (
	"context"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHandoverDurableReconciliationAcrossChainedClose(t *testing.T) {
	t.Parallel()
	cases := []string{"handoff", "parallel", "then_explicit", "subtopic_return", "endless", "already_fulfilled"}
	for _, tc := range cases {
		t.Run(tc, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			db := filepath.Join(t.TempDir(), "mrsi021-"+tc+".db")
			st, v1, m1 := newSharedMockNode(t, db)
			_, v2, _ := newSharedMockNode(t, db)
			_, v3, m3 := newSharedMockNode(t, db)
			cleanupEngine(t, v1)
			cleanupEngine(t, v2)
			cleanupEngine(t, v3)
			seedAgents(t, st, defaultTestAgents()...)
			v3.SetEndlessTuningForTest([]time.Duration{5 * time.Millisecond}, 5*time.Millisecond, 5*time.Millisecond, 0)

			var tp, parentTP store.Topic
			var runsMu sync.Mutex
			runs := map[string]int{}
			started, release := make(chan struct{}), make(chan struct{})
			m1.Handler = func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "v1-finished"})
				close(started)
				select {
				case <-release:
				case <-runCtx.Done():
				}
			}
			m3.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				runsMu.Lock()
				runs[req.AgentID]++
				cnt := runs[req.AgentID]
				runsMu.Unlock()
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "v3-" + req.AgentID})
				if tc == "endless" && cnt >= 1 {
					_, _ = st.SetTopicEndlessMode(context.Background(), tp.ID, false)
				}
			}

			switch tc {
			case "subtopic_return":
				parentTP = mustTopic(t, st, store.Topic{Title: "Parent", LeadAgentID: "claude"})
				var err error
				tp, err = st.CreateTopic(ctx, store.Topic{
					Title: "Sub", SourceTopicID: parentTP.ID, IsSubtopic: true,
					ReturnTopicID: parentTP.ID, ReturnAgentID: "claude",
				}, nil)
				if err != nil {
					t.Fatal(err)
				}
				mustPost(t, v1, tp.ID, "@gemini finish and hand off")
			case "endless":
				tp = mustTopic(t, st, store.Topic{Title: "Endless", LeadAgentID: "claude", EndlessMode: true})
				mustPost(t, v1, tp.ID, "@claude round 1")
			case "then_explicit":
				tp = mustTopicTitle(t, st, "ExplicitReturn")
				trig, err := st.CreateMessage(ctx, store.Message{
					TopicID: tp.ID, SenderType: store.SenderUser, Content: "queued task", Status: store.StatusComplete,
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := v1.dispatch(dispatchRequest{
					topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trig, thenNotify: "claude",
				}); err != nil {
					t.Fatal(err)
				}
			default:
				tp = mustTopicTitle(t, st, "Chain-"+tc)
				mustPost(t, v1, tp.ID, "@gemini start")
			}
			waitSignal(t, started, "v1 turn did not start")

			switch tc {
			case "handoff", "already_fulfilled":
				if _, err := v1.QueueHandoff(ctx, QueueHandoffInput{
					TopicID: tp.ID, FromAgentID: "gemini", Targets: []string{"codex"}, Goal: "audit", ThenNotify: "claude",
				}); err != nil {
					t.Fatal(err)
				}
			case "parallel":
				if _, err := v1.QueueHandoff(ctx, QueueHandoffInput{
					TopicID: tp.ID, FromAgentID: "gemini", Targets: []string{"codex", "claude"}, Goal: "parallel review", Parallel: true, ThenNotify: "gemini",
				}); err != nil {
					t.Fatal(err)
				}
			case "subtopic_return":
				if _, err := v1.QueueHandoff(ctx, QueueHandoffInput{
					TopicID: tp.ID, FromAgentID: "gemini", Targets: []string{"codex"}, Goal: "sub-step 2",
				}); err != nil {
					t.Fatal(err)
				}
			}

			// Chained handover v1 -> v2 -> v3, then v1 finishes and closes its bridge BEFORE v3 attaches.
			dir := newBridgeSockDir(t, "mrsi021-*")
			br1 := startBridge(t, filepath.Join(dir, "b1"), v1, true)
			loc1, up1 := v1.SnapshotHandover()
			ctx2, cancel2 := context.WithCancel(ctx)
			v2.AttachUpstreams(ctx2, handoff.Meta{BridgeSock: br1.SockPath(), ActiveSlots: loc1, Upstreams: up1}.AllBridges())

			br2 := startBridge(t, filepath.Join(dir, "b2"), v2, true)
			loc2, up2 := v2.SnapshotHandover()
			v2Meta := handoff.Meta{BridgeSock: br2.SockPath(), ActiveSlots: loc2, Upstreams: up2}

			cancel2()
			br2.Close()
			close(release)
			v1.Wait()
			br1.Close()

			if tc == "already_fulfilled" {
				var srcID string
				for _, m := range mustMessages(t, st, tp.ID) {
					if m.SenderType == store.SenderAgent && m.AgentID == "gemini" {
						srcID = m.ID
					}
				}
				if _, err := st.CreateMessage(ctx, store.Message{
					TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex",
					TriggerMessageID: srcID, Content: "already-handled", Status: store.StatusComplete,
				}); err != nil {
					t.Fatal(err)
				}
			}

			v3.AttachUpstreams(ctx, v2Meta.AllBridges())
			v3.Wait()

			// Late duplicate delegate for the same message must never double-dispatch.
			var v1MsgID string
			for _, m := range mustMessages(t, st, tp.ID) {
				if m.SenderType == store.SenderAgent {
					v1MsgID = m.ID
					break
				}
			}
			v3.handleBridgeEvent(nil, handoff.BridgeEvent{Kind: "delegate", TopicID: tp.ID, SpeakerID: "gemini", ReplyMsgID: v1MsgID})
			v3.Wait()

			runsMu.Lock()
			got := make(map[string]int, len(runs))
			for k, v := range runs {
				got[k] = v
			}
			runsMu.Unlock()

			switch tc {
			case "handoff":
				if got["codex"] != 1 || got["claude"] != 1 {
					t.Fatalf("expected codex=1 + --then claude=1, got %+v", got)
				}
			case "parallel":
				if got["codex"] != 1 || got["claude"] != 1 || got["gemini"] != 1 {
					t.Fatalf("expected parallel codex=1 claude=1 + summary gemini=1, got %+v", got)
				}
			case "then_explicit":
				if got["claude"] != 1 {
					t.Fatalf("expected explicit returnToAgentID claude=1, got %+v", got)
				}
			case "subtopic_return":
				if got["codex"] != 1 || got["claude"] != 1 {
					t.Fatalf("expected subtopic codex=1 then parent return claude=1, got %+v", got)
				}
				if sub := mustGetTopic(t, st, tp.ID); sub.ReturnTopicID != "" || sub.Status != store.TopicIdle {
					t.Fatalf("expected subtopic settled with hook consumed, got %+v", sub)
				}
			case "endless":
				if got["claude"] != 1 {
					t.Fatalf("expected endless round 2 on v3 claude=1, got %+v", got)
				}
			case "already_fulfilled":
				if len(got) != 0 {
					t.Fatalf("expected 0 duplicate runs when already fulfilled in SQLite, got %+v", got)
				}
			}
		})
	}
}

func TestHandoverPreservesSubtopicReturnDrainedBeforeMiddleSnapshot(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	db := filepath.Join(t.TempDir(), "sub-before-snap.db")
	st, a, ma := newSharedMockNode(t, db)
	_, b, _ := newSharedMockNode(t, db)
	_, c, mc := newSharedMockNode(t, db)
	cleanupEngine(t, a)
	cleanupEngine(t, b)
	cleanupEngine(t, c)
	seedAgents(t, st, defaultTestAgents()...)

	started, release := make(chan struct{}), make(chan struct{})
	var parentRuns atomic.Int32
	ma.Handler = func(runCtx context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "sub-final"})
		close(started)
		select {
		case <-release:
		case <-runCtx.Done():
		}
	}
	mc.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		parentRuns.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "parent-acked"})
	}

	parent := mustTopic(t, st, store.Topic{Title: "Parent", LeadAgentID: "claude"})
	sub, err := st.CreateTopic(ctx, store.Topic{
		Title: "Sub", SourceTopicID: parent.ID, IsSubtopic: true,
		ReturnTopicID: parent.ID, ReturnAgentID: "claude",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mustPost(t, a, sub.ID, "@codex finish subtopic")
	waitSignal(t, started, "subtopic turn did not start on A")

	dir := newBridgeSockDir(t, "sub-mid-*")
	brA := startBridge(t, filepath.Join(dir, "a"), a, true)
	defer brA.Close()
	locA, upA := a.SnapshotHandover()
	ctxB, cancelB := context.WithCancel(ctx)
	defer cancelB()
	b.AttachUpstreams(ctxB, handoff.Meta{BridgeSock: brA.SockPath(), ActiveSlots: locA, Upstreams: upA}.AllBridges())

	// B enters drain mode BEFORE A finishes; A finishes and B consumes slot_drained BEFORE B.SnapshotHandover().
	brB := startBridge(t, filepath.Join(dir, "b"), b, true)
	defer brB.Close()
	close(release)
	a.Wait()
	waitUntil(t, 3*time.Second, func() bool { return len(b.ActiveAgents(sub.ID)) == 0 }, "B drains A slot")

	locB, upB := b.SnapshotHandover()
	metaB := handoff.Meta{BridgeSock: brB.SockPath(), ActiveSlots: locB, Upstreams: upB}
	allSlots := metaB.AllActiveSlots()
	if len(allSlots) == 0 {
		t.Fatal("expected B.SnapshotHandover to preserve drained pending post-completion slot")
	}
	var keepTopics, keepMsgs []string
	for _, sl := range allSlots {
		keepTopics = append(keepTopics, sl.TopicID)
		if sl.MessageID != "" {
			keepMsgs = append(keepMsgs, sl.MessageID)
		}
	}
	// Simulate C's recoverStoreOnStart before attaching B's bridge.
	if _, _, err := st.MarkInterruptedStreamingMessagesExcept(ctx, keepTopics, keepMsgs); err != nil {
		t.Fatal(err)
	}
	c.AttachUpstreams(ctx, metaB.AllBridges())
	waitUntil(t, 3*time.Second, func() bool {
		return parentRuns.Load() == 1 && mustGetTopic(t, st, sub.ID).Status == store.TopicIdle
	}, "C delivers subtopic return")
	c.Wait()

	if got := mustGetTopic(t, st, sub.ID); got.Status != store.TopicIdle || got.ReturnTopicID != "" {
		t.Fatalf("expected subtopic idle with consumed hook, got %+v", got)
	}
	if parentRuns.Load() != 1 {
		t.Fatalf("expected parent return run once, got %d", parentRuns.Load())
	}
}

func TestHandoverInFlightParallelSummarizesBeforeSubtopicReturn(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	db := filepath.Join(t.TempDir(), "inflight-parallel.db")
	st, a, ma := newSharedMockNode(t, db)
	_, b, mb := newSharedMockNode(t, db)
	cleanupEngine(t, a)
	cleanupEngine(t, b)
	seedAgents(t, st, defaultTestAgents()...)

	parent := mustTopic(t, st, store.Topic{Title: "Parent", LeadAgentID: "claude"})
	sub, err := st.CreateTopic(ctx, store.Topic{
		Title: "SubParallel", SourceTopicID: parent.ID, IsSubtopic: true,
		ReturnTopicID: parent.ID, ReturnAgentID: "claude",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	var workersStarted atomic.Int32
	bothStarted, releaseWorkers := make(chan struct{}), make(chan struct{})
	ma.Handler = func(runCtx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.AgentID == "gemini" {
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "spawning parallel"})
			if _, err := a.QueueHandoff(ctx, QueueHandoffInput{
				TopicID: sub.ID, FromAgentID: "gemini", Targets: []string{"codex", "claude"},
				Goal: "review in parallel", Parallel: true, ThenNotify: "gemini",
			}); err != nil {
				t.Errorf("QueueHandoff: %v", err)
			}
			return
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "worker-" + req.AgentID})
		if workersStarted.Add(1) == 2 {
			close(bothStarted)
		}
		select {
		case <-releaseWorkers:
		case <-runCtx.Done():
		}
	}

	var orderMu sync.Mutex
	var order []string
	mb.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		// Distinguish subtopic summary (gemini) vs parent return (claude on parent topic).
		orderMu.Lock()
		order = append(order, req.AgentID)
		orderMu.Unlock()
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "handled-" + req.AgentID})
	}

	mustPost(t, a, sub.ID, "@gemini run parallel")
	waitSignal(t, bothStarted, "both parallel workers did not start on A")

	dir := newBridgeSockDir(t, "par-ho-*")
	brA := startBridge(t, filepath.Join(dir, "a"), a, true)
	defer brA.Close()
	locA, upA := a.SnapshotHandover()
	b.AttachUpstreams(ctx, handoff.Meta{BridgeSock: brA.SockPath(), ActiveSlots: locA, Upstreams: upA}.AllBridges())

	// Workers finish on draining A; B must summarize once -> wake gemini -> ONLY THEN return to parent claude!
	close(releaseWorkers)
	a.Wait()
	waitUntil(t, 5*time.Second, func() bool {
		return mustGetTopic(t, st, sub.ID).ReturnTopicID == "" && mustGetTopic(t, st, sub.ID).Status == store.TopicIdle
	}, "parallel summary and subtopic return")
	b.Wait()

	orderMu.Lock()
	gotOrder := append([]string(nil), order...)
	orderMu.Unlock()
	if len(gotOrder) != 2 || gotOrder[0] != "gemini" || gotOrder[1] != "claude" {
		t.Fatalf("expected gemini summary BEFORE parent claude return, got order=%v", gotOrder)
	}
}

func TestHandoverEmptyTailSteerFiresThenOnceAfterRerun(t *testing.T) {
	t.Parallel()
	for _, dropBridge := range []bool{false, true} {
		name := "live_bridge"
		if dropBridge {
			name = "dropped_bridge"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			db := filepath.Join(t.TempDir(), "empty-tail-then-"+name+".db")
			st, a, ma := newSharedMockNode(t, db)
			_, b, mb := newSharedMockNode(t, db)
			cleanupEngine(t, a)
			cleanupEngine(t, b)
			seedAgents(t, st, defaultTestAgents()...)

			tp := mustTopicTitle(t, st, "EmptyTailThen-"+name)
			trig, err := st.CreateMessage(ctx, store.Message{
				TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusComplete,
				Content: "handoff", Action: &store.ActionIntent{Action: "handoff", Targets: []string{"codex"}, ThenNotify: "claude"},
			})
			if err != nil {
				t.Fatal(err)
			}

			steered, allowExit := make(chan struct{}), make(chan struct{})
			ma.SteerHandler = func(runCtx context.Context, _ runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "first segment"})
				select {
				case <-steerCh:
					close(steered)
					<-allowExit
					// Exit cleanly with empty split tail (no post-steer output).
				case <-runCtx.Done():
				}
			}

			var codexReruns, claudeReturns atomic.Int32
			var codexDone atomic.Bool
			var prematureReturn atomic.Bool
			mb.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
				switch req.AgentID {
				case "codex":
					codexReruns.Add(1)
					time.Sleep(80 * time.Millisecond)
					codexDone.Store(true)
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "answered steer"})
				case "claude":
					if !codexDone.Load() {
						prematureReturn.Store(true)
					}
					claudeReturns.Add(1)
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "accepted"})
				}
			}

			chA, unsubA := a.Broker().Subscribe(tp.ID)
			defer unsubA()
			if err := a.dispatch(dispatchRequest{
				topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trig, thenNotify: "claude",
			}); err != nil {
				t.Fatal(err)
			}
			waitForAgentSSE(t, chA, "delta", "codex")

			dir := newBridgeSockDir(t, "empty-tail-*")
			brA := startBridge(t, filepath.Join(dir, "a"), a, true)
			defer brA.Close()
			locA, upA := a.SnapshotHandover()
			origMsgID := locA[0].MessageID
			b.AttachUpstreams(ctx, handoff.Meta{BridgeSock: brA.SockPath(), ActiveSlots: locA, Upstreams: upA}.AllBridges())

			mustPost(t, b, tp.ID, "please also fix typo")
			waitSignal(t, steered, "steer did not reach A")
			if dropBridge {
				waitUntil(t, 2*time.Second, func() bool {
					cur := b.ActiveMessageID(tp.ID, "codex")
					return cur != "" && cur != origMsgID
				}, "B observed rotated split-tail message ID")
				// Silence A's bridge emission so B receives ZERO delegate/slot_drained events,
				// exercising pure SQLite empty-tail steer recovery on finishUpstreamDrain.
				a.EnterDrainMode(nil)
				close(allowExit)
				a.Wait()
				brA.Close()
			} else {
				close(allowExit)
				a.Wait()
			}

			waitUntil(t, 5*time.Second, func() bool {
				return claudeReturns.Load() >= 1 && len(b.ActiveAgents(tp.ID)) == 0
			}, "codex rerun and single --then return")
			b.Wait()

			if prematureReturn.Load() {
				t.Fatal("--then claude fired BEFORE codex finished answering steer")
			}
			if codexReruns.Load() != 1 || claudeReturns.Load() != 1 {
				t.Fatalf("expected codexReruns=1 claudeReturns=1, got reruns=%d returns=%d", codexReruns.Load(), claudeReturns.Load())
			}
		})
	}
}

func TestHandoverInFlightDelegateBlocksPrematureIdleAndSurfacesErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, eng, _ := newSharedMockNode(t, filepath.Join(t.TempDir(), "delegate-guard.db"))
	cleanupEngine(t, eng)
	seedAgents(t, st, defaultTestAgents()...)

	parent := mustTopic(t, st, store.Topic{Title: "Parent", LeadAgentID: "claude"})
	sub, err := st.CreateTopic(ctx, store.Topic{
		Title: "Sub", SourceTopicID: parent.ID, IsSubtopic: true,
		ReturnTopicID: parent.ID, ReturnAgentID: "claude", Status: store.TopicWorking,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: sub.ID, SenderType: store.SenderAgent, AgentID: "codex",
		Content: "done", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	eng.beginIngressDelegate(sub.ID)
	eng.AttachUpstreams(ctx, []handoff.UpstreamBridge{{
		ActiveSlots: []handoff.ActiveSlot{{TopicID: sub.ID, AgentID: "codex", MessageID: msg.ID}},
	}})
	eng.mu.Lock()
	up := eng.handover.upstreams[len(eng.handover.upstreams)-1]
	eng.mu.Unlock()
	eng.finishUpstreamDrain(up)
	if cur := mustGetTopic(t, st, sub.ID); cur.Status != store.TopicWorking || cur.ReturnTopicID != parent.ID {
		t.Fatalf("finishUpstreamDrain settled topic prematurely during in-flight delegate: %+v", cur)
	}
	eng.finishIngressDelegate(sub.ID)
	eng.Wait()

	errTP := mustTopic(t, st, store.Topic{Title: "ErrSurface", Status: store.TopicWorking})
	errMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID: errTP.ID, SenderType: store.SenderAgent, AgentID: "ghost-agent",
		Content: "done", Status: store.StatusComplete,
		Action: &store.ActionIntent{Action: "handoff", Targets: []string{"codex"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.handleBridgeEvent(nil, handoff.BridgeEvent{
		Kind: "delegate", TopicID: errTP.ID, SpeakerID: "ghost-agent", ReplyMsgID: errMsg.ID,
	})
	eng.Wait()
	if cur := mustGetTopic(t, st, errTP.ID); cur.Status != store.TopicError {
		t.Fatalf("expected delegated speaker lookup failure to surface TopicError, got %+v", cur)
	}
}
