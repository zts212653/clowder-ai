//go:build darwin || linux

package engine

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newSharedMockNode(t *testing.T, dbPath string) (*store.Store, *Engine, *runtime.MockRunner) {
	t.Helper()
	st := openTestStore(t, dbPath)
	mock := runtime.NewMockRunner()
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	return st, New(st, reg), mock
}

func newBridgeSockDir(t *testing.T, prefix string) string {
	t.Helper()
	// Use /tmp so the Unix socket path stays well within macOS sun_path (104B).
	dir, err := os.MkdirTemp("/tmp", prefix)
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func startBridge(t *testing.T, sock string, eng *Engine, enterDrain bool) *handoff.BridgeServer {
	t.Helper()
	bs, err := handoff.StartBridgeServer(sock, eng.NewDrainBridgeHandler())
	if err != nil {
		t.Fatalf("StartBridgeServer(%s): %v", sock, err)
	}
	if enterDrain {
		eng.EnterDrainMode(bs)
	}
	return bs
}

func TestEngineDrainBridgeSteerAndSSEMirroring(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, engOld, oldMock := newSharedMockNode(t, dbPath)
	_, engNew, _ := newSharedMockNode(t, dbPath)

	started := make(chan struct{})
	steeredText := make(chan string, 1)
	release := make(chan struct{})
	touched := filepath.Join(t.TempDir(), "a.go")
	toolInput, _ := json.Marshal(map[string]string{"file_path": touched})

	oldMock.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-old"})
		emit(runtime.Event{Kind: runtime.EventToolUse, ToolUseID: "t1", ToolName: "Read", ToolInput: string(toolInput)})
		close(started)
		select {
		case s := <-steerCh:
			steeredText <- s
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "received steer: " + s})
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "done without steer"})
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "canceled"})
		}
	}

	ag, err := stOld.CreateAgent(context.Background(), store.Agent{
		Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp := mustTopic(t, stOld, store.Topic{Title: "Bridge Test", PreferredAgentIDs: []string{ag.ID}})

	mustPost(t, engOld, tp.ID, "@cat1 start long task")
	waitSignal(t, started, "timed out waiting for old agent turn to start")

	sock := filepath.Join(newBridgeSockDir(t, "clowder-br-*"), "b")
	bs := startBridge(t, sock, engOld, true)

	waitUntil(t, 3*time.Second, func() bool {
		slots := engOld.ActiveSlots()
		return len(slots) == 1 && len(slots[0].RecentPaths) == 1
	}, "tool call to reach the slot")
	slots := engOld.ActiveSlots()
	if len(slots) != 1 || slots[0].TopicID != tp.ID || slots[0].AgentID != ag.ID {
		t.Fatalf("unexpected active slots: %+v", slots)
	}
	if !slices.Equal(slots[0].RecentPaths, []string{touched}) {
		t.Fatalf("handover lost the paths this turn touched: %v", slots[0].RecentPaths)
	}

	sseCh, unsub := engNew.Broker().Subscribe(tp.ID)
	defer unsub()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engNew.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: sock, ActiveSlots: slots}})

	if active := engNew.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag.ID {
		t.Fatalf("expected new engine to see remote active agent %s, got %v", ag.ID, active)
	}

	// Post a mid-turn interjection to NEW engine -> must Steer into OLD engine!
	res := mustPost(t, engNew, tp.ID, "please also check edge cases")
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != ag.ID {
		t.Fatalf("expected message to steer remote active agent, got routing %+v", res.Routing)
	}

	if got := waitSignal(t, steeredText, "timed out waiting for steer to reach old engine"); !strings.Contains(got, "please also check edge cases") {
		t.Fatalf("unexpected steered text: %q", got)
	}

	engOld.Wait()
	waitForTopicSSEEvent(t, sseCh, "message_done", 3*time.Second)
	waitUntil(t, 3*time.Second, func() bool {
		return len(engNew.ActiveAgents(tp.ID)) == 0
	}, "expected 0 active agents after drain")
	bs.Close()
}

