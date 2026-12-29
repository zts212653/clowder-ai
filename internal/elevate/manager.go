package elevate

import (
	"context"
	"errors"
	"io"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
)

// LaunchOptions configures how the platform launcher spawns one elevated helper.
type LaunchOptions struct {
	SingleShot  bool
	MaxLifetime time.Duration
}

// LaunchedHelper represents a newly spawned elevated helper connection.
type LaunchedHelper struct {
	Conn          io.ReadWriteCloser
	ExpectedToken string
	Cleanup       func()
}

// Launcher abstracts OS-specific UAC process creation and pipe handshaking.
type Launcher interface {
	Supported() bool
	Launch(ctx context.Context, opts LaunchOptions) (*LaunchedHelper, error)
}

type topicSession struct {
	topicID      string
	grantedBy    string
	grantedAt    time.Time
	expiresAt    time.Time
	client       *helperClient
	timer        *time.Timer
	commandCount int
	inFlight     int
	expired      bool
}

type pendingLaunch struct {
	topicID string
	cancel  context.CancelFunc
}

// Manager coordinates Windows UAC one-shot executions and optional short-lived
// topic-scoped elevated sessions.
type Manager struct {
	launcher Launcher
	now      func() time.Time
	onChange func(topicID string)

	mu              sync.Mutex
	closed          bool
	topicGen        map[string]uint64
	sessions        map[string]*topicSession
	pendingLaunches map[*pendingLaunch]struct{}
	oneShotClients  map[*helperClient]string
}

// NewManager creates an elevation manager backed by the current platform launcher.
func NewManager() *Manager {
	return NewManagerWithLauncher(defaultLauncher())
}

// NewManagerWithLauncher creates a manager with a custom launcher (primarily for tests).
func NewManagerWithLauncher(l Launcher) *Manager {
	return &Manager{
		launcher:        l,
		now:             func() time.Time { return time.Now().UTC() },
		topicGen:        make(map[string]uint64),
		sessions:        make(map[string]*topicSession),
		pendingLaunches: make(map[*pendingLaunch]struct{}),
		oneShotClients:  make(map[*helperClient]string),
	}
}

// SetOnSessionChange registers a callback fired whenever a topic's elevated
// session is granted, updated, expired, or revoked.
func (m *Manager) SetOnSessionChange(fn func(topicID string)) {
	m.mu.Lock()
	m.onChange = fn
	m.mu.Unlock()
}

func (m *Manager) notify(topicID string) {
	m.mu.Lock()
	fn := m.onChange
	m.mu.Unlock()
	if fn != nil {
		fn(topicID)
	}
}

// Supported reports whether elevation is available on the current platform/launcher.
func (m *Manager) Supported() bool {
	return m != nil && m.launcher != nil && m.launcher.Supported()
}

func (m *Manager) spawnClient(ctx context.Context, topicID string, opts LaunchOptions) (*helperClient, uint64, error) {
	if !m.Supported() {
		return nil, 0, ErrUnsupported
	}
	launchCtx, cancel := context.WithCancel(ctx)
	pending := &pendingLaunch{topicID: topicID, cancel: cancel}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		cancel()
		return nil, 0, ErrSessionExpired
	}
	gen := m.topicGen[topicID]
	m.pendingLaunches[pending] = struct{}{}
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.pendingLaunches, pending)
		m.mu.Unlock()
		cancel()
	}()

	launched, err := m.launcher.Launch(launchCtx, opts)
	if err != nil {
		if m.isTopicRevokedOrClosed(topicID, gen) {
			return nil, 0, ErrSessionExpired
		}
		return nil, 0, err
	}
	client, _, err := dialHelperClient(launchCtx, launched.Conn, launched.ExpectedToken, launched.Cleanup)
	if err != nil {
		if m.isTopicRevokedOrClosed(topicID, gen) {
			return nil, 0, ErrSessionExpired
		}
		return nil, 0, err
	}
	if m.isTopicRevokedOrClosed(topicID, gen) {
		_ = client.Close()
		return nil, 0, ErrSessionExpired
	}
	return client, gen, nil
}

func (m *Manager) isTopicRevokedOrClosed(topicID string, gen uint64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed || m.topicGen[topicID] != gen
}

func (m *Manager) checkSessionEligible(sess *topicSession) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || sess.expired || !sess.client.Alive() || !m.now().Before(sess.expiresAt) {
		return ErrSessionExpired
	}
	return nil
}

