//go:build darwin || linux

package engine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestEngineDrainBridgeSteerAndSSEMirroring(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open old store: %v", err)
	}
	defer stOld.Close()

	stNew, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open new store: %v", err)
	}
	defer stNew.Close()

	started := make(chan struct{})
	steeredText := make(chan string, 1)
	release := make(chan struct{})

	oldMock := runtime.NewMockRunner()
	oldMock.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-old"})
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
	oldReg := runtime.NewDefaultRegistry()
	oldReg.Register("mock", oldMock)
	engOld := New(stOld, oldReg)

	newMock := runtime.NewMockRunner()
	newReg := runtime.NewDefaultRegistry()
	newReg.Register("mock", newMock)
	engNew := New(stNew, newReg)

	ag, err := stOld.CreateAgent(context.Background(), store.Agent{
		Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := stOld.CreateTopic(context.Background(), store.Topic{
		Title:             "Bridge Test",
		PreferredAgentIDs: []string{ag.ID},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := engOld.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat1 start long task",
	}); err != nil {
		t.Fatal(err)
	}

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for old agent turn to start")
	}

	// Wire bridge between old (draining) and new (successor).
	// Use /tmp so the Unix socket path stays well within macOS sun_path (104B).
	sockDir, err := os.MkdirTemp("/tmp", "clowder-br-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "b")
	bs, err := handoff.StartBridgeServer(sock, engOld.NewDrainBridgeHandler())
	if err != nil {
		t.Fatalf("StartBridgeServer: %v", err)
	}
	engOld.EnterDrainMode(bs)

	slots := engOld.ActiveSlots()
	if len(slots) != 1 || slots[0].TopicID != tp.ID || slots[0].AgentID != ag.ID {
		t.Fatalf("unexpected active slots: %+v", slots)
	}

	// Subscribe to SSE on the NEW engine before steering.
	sseCh, unsub := engNew.Broker().Subscribe(tp.ID)
	defer unsub()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engNew.AttachUpstreams(ctx, []handoff.UpstreamBridge{{BridgeSock: sock, ActiveSlots: slots}})

	// New engine should report the draining agent as active.
	if active := engNew.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag.ID {
		t.Fatalf("expected new engine to see remote active agent %s, got %v", ag.ID, active)
	}

	// Post a mid-turn interjection to NEW engine -> must Steer into OLD engine!
	res, err := engNew.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "please also check edge cases",
	})
	if err != nil {
		t.Fatalf("PostUserMessage on new engine: %v", err)
	}
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != ag.ID {
		t.Fatalf("expected message to steer remote active agent, got routing %+v", res.Routing)
	}

	select {
	case got := <-steeredText:
		if !strings.Contains(got, "please also check edge cases") {
			t.Fatalf("unexpected steered text: %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for steer to reach old engine")
	}

	// Old engine finishes its turn cleanly; wait for mirrored message_done on NEW engine's SSE!
	engOld.Wait()
	time.Sleep(60 * time.Millisecond)
	bs.Close()

	gotDone := false
	deadline := time.After(3 * time.Second)
	for !gotDone {
		select {
		case ev := <-sseCh:
			if ev.Type == "message_done" {
				gotDone = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for mirrored message_done SSE event on new engine")
		}
	}

	// After drain completes, new engine should no longer report remote active agents.
	time.Sleep(80 * time.Millisecond)
	if active := engNew.ActiveAgents(tp.ID); len(active) != 0 {
		t.Fatalf("expected 0 active agents after drain, got %v", active)
	}
}

func TestEngineChainedMultiGenerationHandover(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stA, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store A: %v", err)
	}
	defer stA.Close()
	stB, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store B: %v", err)
	}
	defer stB.Close()
	stC, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store C: %v", err)
	}
	defer stC.Close()

	started := make(chan struct{})
	steeredText := make(chan string, 1)

	mockA := runtime.NewMockRunner()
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
	regA := runtime.NewDefaultRegistry()
	regA.Register("mock", mockA)
	engA := New(stA, regA)

	engB := New(stB, runtime.NewDefaultRegistry())
	engC := New(stC, runtime.NewDefaultRegistry())

	ag, err := stA.CreateAgent(context.Background(), store.Agent{
		Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := stA.CreateTopic(context.Background(), store.Topic{
		Title:             "Chained Bridge Test",
		PreferredAgentIDs: []string{ag.ID},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := engA.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat1 long task",
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for A turn to start")
	}

	sockDir, err := os.MkdirTemp("/tmp", "clowder-br3-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })

	// Hop 1: A -> B
	bsA, err := handoff.StartBridgeServer(filepath.Join(sockDir, "ba"), engA.NewDrainBridgeHandler())
	if err != nil {
		t.Fatalf("StartBridgeServer A: %v", err)
	}
	engA.EnterDrainMode(bsA)
	localA, upA := engA.SnapshotHandover()
	if len(localA) != 1 || len(upA) != 0 {
		t.Fatalf("unexpected snapshot from A: local=%+v up=%+v", localA, upA)
	}

	ctxB, cancelB := context.WithCancel(context.Background())
	engB.AttachUpstreams(ctxB, handoff.Meta{
		BridgeSock:  bsA.SockPath(),
		ActiveSlots: localA,
		Upstreams:   upA,
	}.AllBridges())

	// Hop 2: B -> C while A is still draining (and B has 0 local turns).
	bsB, err := handoff.StartBridgeServer(filepath.Join(sockDir, "bb"), engB.NewDrainBridgeHandler())
	if err != nil {
		t.Fatalf("StartBridgeServer B: %v", err)
	}
	engB.EnterDrainMode(bsB)
	localB, upB := engB.SnapshotHandover()
	if len(localB) != 0 || len(upB) != 1 || len(upB[0].ActiveSlots) != 1 {
		t.Fatalf("unexpected snapshot from B: local=%+v up=%+v", localB, upB)
	}

	sseC, unsubC := engC.Broker().Subscribe(tp.ID)
	defer unsubC()
	ctxC, cancelC := context.WithCancel(context.Background())
	defer cancelC()
	engC.AttachUpstreams(ctxC, handoff.Meta{
		BridgeSock:  bsB.SockPath(),
		ActiveSlots: localB,
		Upstreams:   upB,
	}.AllBridges())

	// B exits cleanly after handing over to C: must NOT mark A's streaming message interrupted!
	cancelB()
	bsB.Close()
	time.Sleep(60 * time.Millisecond)

	msgsAfterBExit, err := stC.ListMessages(context.Background(), tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range msgsAfterBExit {
		if m.Status == store.StatusInterrupted || m.Status == store.StatusError {
			t.Fatalf("B exiting prematurely marked A's message %+v", m)
		}
	}
	if active := engC.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag.ID {
		t.Fatalf("expected C to keep tracking A's active agent %s, got %v", ag.ID, active)
	}

	// Steer sent to C reaches A directly and finishes A's turn cleanly.
	res, err := engC.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "finish cleanly",
	})
	if err != nil {
		t.Fatalf("PostUserMessage on C: %v", err)
	}
	if len(res.Routing.SteeredAgentIDs) != 1 || res.Routing.SteeredAgentIDs[0] != ag.ID {
		t.Fatalf("expected steer on C to route to A, got %+v", res.Routing)
	}
	select {
	case got := <-steeredText:
		if !strings.Contains(got, "finish cleanly") {
			t.Fatalf("unexpected steered text: %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for steer on A")
	}

	engA.Wait()
	time.Sleep(60 * time.Millisecond)
	bsA.Close()

	gotDone := false
	deadline := time.After(3 * time.Second)
	for !gotDone {
		select {
		case ev := <-sseC:
			if ev.Type == "message_done" {
				gotDone = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for mirrored message_done on C")
		}
	}
	time.Sleep(80 * time.Millisecond)
	if active := engC.ActiveAgents(tp.ID); len(active) != 0 {
		t.Fatalf("expected 0 active agents on C after A drained, got %v", active)
	}
}

func TestEngineUpstreamDropDoesNotInterruptHealthySibling(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stA, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store A: %v", err)
	}
	defer stA.Close()
	stB, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store B: %v", err)
	}
	defer stB.Close()
	stC, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store C: %v", err)
	}
	defer stC.Close()

	startedA := make(chan struct{})
	releaseA := make(chan struct{})
	mockA := runtime.NewMockRunner()
	mockA.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-a"})
		close(startedA)
		select {
		case <-releaseA:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "A finished"})
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "canceled"})
		}
	}
	regA := runtime.NewDefaultRegistry()
	regA.Register("mock", mockA)
	engA := New(stA, regA)

	startedB := make(chan struct{})
	releaseB := make(chan struct{})
	mockB := runtime.NewMockRunner()
	mockB.SteerHandler = func(ctx context.Context, req runtime.RunRequest, steerCh <-chan string, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-b"})
		close(startedB)
		select {
		case <-releaseB:
			emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "B finished"})
		case <-ctx.Done():
			emit(runtime.Event{Kind: runtime.EventError, Err: "canceled"})
		}
	}
	regB := runtime.NewDefaultRegistry()
	regB.Register("mock", mockB)
	engB := New(stB, regB)

	engC := New(stC, runtime.NewDefaultRegistry())

	ag1, err := stA.CreateAgent(context.Background(), store.Agent{
		Name: "cat1", DisplayName: "Cat1", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag2, err := stA.CreateAgent(context.Background(), store.Agent{
		Name: "cat2", DisplayName: "Cat2", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := stA.CreateTopic(context.Background(), store.Topic{
		Title:             "Sibling Upstream Drop Test",
		PreferredAgentIDs: []string{ag1.ID, ag2.ID},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := engA.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat1 long task",
	}); err != nil {
		t.Fatal(err)
	}
	<-startedA

	sockDir, err := os.MkdirTemp("/tmp", "clowder-sib-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })

	bsA, err := handoff.StartBridgeServer(filepath.Join(sockDir, "ba"), engA.NewDrainBridgeHandler())
	if err != nil {
		t.Fatal(err)
	}
	engA.EnterDrainMode(bsA)
	slotsA, _ := engA.SnapshotHandover()

	// Mirror real handover chain A -> B -> C: B tracks A's remote slot while running cat2 locally.
	ctxB, cancelB := context.WithCancel(context.Background())
	defer cancelB()
	engB.AttachUpstreams(ctxB, []handoff.UpstreamBridge{
		{BridgeSock: bsA.SockPath(), ActiveSlots: slotsA},
	})

	if _, err := engB.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat2 short task",
	}); err != nil {
		t.Fatal(err)
	}
	<-startedB

	bsB, err := handoff.StartBridgeServer(filepath.Join(sockDir, "bb"), engB.NewDrainBridgeHandler())
	if err != nil {
		t.Fatal(err)
	}
	// Do NOT call EnterDrainMode on B so B drops its bridge without emitting slot_drained,
	// simulating an upstream closing right after its local turn finalized in SQLite.
	slotsB := engB.LocalActiveSlots()

	ctxC, cancelC := context.WithCancel(context.Background())
	defer cancelC()
	engC.AttachUpstreams(ctxC, []handoff.UpstreamBridge{
		{BridgeSock: bsA.SockPath(), ActiveSlots: slotsA},
		{BridgeSock: bsB.SockPath(), ActiveSlots: slotsB},
	})

	// B finishes its turn cleanly in SQLite, then drops its bridge without slot_drained.
	close(releaseB)
	engB.Wait()
	bsB.Close()
	time.Sleep(100 * time.Millisecond)

	// Healthy sibling A on bsA MUST remain streaming and active, and topic must stay working!
	msgs, err := stC.ListMessages(context.Background(), tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var cat1Status, cat2Status store.MessageStatus
	for _, m := range msgs {
		if m.AgentID == ag1.ID {
			cat1Status = m.Status
		} else if m.AgentID == ag2.ID {
			cat2Status = m.Status
		}
	}
	if cat1Status != store.StatusStreaming {
		t.Fatalf("expected healthy sibling cat1 to stay streaming, got %q", cat1Status)
	}
	if cat2Status != store.StatusComplete {
		t.Fatalf("expected finished cat2 to stay complete, got %q", cat2Status)
	}
	tpNow, err := stC.GetTopic(context.Background(), tp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpNow.Status != store.TopicWorking {
		t.Fatalf("expected topic to stay working while cat1 is healthy, got %q (%q)", tpNow.Status, tpNow.StatusNote)
	}
	if active := engC.ActiveAgents(tp.ID); len(active) != 1 || active[0] != ag1.ID {
		t.Fatalf("expected cat1 still active, got %v", active)
	}

	// Finish A cleanly too.
	close(releaseA)
	engA.Wait()
	time.Sleep(60 * time.Millisecond)
	bsA.Close()
	time.Sleep(80 * time.Millisecond)
	if active := engC.ActiveAgents(tp.ID); len(active) != 0 {
		t.Fatalf("expected 0 active agents after A finishes, got %v", active)
	}
}

func TestEngineDrainBridgeQueueHandoffAndActiveTurnInfo(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	stOld, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open old store: %v", err)
	}
	defer stOld.Close()

	stNew, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open new store: %v", err)
	}
	defer stNew.Close()

	cat1Started := make(chan struct{})
	cat1Release := make(chan struct{})
	cat2Done := make(chan struct{})

	oldMock := runtime.NewMockRunner()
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
	oldReg := runtime.NewDefaultRegistry()
	oldReg.Register("mock", oldMock)
	engOld := New(stOld, oldReg)

	newMock := runtime.NewMockRunner()
	newMock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-new-cat2"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "cat2 audited S21"})
		close(cat2Done)
	}
	newReg := runtime.NewDefaultRegistry()
	newReg.Register("mock", newMock)
	engNew := New(stNew, newReg)

	cat1, err := stOld.CreateAgent(context.Background(), store.Agent{
		ID: "cat1", Name: "Cat1", DisplayName: "斑斑", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	cat2, err := stOld.CreateAgent(context.Background(), store.Agent{
		ID: "cat2", Name: "Cat2", DisplayName: "砚砚", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := stOld.CreateTopic(context.Background(), store.Topic{
		Title:             "Drain Handoff Test",
		PreferredAgentIDs: []string{cat1.ID, cat2.ID},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := engOld.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat1 run experiment",
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-cat1Started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cat1 turn to start")
	}

	sockDir, err := os.MkdirTemp("/tmp", "clowder-br-ho-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	bs, err := handoff.StartBridgeServer(filepath.Join(sockDir, "b"), engOld.NewDrainBridgeHandler())
	if err != nil {
		t.Fatal(err)
	}
	engOld.EnterDrainMode(bs)

	slots := engOld.ActiveSlots()
	if len(slots) != 1 || slots[0].Channel != string(store.ChannelPublic) || slots[0].MessageID == "" {
		t.Fatalf("unexpected active slots: %+v", slots)
	}

	ctxNew, cancelNew := context.WithCancel(context.Background())
	defer cancelNew()
	engNew.AttachUpstreams(ctxNew, []handoff.UpstreamBridge{{BridgeSock: bs.SockPath(), ActiveSlots: slots}})

	// Successor should see remote public active message ID for work card attachment.
	msgID, ch, active := engNew.ActiveTurnInfo(tp.ID, cat1.ID)
	if !active || ch != store.ChannelPublic || msgID != slots[0].MessageID {
		t.Fatalf("unexpected remote ActiveTurnInfo: msgID=%q ch=%q active=%v (want %q)", msgID, ch, active, slots[0].MessageID)
	}

	// Simulate `$CLOWDER_BIN handoff cat2 "审计 S21"` hitting the successor while cat1 is draining in predecessor.
	hRes, err := engNew.QueueHandoff(context.Background(), QueueHandoffInput{
		TopicID:     tp.ID,
		FromAgentID: cat1.ID,
		Targets:     []string{cat2.ID},
		Goal:        "审计 S21",
	})
	if err != nil {
		t.Fatalf("QueueHandoff via successor bridge failed: %v", err)
	}
	if hRes.Action.Action != "handoff" || len(hRes.Action.Targets) != 1 || hRes.Action.Targets[0] != cat2.ID {
		t.Fatalf("unexpected QueueHandoff result: %+v", hRes)
	}

	// Release cat1 in predecessor -> predecessor delegates handoff to successor -> cat2 runs on engNew.
	close(cat1Release)
	engOld.Wait()

	select {
	case <-cat2Done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for delegated handoff target cat2 to run on successor")
	}
	engNew.Wait()
	time.Sleep(60 * time.Millisecond)
	bs.Close()

	// Negative case: a draining cross-topic DM slot must still reject QueueHandoff across the bridge
	// and must report ChannelDM via ActiveTurnInfo (with ActiveMessageID returning "").
	originTP, err := stOld.CreateTopic(context.Background(), store.Topic{Title: "Cross-Topic DM Origin"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dmStarted := make(chan struct{})
	dmRelease := make(chan struct{})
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
		FromAgentID: cat2.ID,
		ToAgentID:   cat1.ID,
		Content:     "quick cross-topic dm check",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DM turn to start")
	}

	bsDM, err := handoff.StartBridgeServer(filepath.Join(sockDir, "bdm"), engOld.NewDrainBridgeHandler())
	if err != nil {
		t.Fatal(err)
	}
	engOld.EnterDrainMode(bsDM)
	dmSlots := engOld.ActiveSlots()
	if len(dmSlots) != 1 || dmSlots[0].Channel != string(store.ChannelDM) {
		t.Fatalf("expected draining DM slot, got %+v", dmSlots)
	}
	engNew.AttachUpstreams(ctxNew, []handoff.UpstreamBridge{{BridgeSock: bsDM.SockPath(), ActiveSlots: dmSlots}})

	dmMsgID, dmCh, dmActive := engNew.ActiveTurnInfo(tp.ID, cat1.ID)
	if !dmActive || dmCh != store.ChannelDM || dmMsgID == "" {
		t.Fatalf("expected remote DM ActiveTurnInfo, got msgID=%q ch=%q active=%v", dmMsgID, dmCh, dmActive)
	}
	if pubID := engNew.ActiveMessageID(tp.ID, cat1.ID); pubID != "" {
		t.Fatalf("expected ActiveMessageID to return empty for remote DM turn, got %q", pubID)
	}
	if _, err := engNew.QueueHandoff(context.Background(), QueueHandoffInput{
		TopicID:     tp.ID,
		FromAgentID: cat1.ID,
		Targets:     []string{cat2.ID},
		Goal:        "should fail",
	}); err == nil || !strings.Contains(err.Error(), "私聊") {
		t.Fatalf("expected remote DM QueueHandoff to be rejected with DM error, got %v", err)
	}
	close(dmRelease)
	engOld.Wait()
	time.Sleep(60 * time.Millisecond)
	bsDM.Close()
}

func TestEngineCancelForDrainTimeoutSurfacesNeedsReplyAndPreservesState(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	started := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-long-1"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "running long experiment..."})
		close(started)
		<-ctx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := New(st, reg)

	ag, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "cat1", Name: "Cat1", DisplayName: "斑斑", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ag2, err := st.CreateAgent(context.Background(), store.Agent{
		ID: "cat2", Name: "Cat2", DisplayName: "砚砚", Adapter: "mock", Available: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(context.Background(), store.Topic{
		Title:             "Long Research",
		PreferredAgentIDs: []string{ag.ID, ag2.ID},
		EndlessMode:       true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID: tp.ID,
		Content: "@cat1 run s21",
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for turn to start")
	}

	// Queue a follow-up human message to confirm drain-timeout cancel does not drop persisted queues.
	if _, err := eng.PostUserMessage(context.Background(), PostInput{
		TopicID:  tp.ID,
		Content:  "@cat1 follow-up queued item",
		Delivery: DeliveryQueue,
	}); err != nil {
		t.Fatalf("queue follow-up: %v", err)
	}

	eng.CancelForDrainTimeout(tp.ID, ag.ID, 4*time.Hour)
	eng.Wait()

	msgs, err := st.ListMessages(context.Background(), tp.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	var interruptedMsg *store.Message
	for i := range msgs {
		if msgs[i].AgentID == ag.ID && msgs[i].Channel == store.ChannelPublic {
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

	tpAfter, err := st.GetTopic(context.Background(), tp.ID)
	if err != nil {
		t.Fatal(err)
	}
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
	tpDM, err := st.CreateTopic(context.Background(), store.Topic{
		Title:             "DM Drain Timeout",
		PreferredAgentIDs: []string{ag.ID, ag2.ID},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dmStarted := make(chan struct{})
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "sess-dm-1"})
		close(dmStarted)
		<-ctx.Done()
		emit(runtime.Event{Kind: runtime.EventError, Err: "已取消执行"})
	}
	if _, err := eng.SendPeerDM(context.Background(), PeerDMInput{
		TopicID:     tpDM.ID,
		FromAgentID: ag2.ID,
		ToAgentID:   ag.ID,
		Content:     "background ping",
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DM turn to start")
	}
	eng.CancelForDrainTimeout(tpDM.ID, ag.ID, 30*time.Minute)
	eng.Wait()

	tpDMAfter, err := st.GetTopic(context.Background(), tpDM.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tpDMAfter.Status == store.TopicNeedsReply {
		t.Fatalf("quiet DM drain timeout should not mark idle topic needs_reply: %+v", tpDMAfter)
	}
}