func TestEngineChainedMultiGenerationHandover(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stA, engA, mockA := newSharedMockNode(t, dbPath)
	_, engB, _ := newSharedMockNode(t, dbPath)
	stC, engC, _ := newSharedMockNode(t, dbPath)

	started := make(chan struct{})
	steeredText := make(chan string, 1)

	mockA.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-a"})
		close(started)
		select {
		case s := <-steerCh:
			steeredText <- s
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "chained steer: " + s})
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "canceled"})
		}
	}

	ag, err := stA.CreateAgent(context.Background(), store.Agent{
		Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp := mustTopic(t, stA, store.Topic{Title: "Chained Bridge Test", PreferredAgentIDs: []string{ag.ID}})

	mustPost(t, engA, tp.ID, "@cat1 long task")
	waitSignal(t, started, "timed out waiting for A turn to start")

	sockDir := newBridgeSockDir(t, "clowder-br3-*")

	// Hop 1: A -> B
	bsA := startBridge(t, filepath.Join(sockDir, "ba"), engA, true)
	localA, upA := engA.SnapshotHandover()
	if len(localA) != 1 || len(upA) != 0 {
		t.Fatalf("unexpected snapshot from A: local=%+v up=%+v", localA, upA)
	}

	ctxB, cancelB := context.WithCancel(context.Background())
	engB.AttachUpstreams(ctxB, handoff.Meta{BridgeSock: bsA.SockPath(), ActiveSlots: localA, Upstreams: upA}.AllBridges())

	// Hop 2: B -> C while A is still draining (and B has 0 local turns).
	bsB := startBridge(t, filepath.Join(sockDir, "bb"), engB, true)
	localB, upB := engB.SnapshotHandover()
	if len(localB) != 0 || len(upB) != 1 || len(upB[0].ActiveSlots) != 1 {
		t.Fatalf("unexpected snapshot from B: local=%+v up=%+v", localB, upB)
	}

	sseC, unsubC := engC.Broker().Subscribe(tp.ID)
	defer unsubC()
	ctxC, cancelC := context.WithCancel(context.Background())
	defer cancelC()
	engC.AttachUpstreams(ctxC, handoff.Meta{BridgeSock: bsB.SockPath(), ActiveSlots: localB, Upstreams: upB}.AllBridges())

	// B exits cleanly after handing over to C: must NOT mark A's streaming message interrupted!
	cancelB()
	bsB.Close()
	time.Sleep(60 * time.Millisecond)

	for _, m := range mustMessages(t, stC, tp.ID) {
		if m.Status == store.StatusInterrupted || m.Status == store.StatusError {
			t.Fatalf("B exiting prematurely marked A's message %+v", m)
		}
	}
	if active := engC.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag.ID {
		t.Fatalf("expected C to keep tracking A's active agent %s, got %v", ag.ID, active)
	}

	// Steer sent to C reaches A directly and finishes A's turn cleanly.
	res := mustPost(t, engC, tp.ID, "finish cleanly")
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != ag.ID {
		t.Fatalf("expected steer on C to route to A, got %+v", res.Routing)
	}
	if got := waitSignal(t, steeredText, "timed out waiting for steer on A"); !strings.Contains(got, "finish cleanly") {
		t.Fatalf("unexpected steered text: %q", got)
	}

	engA.Wait()
	waitForTopicSSEEvent(t, sseC, "message_done", 3*time.Second)
	waitUntil(t, 3*time.Second, func() bool {
		return len(engC.ActiveAgents(tp.ID)) == 0
	}, "expected 0 active agents on C after A drained")
	bsA.Close()
}

func TestEngineUpstreamDropDoesNotInterruptHealthySibling(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stA, engA, mockA := newSharedMockNode(t, dbPath)
	_, engB, mockB := newSharedMockNode(t, dbPath)
	stC, engC, _ := newSharedMockNode(t, dbPath)

	makeHoldHandler := func(sessID, doneText string) (chan struct{}, chan struct{}, func(context.Context, runtime.RunRequest, <-chan string, func(runtime.Event))) {
		started, release := make(chan struct{}), make(chan struct{})
		return started, release, func(ctx context.Context, req runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
			emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: sessID})
			close(started)
			select {
			case <-release:
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: doneText})
			case <-ctx.Done():
				emit(runtime.Event{Kind: runtime.EventError, Err: "canceled"})
			}
		}
	}

	startedA, releaseA, hA := makeHoldHandler("s-a", "A finished")
	mockA.SteerHandler = hA
	startedB, releaseB, hB := makeHoldHandler("s-b", "B finished")
	mockB.SteerHandler = hB

	ag1, err := stA.CreateAgent(context.Background(), store.Agent{Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	ag2, err := stA.CreateAgent(context.Background(), store.Agent{Name: "cat2", DisplayName: "Cat2", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	tp := mustTopic(t, stA, store.Topic{Title: "Sibling Upstream Drop Test", PreferredAgentIDs: []string{ag1.ID, ag2.ID}})

	mustPost(t, engA, tp.ID, "@cat1 long task")
	<-startedA

	sockDir := newBridgeSockDir(t, "clowder-sib-*")
	bsA := startBridge(t, filepath.Join(sockDir, "ba"), engA, true)
	slotsA, _ := engA.SnapshotHandover()

	// Mirror real handover chain A -> B -> C: B tracks A's remote slot while running cat2 locally.
	ctxB, cancelB := context.WithCancel(context.Background())
	defer cancelB()
	engB.AttachUpstreams(ctxB, []handoff.UpstreamBridge{{BridgeSock: bsA.SockPath(), ActiveSlots: slotsA}})

	mustPost(t, engB, tp.ID, "@cat2 short task")
	<-startedB

	// Do NOT call EnterDrainMode on B so B drops its bridge without emitting slot_drained,
	// simulating an upstream closing right after its local turn finalized in SQLite.
	bsB := startBridge(t, filepath.Join(sockDir, "bb"), engB, false)
	slotsB := engB.LocalActiveSlots()

	ctxC, cancelC := context.WithCancel(context.Background())
	defer cancelC()
	engC.AttachUpstreams(ctxC, []handoff.UpstreamBridge{
		{BridgeSock: bsA.SockPath(), ActiveSlots: slotsA},
		{BridgeSock: bsB.SockPath(), ActiveSlots: slotsB},
	})

	close(releaseB)
	engB.Wait()
	bsB.Close()
	waitUntil(t, 3*time.Second, func() bool {
		active := engC.ActiveAgents(tp.ID)
		return len(active) == 1 && active[0] == ag1.ID
	}, "expected B slot to clear on C while cat1 stays active")

	// Healthy sibling A on bsA MUST remain streaming and active, and topic must stay working!
	var cat1Status, cat2Status store.MessageStatus
	for _, m := range mustMessages(t, stC, tp.ID) {
		switch m.AgentID {
		case ag1.ID:
			cat1Status = m.Status
		case ag2.ID:
			cat2Status = m.Status
		}
	}
	if cat1Status != store.StatusStreaming {
		t.Fatalf("expected healthy sibling cat1 to stay streaming, got %q", cat1Status)
	}
	if cat2Status != store.StatusComplete {
		t.Fatalf("expected finished cat2 to stay complete, got %q", cat2Status)
	}
	if tpNow := mustGetTopic(t, stC, tp.ID); tpNow.Status != store.TopicWorking {
		t.Fatalf("expected topic to stay working while cat1 is healthy, got %q (%q)", tpNow.Status, tpNow.StatusNote)
	}
	if active := engC.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag1.ID {
		t.Fatalf("expected cat1 still active, got %v", active)
	}

	close(releaseA)
	engA.Wait()
	waitUntil(t, 3*time.Second, func() bool {
		return len(engC.ActiveAgents(tp.ID)) == 0
	}, "expected 0 active agents after A finishes")
	bsA.Close()
}

func TestEngineDrainBridgeQueueHandoffAndActiveTurnInfo(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, engOld, oldMock := newSharedMockNode(t, dbPath)
	_, engNew, newMock := newSharedMockNode(t, dbPath)

	cat1Started, cat1Release, cat2Done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	oldMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-old-cat1"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "cat1 finished work"})
		close(cat1Started)
		select {
		case <-cat1Release:
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
		}
	}
	newMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-new-cat2"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "cat2 audited S21"})
		close(cat2Done)
	}

	seedAgents(t, stOld,
		store.Agent{ID: "cat1", Name: "Cat1", DisplayName: "斑斑", Adapter: "mock", Available: true},
		store.Agent{ID: "cat2", Name: "Cat2", DisplayName: "砚砚", Adapter: "mock", Available: true},
	)
	tp := mustTopic(t, stOld, store.Topic{Title: "Drain Handoff Test", PreferredAgentIDs: []string{"cat1", "cat2"}})

	mustPost(t, engOld, tp.ID, "@cat1 run experiment")
	waitSignal(t, cat1Started, "timed out waiting for cat1 turn to start")

	sockDir := newBridgeSockDir(t, "clowder-br-ho-*")
	bs := startBridge(t, filepath.Join(sockDir, "b"), engOld, true)

	slots := engOld.ActiveSlots()
	if len(slots) != 1 || slots[0].Channel != string(store.ChannelPublic) || slots[0].MessageID == "" {
		t.Fatalf("unexpected active slots: %+v", slots)
	}

	ctxNew, cancelNew := context.WithCancel(context.Background())
	defer cancelNew()
	engNew.AttachUpstreams(ctxNew, []handoff.UpstreamBridge{{BridgeSock: bs.SockPath(), ActiveSlots: slots}})

	msgID, ch, active := engNew.ActiveTurnInfo(tp.ID, "cat1")
	if !active || ch != store.ChannelPublic || msgID != slots[0].MessageID {
		t.Fatalf("unexpected remote ActiveTurnInfo: msgID=%q ch=%q active=%v (want %q)", msgID, ch, active, slots[0].MessageID)
	}

	// Simulate `$CLOWDER_BIN handoff cat2 "审计 S21"` hitting the successor while cat1 is draining in predecessor.
	hRes, err := engNew.QueueHandoff(context.Background(), QueueHandoffInput{
		TopicID:     tp.ID,
		FromAgentID: "cat1",
		Targets:     []string{"cat2"},
		Goal:        "审计 S21",
	})
	if err != nil {
		t.Fatalf("QueueHandoff via successor bridge failed: %v", err)
	}
	if hRes.Action.Action != "handoff" || len(hRes.Action.Targets) != 1 || hRes.Action.Targets[0] != "cat2" {
		t.Fatalf("unexpected QueueHandoff result: %+v", hRes)
	}

	close(cat1Release)
	engOld.Wait()
	waitSignalTimeout(t, cat2Done, 5*time.Second, "timed out waiting for delegated handoff target cat2 to run on successor")
	engNew.Wait()
	waitUntil(t, 3*time.Second, func() bool {
		return len(engNew.ActiveAgents(tp.ID)) == 0
	}, "expected drained cat1 slot to clear on successor")
	bs.Close()

	// Negative case: a draining cross-topic DM slot must still reject QueueHandoff across the bridge
	// and must report ChannelDM via ActiveTurnInfo (with ActiveMessageID returning "").
	originTP := mustTopicTitle(t, stOld, "Cross-Topic DM Origin")
	dmStarted, dmRelease := make(chan struct{}), make(chan struct{})
	oldMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-old-dm"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "dm reply"})
		close(dmStarted)
		select {
		case <-dmRelease:
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
		}
	}
	engOld.ExitDrainMode()
	if _, err := engOld.SendPeerDM(context.Background(), PeerDMInput{
		TopicID:     tp.ID,
		FromTopicID: originTP.ID,
		FromAgentID: "cat2",
		ToAgentID:   "cat1",
		Content:     "quick cross-topic dm check",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	waitSignal(t, dmStarted, "timed out waiting for DM turn to start")

	bsDM := startBridge(t, filepath.Join(sockDir, "bdm"), engOld, true)
	dmSlots := engOld.ActiveSlots()
	if len(dmSlots) != 1 || dmSlots[0].Channel != string(store.ChannelDM) {
		t.Fatalf("expected draining DM slot, got %+v", dmSlots)
	}
	engNew.AttachUpstreams(ctxNew, []handoff.UpstreamBridge{{BridgeSock: bsDM.SockPath(), ActiveSlots: dmSlots}})

	dmMsgID, dmCh, dmActive := engNew.ActiveTurnInfo(tp.ID, "cat1")
	if !dmActive || dmCh != store.ChannelDM || dmMsgID == "" {
		t.Fatalf("expected remote DM ActiveTurnInfo, got msgID=%q ch=%q active=%v", dmMsgID, dmCh, dmActive)
	}
	if pubID := engNew.ActiveMessageID(tp.ID, "cat1"); pubID != "" {
		t.Fatalf("expected ActiveMessageID to return empty for remote DM turn, got %q", pubID)
	}
	if _, err := engNew.QueueHandoff(context.Background(), QueueHandoffInput{
		TopicID:     tp.ID,
		FromAgentID: "cat1",
		Targets:     []string{"cat2"},
		Goal:        "should fail",
	}); err == nil || !strings.Contains(err.Error(), "私聊") {
		t.Fatalf("expected remote DM QueueHandoff to be rejected with DM error, got %v", err)
	}
	close(dmRelease)
	engOld.Wait()
	waitUntil(t, 3*time.Second, func() bool {
		_, _, active := engNew.ActiveTurnInfo(tp.ID, "cat1")
		return !active
	}, "expected drained remote DM slot to clear on successor")
	bsDM.Close()
}

func TestEngineCancelForDrainTimeoutSurfacesNeedsReplyAndPreservesState(t *testing.T) {
	t.Parallel()
	st, eng, mock := newSharedMockNode(t, filepath.Join(t.TempDir(), "clowder.db"))

	started := make(chan struct{})
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-long-1"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "running long experiment..."})
		close(started)
		<-ctx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
	}

	seedAgents(t, st,
		store.Agent{ID: "cat1", Name: "Cat1", DisplayName: "斑斑", Adapter: "mock", Available: true},
		store.Agent{ID: "cat2", Name: "Cat2", DisplayName: "砚砚", Adapter: "mock", Available: true},
	)
	tp := mustTopic(t, st, store.Topic{Title: "Long Research", PreferredAgentIDs: []string{"cat1", "cat2"}, EndlessMode: true})

	mustPost(t, eng, tp.ID, "@cat1 run s21")
	waitSignal(t, started, "timed out waiting for turn to start")

	// Queue a follow-up human message to confirm drain-timeout cancel does not drop persisted queues.
	mustPostInput(t, eng, PostInput{TopicID: tp.ID, Content: "@cat1 follow-up queued item", Delivery: DeliveryQueue})

	eng.CancelForDrainTimeout(tp.ID, "cat1", 4*time.Hour)
	eng.Wait()

	var interruptedMsg *store.Message
	msgs := mustMessages(t, st, tp.ID)
	for i := range msgs {
		if msgs[i].AgentID == "cat1" && msgs[i].Channel == store.ChannelPublic {
			interruptedMsg = &msgs[i]
		}
	}
	if interruptedMsg == nil {
		t.Fatalf("expected interrupted public message, got %+v", msgs)
	}
	if interruptedMsg.Status != store.StatusInterrupted {
		t.Fatalf("expected StatusInterrupted, got %q", interruptedMsg.Status)
	}
	if !strings.Contains(interruptedMsg.ErrorText, "热重启排空超时（4h）") {
		t.Fatalf("expected explicit drain timeout error text, got %q", interruptedMsg.ErrorText)
	}

	tpAfter := mustGetTopic(t, st, tp.ID)
	if tpAfter.Status != store.TopicNeedsReply {
		t.Fatalf("expected topic to surface as needs_reply, got %q (%q)", tpAfter.Status, tpAfter.StatusNote)
	}
	if strings.Contains(tpAfter.StatusNote, "已手动停止") || !strings.Contains(tpAfter.NeedsReplyNote, "热重启排空超时（4h）") {
		t.Fatalf("unexpected topic notes: statusNote=%q needsReplyNote=%q", tpAfter.StatusNote, tpAfter.NeedsReplyNote)
	}
	if !tpAfter.EndlessMode {
		t.Fatal("expected EndlessMode to remain preserved after drain timeout cancel")
	}
	qState, err := st.GetTopicQueueState(context.Background(), tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(qState.Items) != 1 || !qState.Paused {
		t.Fatalf("expected queued human message to remain preserved and paused, got items=%d paused=%v", len(qState.Items), qState.Paused)
	}

	// Negative case: drain-timeout on a quiet DM turn must record message error without turning an idle topic into needs_reply.
	tpDM := mustTopic(t, st, store.Topic{Title: "DM Drain Timeout", PreferredAgentIDs: []string{"cat1", "cat2"}})
	dmStarted := make(chan struct{})
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-dm-1"})
		close(dmStarted)
		<-ctx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
	}
	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID:     tpDM.ID,
		FromAgentID: "cat2",
		ToAgentID:   "cat1",
		Content:     "background ping",
	}); err != nil {
		t.Fatal(err)
	}
	waitSignal(t, dmStarted, "timed out waiting for DM turn to start")
	eng.CancelForDrainTimeout(tpDM.ID, "cat1", 30*time.Minute)
	eng.Wait()

	if tpDMAfter := mustGetTopic(t, st, tpDM.ID); tpDMAfter.Status == store.TopicNeedsReply {
		t.Fatalf("quiet DM drain timeout should not mark idle topic needs_reply: %+v", tpDMAfter)
	}
}