// RunOnce executes a single command. If the topic already holds an active elevated
// session, it reuses that session without popping another UAC prompt; otherwise it
// launches a single-shot UAC helper that terminates immediately after the command.
// If an already-started command is interrupted by Revoke/Close, it is never retried.
func (m *Manager) RunOnce(ctx context.Context, topicID string, req ExecRequest) (RunOutcome, error) {
	norm, err := NormalizeRequest(req)
	if err != nil {
		return RunOutcome{}, err
	}
	if !m.Supported() {
		return RunOutcome{}, ErrUnsupported
	}

	tid := strings.TrimSpace(topicID)
	if tid != "" {
		if outcome, used, err := m.TryRunInSession(ctx, tid, norm); used {
			return outcome, err
		}
	}

	client, gen, err := m.spawnClient(ctx, tid, LaunchOptions{
		SingleShot:  true,
		MaxLifetime: norm.Timeout + 60*time.Second,
	})
	if err != nil {
		return RunOutcome{}, err
	}

	m.mu.Lock()
	if m.closed || m.topicGen[tid] != gen {
		m.mu.Unlock()
		_ = client.Close()
		return RunOutcome{}, ErrSessionExpired
	}
	m.oneShotClients[client] = tid
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.oneShotClients, client)
		m.mu.Unlock()
		_ = client.Close()
	}()

	res, err := client.Exec(ctx, norm, func() error {
		if m.isTopicRevokedOrClosed(tid, gen) {
			return ErrSessionExpired
		}
		return nil
	})
	return RunOutcome{Result: res}, err
}

// RunOrGrant executes req with elevation and establishes (or refreshes) a topic-scoped
// short-lived elevated session for ttl (capped at MaxSessionTTL).
func (m *Manager) RunOrGrant(ctx context.Context, topicID, grantedBy string, ttl time.Duration, req ExecRequest) (RunOutcome, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return RunOutcome{}, errors.New("topicId 不能为空")
	}
	norm, err := NormalizeRequest(req)
	if err != nil {
		return RunOutcome{}, err
	}
	if !m.Supported() {
		return RunOutcome{}, ErrUnsupported
	}
	if ttl <= 0 {
		ttl = DefaultSessionTTL
	}
	if ttl > MaxSessionTTL {
		ttl = MaxSessionTTL
	}
	if strings.TrimSpace(grantedBy) == "" {
		grantedBy = "用户"
	}

	// If an active session already exists for this topic, extend its TTL and reuse it.
	// Never retry on a fresh helper if an already-started run is revoked/canceled.
	if sess := m.acquireSession(topicID, &ttl); sess != nil {
		m.notify(topicID)
		res, runErr := sess.client.Exec(ctx, norm, func() error {
			return m.checkSessionEligible(sess)
		})
		countCmd := runErr == nil || (!errors.Is(runErr, ErrSessionExpired) && !errors.Is(runErr, ErrCanceled))
		info := m.finishSessionExec(sess, countCmd)
		m.notify(topicID)
		return RunOutcome{
			Result:         res,
			SessionGranted: info != nil,
			SessionReused:  true,
			Session:        info,
		}, runErr
	}

	client, gen, err := m.spawnClient(ctx, topicID, LaunchOptions{
		SingleShot:  false,
		MaxLifetime: ttl + MaxCommandTimeout,
	})
	if err != nil {
		return RunOutcome{}, err
	}

	now := m.now()
	sess := &topicSession{
		topicID:   topicID,
		grantedBy: grantedBy,
		grantedAt: now,
		expiresAt: now.Add(ttl),
		client:    client,
		inFlight:  1,
	}

	m.mu.Lock()
	if m.closed || m.topicGen[topicID] != gen {
		m.mu.Unlock()
		_ = client.Close()
		return RunOutcome{}, ErrSessionExpired
	}
	old := m.sessions[topicID]
	m.sessions[topicID] = sess
	sess.timer = time.AfterFunc(ttl, func() { m.handleSessionExpiry(topicID, sess) })
	m.mu.Unlock()

	if old != nil {
		old.stopAndClose()
	}

	// Notify immediately upon grant so the UI renders the live countdown + revoke control
	// while the first command is still executing.
	m.notify(topicID)

	res, runErr := client.Exec(ctx, norm, func() error {
		return m.checkSessionEligible(sess)
	})
	// If the initial grant request itself was canceled or aborted before finishing,
	// do not leave an orphaned 5-minute elevated session active.
	aborted := ctx.Err() != nil || errors.Is(runErr, ErrCanceled) || errors.Is(runErr, ErrSessionExpired)
	if aborted {
		m.mu.Lock()
		sess.expired = true
		m.mu.Unlock()
	}
	info := m.finishSessionExec(sess, !aborted)
	m.notify(topicID)
	return RunOutcome{
		Result:         res,
		SessionGranted: !aborted && info != nil,
		Session:        info,
	}, runErr
}

