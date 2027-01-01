package friends

import (
	"context"
	"sync"
	"time"
)

// bgGroup tracks cancellable background work for a manager lifecycle.
// Start/Close are serialized by the owner's lifeMu so Wait always completes before reopen.
type bgGroup struct {
	mu     sync.Mutex
	closed bool
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func (g *bgGroup) reopen() {
	g.mu.Lock()
	if g.closed {
		g.closed = false
		g.ctx = nil
		g.cancel = nil
	}
	g.mu.Unlock()
}

func (g *bgGroup) isClosed() bool {
	g.mu.Lock()
	c := g.closed
	g.mu.Unlock()
	return c
}

func (g *bgGroup) enter() (context.Context, func(), bool) {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return nil, nil, false
	}
	if g.ctx == nil {
		g.ctx, g.cancel = context.WithCancel(context.Background())
	}
	ctx := g.ctx
	g.wg.Add(1)
	g.mu.Unlock()
	return ctx, g.wg.Done, true
}

func (g *bgGroup) enterCtx(parent context.Context) (context.Context, func(), bool) {
	bgCtx, done, ok := g.enter()
	if !ok {
		return nil, nil, false
	}
	if parent == nil {
		return bgCtx, done, true
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(bgCtx, cancel)
	return ctx, func() {
		stop()
		cancel()
		done()
	}, true
}

func (g *bgGroup) goRun(fn func(context.Context)) bool {
	ctx, done, ok := g.enter()
	if !ok {
		return false
	}
	go func() {
		defer done()
		fn(ctx)
	}()
	return true
}

func (g *bgGroup) beginClose() {
	g.mu.Lock()
	g.closed = true
	cancel := g.cancel
	g.cancel = nil
	g.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (g *bgGroup) wait() {
	g.wg.Wait()
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (m *Manager) bindRelay() {
	if m.relayMgr != nil {
		m.relayMgr.SetPeerHandlers(m.handleRelayPacket, m.handleRelayPeerStatus)
		m.relayMgr.SetPeerMailboxHandler(m.triggerMailboxSync, m.handleRelayConnected)
		m.relayMgr.SetLANAddrsProvider(m.ensureLANReadyForPairing, m.localLANAddrs)
		m.relayMgr.SetNodesObserver(m.handleOwnedNodesChanged)
	}
}

// Start brings up the isolated LAN packet listener (if enabled) and subscribes peer status on the relay.
func (m *Manager) Start() {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.store.setClosed(false)
	m.bg.reopen()

	m.bindRelay()
	m.reconcileLANListener()
	m.reconcileRelayDemand()
	m.reconcileLocalRetryLoop()
}

// Close shuts down the LAN thin listener cleanly, detaches relay callbacks, blocks further
// disk writes, and waits for all background goroutines to exit (safe for hot handover).
func (m *Manager) Close() {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.bg.beginClose()
	m.mu.Lock()
	m.lanGen++
	srv := m.lanSrv
	m.lanSrv = nil
	m.lanPort = 0
	if m.localRetryStop != nil {
		close(m.localRetryStop)
		m.localRetryStop = nil
	}
	m.mu.Unlock()

	if m.relayMgr != nil {
		m.relayMgr.SetLANAddrsProvider(nil, nil)
		m.relayMgr.SetNodesObserver(nil)
		m.relayMgr.SetPeerHandlers(nil, nil)
		m.relayMgr.SetPeerMailboxHandler(nil, nil)
	}
	m.store.setClosed(true)
	if srv != nil {
		srv.Close()
	}
	m.bg.wait()
}

func (m *Manager) isClosed() bool {
	return m.bg.isClosed()
}

// Start registers relay WS push listeners and ensures relay stays connected when joined to any group.
func (m *GroupManager) Start() {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.bg.reopen()

	if m.relayMgr == nil {
		return
	}
	m.relayMgr.SetRoomEventHandler(m.handleRelayRoomEvent, m.handleRelayConnected)
	m.bg.goRun(func(ctx context.Context) {
		rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		m.reconcileRelayWatch(rctx)
	})
}

// Close detaches relay room callbacks, cancels timers and background syncs, and waits for exit.
func (m *GroupManager) Close() {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()

	m.bg.beginClose()
	m.mu.Lock()
	for groupID := range m.workingTimers {
		m.stopWorkingTimerLocked(groupID)
	}
	m.mu.Unlock()

	if m.relayMgr != nil {
		m.relayMgr.SetRoomEventHandler(nil, nil)
	}
	// Barrier against any in-flight saveFileRefs holding fileIndexMu before Close returns.
	m.fileIndexMu.Lock()
	m.fileIndexMu.Unlock()
	m.bg.wait()
}

func (m *GroupManager) handleRelayConnected() {
	bgCtx, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()
	ctx, cancel := context.WithTimeout(bgCtx, 20*time.Second)
	defer cancel()
	_ = m.SyncAll(ctx)
}

// HandlePeerOnlineChange updates transient online flags when relay reports peer_status changes.
func (m *GroupManager) HandlePeerOnlineChange(deviceID string, online bool) {
	bgCtx, done, ok := m.bg.enter()
	if !ok {
		return
	}
	defer done()
	if !online {
		m.clearWorkingForDevice(deviceID)
	}
	ctx, cancel := context.WithTimeout(bgCtx, 3*time.Second)
	defer cancel()
	if changed, err := m.store.UpdateCatGroupMemberOnline(ctx, deviceID, online); err == nil && changed {
		m.notifyUpdated(ctx)
	}
}