func TestDrainBridgePublicSteerGuardUsesLiveChannel(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, engOld, oldMock := newSharedMockNode(t, dbPath)
	_, engNew, _ := newSharedMockNode(t, dbPath)
	started, release, steered := make(chan struct{}), make(chan struct{}), make(chan string, 2)
	oldMock.SteerHandler = func(ctx context.Context, _ runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		close(started)
		select {
		case s := <-steerCh:
			steered <- s
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "steered:" + s})
		case <-release:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "dm-done"})
		case <-ctx.Done():
			return
		}
	}
	seedAgents(t, stOld, defaultTestAgents()...)
	tp := mustTopic(t, stOld, store.Topic{Title: "Bridge Live Channel Guard", PreferredAgentIDs: []string{"codex"}})
	if _, err := engOld.SendPeerDM(context.Background(), PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "dm body"}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	waitSignal(t, started, "timed out waiting for DM turn")
	bs := startBridge(t, filepath.Join(newBridgeSockDir(t, "clowder-dm-guard-*"), "b"), engOld, true)
	defer bs.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engNew.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: bs.SockPath(), ActiveSlots: []handoff.ActiveSlot{
		{TopicID: tp.ID, AgentID: "codex", MessageID: "stale-msg", Channel: string(store.ChannelPublic)},
	}}})

	u := mustPost(t, engNew, tp.ID, "@codex 公屏排队消息")
	if len(u.Routing.SteeredAgentIDs) != 0 || u.QueuedEntry == nil || !strings.Contains(u.Message.RoutingNote, "发送时 Codex 正在处理私聊，消息已排队") {
		t.Fatalf("stale public snapshot must be rejected by live receiver and queued: routing=%+v note=%q", u.Routing, u.Message.RoutingNote)
	}
	if res, err := engNew.SendPeerDM(context.Background(), PeerDMInput{TopicID: tp.ID, FromAgentID: "claude", ToAgentID: "codex", Content: "dm steer allowed"}); err != nil || res.Delivered != "steered" {
		t.Fatalf("all-channel DM steer must not be blocked: res=%+v err=%v", res, err)
	}
	if got := waitSignal(t, steered, "timed out waiting for DM steer at receiver"); !strings.Contains(got, "dm steer allowed") {
		t.Fatalf("unexpected DM steer payload: %q", got)
	}
	close(release)
	engOld.Wait()
}