// TryRunInSession runs req immediately if topicID currently has a live, non-expired
// elevated session. Returns used=false ONLY when no live session existed before starting.
// Once a live session is acquired, revoke/expiry/cancel returns used=true with a non-nil
// error so callers never silently retry or re-propose a canceled command.
func (m *Manager) TryRunInSession(ctx context.Context, topicID string, req ExecRequest) (RunOutcome, bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" || !m.Supported() {
		return RunOutcome{}, false, nil
	}
	norm, err := NormalizeRequest(req)
	if err != nil {
		return RunOutcome{}, true, err
	}

	sess := m.acquireSession(topicID, nil)
	if sess == nil {
		return RunOutcome{}, false, nil
	}

	res, runErr := sess.client.Exec(ctx, norm, func() error {
		return m.checkSessionEligible(sess)
	})
	countCmd := runErr == nil || (!errors.Is(runErr, ErrSessionExpired) && !errors.Is(runErr, ErrCanceled))
	info := m.finishSessionExec(sess, countCmd)
	if errors.Is(runErr, ErrSessionExpired) {
		m.dropDeadSession(topicID, sess)
		return RunOutcome{Result: res, SessionReused: true, Session: info}, true, runErr
	}
	m.notify(topicID)
	return RunOutcome{
		Result:        res,
		SessionReused: true,
		Session:       info,
	}, true, runErr
}

func (m *Manager) acquireSession(topicID string, extendTTL *time.Duration) *topicSession {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil
	}
	sess := m.sessions[topicID]
	if sess == nil || sess.expired || !sess.client.Alive() || !m.now().Before(sess.expiresAt) {
		if sess != nil && sess.inFlight == 0 {
			delete(m.sessions, topicID)
			go sess.stopAndClose()
		}
		return nil
	}
	if extendTTL != nil && *extendTTL > 0 {
		newExp := m.now().Add(*extendTTL)
		if newExp.After(sess.expiresAt) {
			sess.expiresAt = newExp
			if sess.timer != nil {
				sess.timer.Reset(*extendTTL)
			}
		}
	}
	sess.inFlight++
	return sess
}

func (m *Manager) finishSessionExec(sess *topicSession, countCommand bool) *SessionInfo {
	m.mu.Lock()
	sess.inFlight--
	if countCommand {
		sess.commandCount++
	}
	shouldClose := (sess.expired || !m.now().Before(sess.expiresAt) || !sess.client.Alive() || m.closed) && sess.inFlight == 0
	var info *SessionInfo
	if shouldClose {
		if m.sessions[sess.topicID] == sess {
			delete(m.sessions, sess.topicID)
		}
	} else if !sess.expired && m.now().Before(sess.expiresAt) && sess.client.Alive() && !m.closed {
		snap := m.snapshotLocked(sess)
		info = &snap
	}
	m.mu.Unlock()
	if shouldClose {
		sess.stopAndClose()
	}
	return info
}

func (m *Manager) dropDeadSession(topicID string, sess *topicSession) {
	m.mu.Lock()
	removed := false
	if m.sessions[topicID] == sess {
		delete(m.sessions, topicID)
		removed = true
	}
	m.mu.Unlock()
	sess.stopAndClose()
	if removed {
		m.notify(topicID)
	}
}

func (m *Manager) handleSessionExpiry(topicID string, sess *topicSession) {
	m.mu.Lock()
	if m.sessions[topicID] != sess {
		m.mu.Unlock()
		return
	}
	sess.expired = true
	if sess.inFlight > 0 {
		// Let the already-running command finish cleanly; queued callers see sess.expired=true
		// in checkSessionEligible and refuse to start; finishSessionExec closes the helper.
		m.mu.Unlock()
		m.notify(topicID)
		return
	}
	delete(m.sessions, topicID)
	m.mu.Unlock()
	sess.stopAndClose()
	m.notify(topicID)
}

