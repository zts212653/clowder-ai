package term

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// Subscriber receives live PTY output chunks and exit notification for one WS client.
type Subscriber struct {
	Data chan []byte
	Done chan struct{}
}

// Session represents a single interactive PTY shell managed in memory.
type Session struct {
	id        string
	cwd       string
	shell     string
	createdAt time.Time
	proc      ptyProcess
	ring      *ringBuffer

	mu       sync.RWMutex
	cols     int
	rows     int
	alive    bool
	exitCode *int
	closed   bool
	subs     map[*Subscriber]struct{}
	doneCh   chan struct{}
}

// Info returns a thread-safe snapshot of the session metadata.
func (s *Session) Info() SessionInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var code *int
	if s.exitCode != nil {
		v := *s.exitCode
		code = &v
	}
	return SessionInfo{
		ID:        s.id,
		Cwd:       s.cwd,
		Shell:     s.shell,
		Cols:      s.cols,
		Rows:      s.rows,
		Alive:     s.alive,
		ExitCode:  code,
		CreatedAt: s.createdAt,
	}
}

// Write sends raw input bytes to the PTY.
func (s *Session) Write(p []byte) error {
	s.mu.RLock()
	alive := s.alive && !s.closed
	s.mu.RUnlock()
	if !alive {
		return ErrSessionClosed
	}
	_, err := s.proc.Write(p)
	return err
}

// Resize updates the PTY window dimensions.
func (s *Session) Resize(cols, rows int) error {
	cols, rows = clampDimensions(cols, rows)
	s.mu.Lock()
	if !s.alive || s.closed {
		s.mu.Unlock()
		return nil
	}
	s.cols = cols
	s.rows = rows
	s.mu.Unlock()
	return s.proc.Resize(cols, rows)
}

// Clear clears the replay scrollback ring buffer.
func (s *Session) Clear() {
	s.ring.Clear()
}

// Subscribe attaches a live reader and atomically snapshots existing scrollback history.
func (s *Session) Subscribe() (*Subscriber, []byte, SessionInfo) {
	sub := &Subscriber{
		Data: make(chan []byte, 64),
		Done: make(chan struct{}),
	}
	s.mu.Lock()
	history := s.ring.Bytes()
	info := s.infoLocked()
	if s.alive && !s.closed {
		s.subs[sub] = struct{}{}
	} else {
		close(sub.Done)
	}
	s.mu.Unlock()
	return sub, history, info
}

// Unsubscribe detaches a client subscriber.
func (s *Session) Unsubscribe(sub *Subscriber) {
	s.mu.Lock()
	delete(s.subs, sub)
	s.mu.Unlock()
}

func (s *Session) infoLocked() SessionInfo {
	var code *int
	if s.exitCode != nil {
		v := *s.exitCode
		code = &v
	}
	return SessionInfo{
		ID:        s.id,
		Cwd:       s.cwd,
		Shell:     s.shell,
		Cols:      s.cols,
		Rows:      s.rows,
		Alive:     s.alive,
		ExitCode:  code,
		CreatedAt: s.createdAt,
	}
}

func (s *Session) readLoop() {
	defer close(s.doneCh)
	buf := make([]byte, 8192)
	for {
		n, err := s.proc.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			s.ring.Write(chunk)
			s.broadcast(chunk)
		}
		if err != nil {
			break
		}
	}
	code, _ := s.proc.Wait()
	s.mu.Lock()
	s.alive = false
	s.exitCode = &code
	for sub := range s.subs {
		close(sub.Done)
		delete(s.subs, sub)
	}
	s.mu.Unlock()
}

func (s *Session) broadcast(chunk []byte) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for sub := range s.subs {
		select {
		case sub.Data <- chunk:
		default:
			// Drop oldest chunk for slow client rather than blocking PTY drain.
			select {
			case <-sub.Data:
			default:
			}
			select {
			case sub.Data <- chunk:
			default:
			}
		}
	}
}

func (s *Session) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	_ = s.proc.Close()
	<-s.doneCh
}

// Manager owns in-memory terminal sessions for the server process.
type Manager struct {
	mu       sync.RWMutex
	sessions map[string]*Session
	closed   bool
}

func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session)}
}

func resolveWorkingDir(raw string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned != "" && !procutil.IsUNCOrDevicePath(cleaned) {
		if st, err := os.Stat(cleaned); err == nil {
			if st.IsDir() {
				return filepath.Clean(cleaned)
			}
			return filepath.Dir(filepath.Clean(cleaned))
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Clean(home)
	}
	if wd, err := os.Getwd(); err == nil && wd != "" {
		return wd
	}
	return "."
}

func (m *Manager) Create(req CreateRequest) (SessionInfo, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return SessionInfo{}, ErrSessionClosed
	}
	m.pruneExitedLocked()
	if len(m.sessions) >= maxSessions {
		m.mu.Unlock()
		return SessionInfo{}, ErrTooManySessions
	}
	m.mu.Unlock()

	cols, rows := clampDimensions(req.Cols, req.Rows)
	cwd := resolveWorkingDir(req.Cwd)
	proc, shellName, err := startPTY(cwd, cols, rows)
	if err != nil {
		return SessionInfo{}, err
	}

	sess := &Session{
		id:        "term_" + uuid.NewString()[:12],
		cwd:       cwd,
		shell:     shellName,
		createdAt: time.Now(),
		proc:      proc,
		ring:      newRingBuffer(ringBufCap),
		cols:      cols,
		rows:      rows,
		alive:     true,
		subs:      make(map[*Subscriber]struct{}),
		doneCh:    make(chan struct{}),
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = proc.Close()
		return SessionInfo{}, ErrSessionClosed
	}
	m.sessions[sess.id] = sess
	m.mu.Unlock()

	go sess.readLoop()
	return sess.Info(), nil
}

func (m *Manager) pruneExitedLocked() {
	if len(m.sessions) < maxSessions {
		return
	}
	for id, s := range m.sessions {
		if !s.Info().Alive {
			delete(m.sessions, id)
		}
	}
}

func (m *Manager) Get(id string) (*Session, bool) {
	m.mu.RLock()
	s, ok := m.sessions[id]
	m.mu.RUnlock()
	return s, ok
}

func (m *Manager) List() []SessionInfo {
	m.mu.RLock()
	out := make([]SessionInfo, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, s.Info())
	}
	m.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out
}

func (m *Manager) Delete(id string) bool {
	m.mu.Lock()
	s, ok := m.sessions[id]
	if ok {
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	if ok {
		s.close()
	}
	return ok
}

func (m *Manager) Clear(id string) bool {
	s, ok := m.Get(id)
	if !ok {
		return false
	}
	s.Clear()
	return true
}

func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	all := make([]*Session, 0, len(m.sessions))
	for id, s := range m.sessions {
		all = append(all, s)
		delete(m.sessions, id)
	}
	m.mu.Unlock()

	for _, s := range all {
		s.close()
	}
}