func TestStopRunningPredecessor(t *testing.T) {
	t.Parallel()
	db := filepath.Join(t.TempDir(), "bridge.db")
	st, old, mock := newSharedMockNode(t, db)
	_, next, _ := newSharedMockNode(t, db)
	cleanupEngine(t, old)
	cleanupEngine(t, next)
	seedAgents(t, st, defaultTestAgents()...)
	tp := mustTopicTitle(t, st, "draining")
	started := make(chan struct{})
	mock.Handler = func(ctx context.Context, _ runtime.RunRequest, _ func(runtime.Event)) {
		close(started)
		<-ctx.Done()
	}
	mustPost(t, old, tp.ID, "@claude run")
	waitSignal(t, started, "predecessor did not start")
	sock := filepath.Join(newBridgeSockDir(t, "stop-*"), "b")
	bridge := startBridge(t, sock, old, true)
	defer bridge.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	next.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: sock, ActiveSlots: old.ActiveSlots()}})
	if r := next.RunningTopics()[tp.ID]; r == nil || r.Members["claude"] != "public" {
		t.Fatalf("missing predecessor: %+v", r)
	}
	if err := next.StopRunning("", ""); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		return len(old.ActiveSlots()) == 0 && len(next.RunningTopics()) == 0 && mustGetTopic(t, st, tp.ID).Status == store.TopicIdle
	}, "stop predecessor")
}