func (s *topicSession) stopAndClose() {
	if s.timer != nil {
		s.timer.Stop()
	}
	if s.client != nil {
		_ = s.client.Close()
	}
}

func (m *Manager) snapshotLocked(s *topicSession) SessionInfo {
	rem := int(math.Ceil(s.expiresAt.Sub(m.now()).Seconds()))
	if rem < 0 {
		rem = 0
	}
	return SessionInfo{
		TopicID:      s.topicID,
		GrantedBy:    s.grantedBy,
		GrantedAt:    s.grantedAt,
		ExpiresAt:    s.expiresAt,
		RemainingSec: rem,
		CommandCount: s.commandCount,
	}
}

// SessionForTopic returns the active session snapshot for topicID, if any.
func (m *Manager) SessionForTopic(topicID string) (SessionInfo, bool) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return SessionInfo{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	sess := m.sessions[topicID]
	if sess == nil || sess.expired || !sess.client.Alive() || !m.now().Before(sess.expiresAt) {
		return SessionInfo{}, false
	}
	return m.snapshotLocked(sess), true
}

// ListSessions returns snapshots of all currently active elevated sessions.
func (m *Manager) ListSessions() []SessionInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	out := make([]SessionInfo, 0, len(m.sessions))
	for _, s := range m.sessions {
		if s.expired || !s.client.Alive() || !now.Before(s.expiresAt) {
			continue
		}
		out = append(out, m.snapshotLocked(s))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TopicID < out[j].TopicID })
	return out
}

type detachedResources struct {
	sessions []*topicSession
	cancels  []context.CancelFunc
	oneShots []*helperClient
}

// detachLocked removes and collects active/pending elevation resources for a single
// topicID (or all topics when topicID == ""). Caller must hold m.mu.
func (m *Manager) detachLocked(topicID string, markClosed bool) detachedResources {
	var out detachedResources
	if markClosed {
		m.closed = true
	}
	if topicID != "" {
		m.topicGen[topicID]++
		if sess := m.sessions[topicID]; sess != nil {
			sess.expired = true
			out.sessions = append(out.sessions, sess)
			delete(m.sessions, topicID)
		}
	} else {
		for id, sess := range m.sessions {
			m.topicGen[id]++
			sess.expired = true
			out.sessions = append(out.sessions, sess)
			delete(m.sessions, id)
		}
	}
	for p := range m.pendingLaunches {
		if topicID == "" || p.topicID == topicID {
			if topicID == "" {
				m.topicGen[p.topicID]++
			}
			out.cancels = append(out.cancels, p.cancel)
		}
	}
	for c, tid := range m.oneShotClients {
		if topicID == "" || tid == topicID {
			if topicID == "" {
				m.topicGen[tid]++
			}
			out.oneShots = append(out.oneShots, c)
		}
	}
	return out
}

func (d detachedResources) total() int {
	return len(d.sessions) + len(d.cancels) + len(d.oneShots)
}

func (d detachedResources) closeAll() {
	for _, cancel := range d.cancels {
		cancel()
	}
	for _, c := range d.oneShots {
		_ = c.Close()
	}
	for _, sess := range d.sessions {
		sess.stopAndClose()
	}
}

// RevokeTopic immediately terminates any active elevated session, pending launch,
// or in-flight one-shot helper for topicID. Returns true if anything was revoked.
func (m *Manager) RevokeTopic(topicID string) bool {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return false
	}
	m.mu.Lock()
	detached := m.detachLocked(topicID, false)
	m.mu.Unlock()
	detached.closeAll()
	if detached.total() > 0 {
		m.notify(topicID)
		return true
	}
	return false
}

// RevokeAll terminates every active elevated session, pending launch, and one-shot helper.
func (m *Manager) RevokeAll() int {
	m.mu.Lock()
	detached := m.detachLocked("", false)
	m.mu.Unlock()
	detached.closeAll()
	for _, sess := range detached.sessions {
		m.notify(sess.topicID)
	}
	return detached.total()
}

// Close stops all active/pending elevated helpers and prevents any future launches.
func (m *Manager) Close() {
	m.mu.Lock()
	detached := m.detachLocked("", true)
	m.mu.Unlock()
	detached.closeAll()
}
