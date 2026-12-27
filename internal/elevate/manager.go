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

// Manager coordinates Windows UAC one-shot executions and optional short-lived
// topic-scoped elevated sessions.
type Manager struct {
	launcher Launcher
	now      func() time.Time
	onChange func(topicID string)

	mu       sync.Mutex
	closed   bool
	sessions map[string]*topicSession
}

// NewManager creates an elevation manager backed by the current platform launcher.
func NewManager() *Manager {
	return NewManagerWithLauncher(defaultLauncher())
}

// NewManagerWithLauncher creates a manager with a custom launcher (primarily for tests).
func NewManagerWithLauncher(l Launcher) *Manager {
	return &Manager{
		launcher: l,
		now:      func() time.Time { return time.Now().UTC() },
		sessions: make(map[string]*topicSession),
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

func (m *Manager) spawnClient(ctx context.Context, opts LaunchOptions) (*helperClient, error) {
	if !m.Supported() {
		return nil, ErrUnsupported
	}
	launched, err := m.launcher.Launch(ctx, opts)
	if err != nil {
		return nil, err
	}
	client, _, err := dialHelperClient(ctx, launched.Conn, launched.ExpectedToken, launched.Cleanup)
	if err != nil {
		return nil, err
	}
	return client, nil
}

// RunOnce executes a single command. If the topic already holds an active elevated
// session, it reuses that session without popping another UAC prompt; otherwise it
// launches a single-shot UAC helper that terminates immediately after the command.
func (m *Manager) RunOnce(ctx context.Context, topicID string, req ExecRequest) (RunOutcome, error) {
	norm, err := NormalizeRequest(req)
	if err != nil {
		return RunOutcome{}, err
	}
	if !m.Supported() {
		return RunOutcome{}, ErrUnsupported
	}

	// Reuse existing active topic session if available so users don't get a redundant UAC.
	if tid := strings.TrimSpace(topicID); tid != "" {
		if outcome, ok, err := m.TryRunInSession(ctx, tid, norm); ok {
			return outcome, err
		}
	}

	client, err := m.spawnClient(ctx, LaunchOptions{
		SingleShot:  true,
		MaxLifetime: norm.Timeout + 60*time.Second,
	})
	if err != nil {
		return RunOutcome{}, err
	}
	defer client.Close()

	res, err := client.Exec(ctx, norm)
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
	if sess := m.acquireSession(topicID, &ttl); sess != nil {
		res, runErr := sess.client.Exec(ctx, norm)
		info := m.finishSessionExec(sess, runErr == nil || !errors.Is(runErr, ErrSessionExpired))
		if !errors.Is(runErr, ErrSessionExpired) {
			return RunOutcome{
				Result:         res,
				SessionGranted: true,
				SessionReused:  true,
				Session:        info,
			}, runErr
		}
	}

	client, err := m.spawnClient(ctx, LaunchOptions{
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
	if m.closed {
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

	res, runErr := client.Exec(ctx, norm)
	info := m.finishSessionExec(sess, true)
	m.notify(topicID)
	return RunOutcome{
		Result:         res,
		SessionGranted: true,
		Session:        info,
	}, runErr
}

// TryRunInSession runs req immediately if topicID currently has a live, non-expired
// elevated session. Returns ok=false when no active session exists.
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

	res, runErr := sess.client.Exec(ctx, norm)
	if errors.Is(runErr, ErrSessionExpired) {
		m.finishSessionExec(sess, false)
		m.dropDeadSession(topicID, sess)
		return RunOutcome{}, false, nil
	}
	info := m.finishSessionExec(sess, true)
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
	} else {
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
		// Let the already-running command finish cleanly; finishSessionExec will close the helper.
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

// RevokeTopic immediately terminates any active elevated session (and in-flight
// command) for topicID. Returns true if a session was revoked.
func (m *Manager) RevokeTopic(topicID string) bool {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return false
	}
	m.mu.Lock()
	sess := m.sessions[topicID]
	if sess != nil {
		sess.expired = true
		delete(m.sessions, topicID)
	}
	m.mu.Unlock()
	if sess == nil {
		return false
	}
	sess.stopAndClose()
	m.notify(topicID)
	return true
}

// RevokeAll terminates every active elevated session immediately.
func (m *Manager) RevokeAll() int {
	m.mu.Lock()
	list := make([]*topicSession, 0, len(m.sessions))
	for id, sess := range m.sessions {
		sess.expired = true
		list = append(list, sess)
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	for _, sess := range list {
		sess.stopAndClose()
		m.notify(sess.topicID)
	}
	return len(list)
}

// Close stops all active elevated helpers and prevents new sessions from being granted.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	list := make([]*topicSession, 0, len(m.sessions))
	for id, sess := range m.sessions {
		sess.expired = true
		list = append(list, sess)
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	for _, sess := range list {
		sess.stopAndClose()
	}
}