func TestHandoverDeferredDecisionAndReceiptRecovery(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"chain", "empty", "preCancel", "queued", "then", "remoteEOF"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			db := filepath.Join(t.TempDir(), "handover-apr.db")
			st, a, ma := newSharedMockNode(t, db)
			_, b, mb := newSharedMockNode(t, db)
			_, c, _ := newSharedMockNode(t, db)
			cleanupEngine(t, a)
			cleanupEngine(t, b)
			cleanupEngine(t, c)
			seedAgents(t, st, defaultTestAgents()...)
			tp := mustTopicTitle(t, st, "handover-"+mode)

			release := make(chan struct{})
			var resumed atomic.Int32
			ma.SteerHandler = func(runCtx context.Context, _ runtime.RunRequest, _ <-chan string, emit func(runtime.Event)) {
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "original"})
				select {
				case <-release:
				case <-runCtx.Done():
					return
				}
				if mode != "empty" && mode != "remoteEOF" {
					emit(runtime.Event{Kind: runtime.EventTextDelta, Text: " complete"})
				}
			}
			mb.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
				resumed.Add(1)
				emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "later turn"})
			}
			ch, unsub := a.Broker().Subscribe(tp.ID)
			defer unsub()
			if mode == "then" {
				trig, err := st.CreateMessage(ctx, store.Message{
					TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "claude", Status: store.StatusComplete,
					Content: "handoff", Action: &store.ActionIntent{Action: "handoff", Targets: []string{"codex"}, ThenNotify: "claude"},
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := a.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trig, thenNotify: "claude"}); err != nil {
					t.Fatal(err)
				}
			} else {
				mustPost(t, a, tp.ID, "@codex hi")
			}
			waitForAgentSSE(t, ch, "delta", "codex")

			in := CreateApprovalInput{TopicID: tp.ID, FromAgentID: "codex", Title: "ask?"}
			var card store.Approval
			var err error
			if mode == "preCancel" {
				card, err = a.CreateApproval(ctx, in)
				if err != nil {
					t.Fatal(err)
				}
			}

			dir := newBridgeSockDir(t, "hapr-*")
			brA := startBridge(t, filepath.Join(dir, "a"), a, true)
			defer brA.Close()
			locA, upA := a.SnapshotHandover()
			bCtx, bCancel := context.WithCancel(ctx)
			defer bCancel()
			b.AttachUpstreams(bCtx, handoff.Meta{BridgeSock: brA.SockPath(), ActiveSlots: locA, Upstreams: upA}.AllBridges())

			if mode == "queued" {
				trig, _ := st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderSystem, Content: "queued", Status: store.StatusComplete})
				if err := b.dispatch(dispatchRequest{topicID: tp.ID, targets: []string{"codex"}, mode: ModeExecute, trigger: trig}); err != nil {
					t.Fatal(err)
				}
				waitUntil(t, 2*time.Second, func() bool {
					b.mu.Lock()
					defer b.mu.Unlock()
					s := b.slots[slotKey{topicID: tp.ID, agentID: "codex"}]
					return s != nil && s.active != nil
				}, "waiting local slot")
			}

			switch mode {
			case "preCancel":
				if _, err = b.CancelApproval(ctx, card.ID, "withdraw"); err != nil {
					t.Fatalf("cross-handover cancel failed: %v", err)
				}
			case "remoteEOF":
				b.RegisterApprovalHandler(stubApprovalActionHandler{actionType: "test.reof", wakePolicy: store.ApprovalWakeAlways})
				in.ActionType = "test.reof"
				card, err = b.CreateApproval(ctx, in)
				if err == nil {
					_, err = b.ResolveApproval(ctx, ResolveApprovalInput{ApprovalID: card.ID, Decision: "approve"})
				}
				if err != nil {
					t.Fatal(err)
				}
			default:
				card, err = b.CreateApproval(ctx, in)
				if err != nil {
					t.Fatal(err)
				}
			}

			last := b
			if mode == "chain" {
				brB := startBridge(t, filepath.Join(dir, "b"), b, true)
				locB, upB := b.SnapshotHandover()
				c.AttachUpstreams(ctx, handoff.Meta{BridgeSock: brB.SockPath(), ActiveSlots: locB, Upstreams: upB}.AllBridges())
				bCancel()
				brB.Close()
				last = c
			}
			if mode == "empty" {
				mustPost(t, b, tp.ID, "please continue")
			}

			close(release)
			a.Wait()
			waitUntil(t, 2*time.Second, func() bool { return len(last.ActiveAgents(tp.ID)) == 0 }, "drained")
			brA.Close()
			last.Wait()

			got, getErr := st.GetApproval(ctx, card.ID)
			var firstAgentMsgID string
			for _, m := range mustMessages(t, st, tp.ID) {
				if m.SenderType == store.SenderAgent && m.AgentID == "codex" {
					firstAgentMsgID = m.ID
					break
				}
			}
			switch mode {
			case "remoteEOF":
				if resumed.Load() != 1 {
					t.Fatalf("expected remote EOF recovery on successor, resumed=%d", resumed.Load())
				}
			case "preCancel":
				if getErr != nil || got.Status != store.ApprovalCanceled || got.CardMessageID != "" {
					t.Fatalf("expected canceled pre-handover card, got=%+v err=%v", got, getErr)
				}
			case "then":
				if getErr != nil || got.Status != store.ApprovalPending || got.CardMessageID == "" || resumed.Load() != 0 {
					t.Fatalf("expected deferred card to suppress --then return: got=%+v resumed=%d err=%v", got, resumed.Load(), getErr)
				}
			default:
				if getErr != nil || got.Status != store.ApprovalPending || got.CardMessageID == "" || got.SourceMessageID != firstAgentMsgID {
					t.Fatalf("expected published card bound to first agent reply %s: got=%+v err=%v", firstAgentMsgID, got, getErr)
				}
			}
		})
	}
}

func TestEngineWaitSynchronizesWithBridgeEventsAndShutdown(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, eng, mock := newSharedMockNode(t, filepath.Join(t.TempDir(), "wait-bridge-race.db"))
	cleanupEngine(t, eng)
	seedAgents(t, st, defaultTestAgents()...)
	tp := mustTopicTitle(t, st, "bridge-wait-sync")

	var delegatedTurns atomic.Int32
	mock.Handler = func(_ context.Context, _ runtime.RunRequest, emit func(runtime.Event)) {
		delegatedTurns.Add(1)
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	}
	msg, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderAgent, AgentID: "codex", Status: store.StatusComplete, Content: "done",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Hammer Engine.Wait concurrently with bridge slot_drained/scheduleDrainTopic/delegate transitions
	// across 0->1 active-task boundaries (previously raced on sync.WaitGroup).
	stopWaiters := make(chan struct{})
	var waiterWG sync.WaitGroup
	for range 4 {
		waiterWG.Add(1)
		go func() {
			defer waiterWG.Done()
			for {
				eng.Wait()
				select {
				case <-stopWaiters:
					return
				default:
				}
			}
		}()
	}
	for i := range 30 {
		eng.AttachUpstreams(ctx, []handoff.UpstreamBridge{{
			ActiveSlots: []handoff.ActiveSlot{{TopicID: tp.ID, AgentID: "codex", MessageID: msg.ID}},
		}})
		eng.mu.Lock()
		up := eng.handover.upstreams[len(eng.handover.upstreams)-1]
		eng.mu.Unlock()
		eng.handleBridgeEvent(up, handoff.BridgeEvent{Kind: "slot_drained", TopicID: tp.ID, AgentID: "codex", MessageID: msg.ID})
		eng.finishUpstreamDrain(up)
		if i%5 == 0 {
			eng.handleBridgeEvent(up, handoff.BridgeEvent{Kind: "delegate", TopicID: tp.ID, SpeakerID: "codex", ReplyMsgID: msg.ID})
		}
	}
	close(stopWaiters)
	waiterWG.Wait()
	eng.Wait()

	// WaitContext must honor deadline while a task is active and unblock once finished.
	if !eng.startTask() {
		t.Fatal("expected startTask to succeed before CancelAll")
	}
	shortCtx, shortCancel := context.WithTimeout(ctx, 15*time.Millisecond)
	err = eng.WaitContext(shortCtx)
	shortCancel()
	if err == nil {
		t.Fatal("expected WaitContext to time out while task is active")
	}
	eng.finishTask()
	if err := eng.WaitContext(ctx); err != nil {
		t.Fatalf("expected WaitContext to return nil once idle: %v", err)
	}

	// Hard CancelAll must cancel attached upstream subscriptions and ignore late delegate events.
	bs := startBridge(t, filepath.Join(newBridgeSockDir(t, "cancel-up-*"), "b"), eng, false)
	defer bs.Close()
	eng.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: bs.SockPath()}})
	eng.CancelAll()
	eng.Wait()
	waitUntil(t, 2*time.Second, func() bool {
		eng.mu.Lock()
		defer eng.mu.Unlock()
		return len(eng.handover.upstreams) == 0
	}, "CancelAll detaches upstream bridge")
	before := delegatedTurns.Load()
	lateUser, err := st.CreateMessage(ctx, store.Message{
		TopicID: tp.ID, SenderType: store.SenderUser, Content: "late steer", Status: store.StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	eng.handleBridgeEvent(nil, handoff.BridgeEvent{Kind: "delegate", TopicID: tp.ID, SpeakerID: "codex", ReplyMsgID: lateUser.ID})
	eng.Wait()
	if delegatedTurns.Load() != before {
		t.Fatalf("late delegate after CancelAll must not spawn turns: before=%d after=%d", before, delegatedTurns.Load())
	}
}

func TestSpawnReturnLiveSteerAcrossHandoverBridge(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name     string
		steerErr error
	}{
		{name: "live_steer_remote_slot"},
		{name: "fallback_to_queue_on_unsupported", steerErr: runtime.ErrSteerUnsupported},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			dbPath := filepath.Join(t.TempDir(), "clowder.db")
			stOld, stNew := openTestStore(t, dbPath), openTestStore(t, dbPath)
			seedAgents(t, stOld,
				store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "ctrl-steer", Aliases: []string{"claude"}, Available: true},
				store.Agent{ID: "codex", Name: "codex", DisplayName: "Codex", Adapter: "mock-static", Aliases: []string{"codex"}, Available: true},
			)
			var steerFn func(context.Context, string) error
			if tc.steerErr != nil {
				steerFn = func(context.Context, string) error { return tc.steerErr }
			}
			oldRunner, newRunner := newControlledSteerRunner(steerFn), newControlledSteerRunner(nil)
			t.Cleanup(oldRunner.Release)
			t.Cleanup(newRunner.Release)

			newEngine := func(st *store.Store, r *controlledSteerRunner) *Engine {
				m := runtime.NewMockRunner()
				m.Handler = staticReplyHandler("子任务已完成")
				reg := runtime.NewDefaultRegistry()
				reg.Register("ctrl-steer", r)
				reg.Register("mock-static", m)
				eng := New(st, reg)
				eng.SetCLIEnv("http://127.0.0.1:0", "clowder", "")
				eng.SetTransientRetryDelays(nil)
				return eng
			}
			engOld, engNew := newEngine(stOld, oldRunner), newEngine(stNew, newRunner)
			t.Cleanup(func() { engNew.Wait(); engOld.Wait() })

			src := mustTopic(t, stOld, store.Topic{Title: "热重启总指挥-" + tc.name, LeadAgentID: "claude"})
			mustPost(t, engOld, src.ID, "@claude 持续巡检")
			waitSignal(t, oldRunner.started, "old turn did not start")

			sock := filepath.Join(newBridgeSockDir(t, "clowder-ret-*"), "b")
			bs := startBridge(t, sock, engOld, true)
			slots := engOld.ActiveSlots()
			if len(slots) != 1 || slots[0].TopicID != src.ID || slots[0].AgentID != "claude" {
				t.Fatalf("unexpected active slots: %+v", slots)
			}
			engNew.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: sock, ActiveSlots: slots}})

			sub := mustSpawn(t, engNew, SpawnSubtopicRequest{
				SourceTopicID: src.ID, Title: "跨代子任务", Targets: []string{"codex"},
				ThenNotify: "claude", Prompt: "执行子任务", FromAgent: true, FromAgentID: "claude",
			}).Topic

			if tc.steerErr == nil {
				waitUntil(t, 5*time.Second, func() bool {
					return oldRunner.SteerCalls() == 1 && len(countSenderMessages(mustMessages(t, stNew, src.ID), store.SenderSystem)) == 1
				}, "remote live steer delivered")
				if qs, err := stNew.GetTopicQueueState(ctx, src.ID); err != nil || len(qs.Items) != 0 {
					t.Fatalf("live-steered remote return must not enqueue, got %+v err=%v", qs, err)
				}
				if texts := oldRunner.SteerTexts(); len(texts) != 1 || !strings.Contains(texts[0], sub.ID) {
					t.Fatalf("unexpected remote steer texts: %+v", texts)
				}
				if sysMsgs := countSenderMessages(mustMessages(t, stNew, src.ID), store.SenderSystem); sysMsgs[0].EventMeta == nil || sysMsgs[0].EventMeta.ExternalID != slots[0].MessageID {
					t.Fatalf("expected receipt anchored to remote slot %q, got %+v", slots[0].MessageID, sysMsgs[0].EventMeta)
				}
				oldRunner.Release()
				engOld.Wait()
				bs.Close()
				waitUntil(t, 5*time.Second, func() bool { return len(engNew.ActiveAgents(src.ID)) == 0 }, "remote slot drained")
				if newRunner.RunCalls() != 0 {
					t.Fatalf("live-steered return must not start an extra turn on successor, got %d", newRunner.RunCalls())
				}
				return
			}

			waitUntil(t, 5*time.Second, func() bool {
				qs, err := stNew.GetTopicQueueState(ctx, src.ID)
				return err == nil && len(qs.Items) == 1 && oldRunner.SteerCalls() == 1
			}, "failed remote steer fell back to queue")
			if sysMsgs := countSenderMessages(mustMessages(t, stNew, src.ID), store.SenderSystem); len(sysMsgs) != 0 {
				t.Fatalf("failed remote steer must not pre-persist receipt, got %+v", sysMsgs)
			}
			oldRunner.Release()
			engOld.Wait()
			bs.Close()
			newRunner.Release()
			waitUntil(t, 5*time.Second, func() bool {
				qs, err := stNew.GetTopicQueueState(ctx, src.ID)
				return err == nil && len(qs.Items) == 0 && newRunner.RunCalls() == 1 && len(engNew.ActiveAgents(src.ID)) == 0
			}, "fallback queue drained on successor after predecessor finished")
		})
	}
}
