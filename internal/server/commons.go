package server

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const commonsWatchDebounce = 250 * time.Millisecond

func (s *Server) commonsDataPath() string {
	s.commonsState.mu.Lock()
	p := s.commonsState.pathOverride
	s.commonsState.mu.Unlock()
	if p != "" {
		return p
	}
	if s.engine != nil {
		return s.engine.DataPath()
	}
	return ""
}

// SetCommonsDataPath overrides the instance database path used by the read-only
// commons API and watcher (primarily useful in tests).
func (s *Server) SetCommonsDataPath(dataPath string) {
	s.commonsState.mu.Lock()
	s.commonsState.pathOverride = strings.TrimSpace(dataPath)
	old := s.commonsState.watcher
	s.commonsState.watcher = nil
	s.commonsState.mu.Unlock()

	if old != nil {
		_ = old.Close()
	}
	s.ensureCommonsWatcher()
}

func (s *Server) ensureCommonsWatcher() {
	dataPath := s.commonsDataPath()
	if dataPath == "" || s.engine == nil {
		return
	}
	s.commonsState.mu.Lock()
	defer s.commonsState.mu.Unlock()
	if s.commonsState.watcher != nil {
		return
	}
	debounce := s.commonsState.debounce
	if debounce <= 0 {
		debounce = commonsWatchDebounce
	}
	w := newCommonsWatcher(dataPath, debounce, func(ev engine.SSEEvent) {
		s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	})
	s.commonsState.watcher = w
}

func (s *Server) handleCommonsOverview(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	overview, err := store.ReadCommonsOverview(r.Context(), s.commonsDataPath())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, overview)
}

func (s *Server) handleCommonsTableRows(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	tableName := r.PathValue("name")
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	offset, _ := strconv.Atoi(q.Get("offset"))

	page, err := store.ReadCommonsTableRows(r.Context(), s.commonsDataPath(), tableName, store.CommonsRowsOptions{
		Query:   q.Get("q"),
		SortCol: q.Get("sort"),
		SortDir: q.Get("dir"),
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "table not found")
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Server) handleCommonsTableRow(w http.ResponseWriter, r *http.Request) {
	s.ensureCommonsWatcher()
	tableName := r.PathValue("name")
	rowIDStr := strings.TrimSpace(r.URL.Query().Get("rowid"))
	rowID, err := strconv.ParseInt(rowIDStr, 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("invalid rowid"))
		return
	}

	detail, err := store.ReadCommonsTableRow(r.Context(), s.commonsDataPath(), tableName, rowID)
	if err != nil {
		writeErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "row not found")
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

// commonsWatcher watches <dataPath>.commons (and its parent before lazy creation)
// and emits debounced commons_changed SSE events whenever workspace.db or its WAL changes.
type commonsWatcher struct {
	commonsDir string
	parentDir  string
	debounce   time.Duration
	publish    func(ev engine.SSEEvent)

	watcher *fsnotify.Watcher

	mu             sync.Mutex
	watchingCommon bool
	closed         bool
	stopCh         chan struct{}
	doneCh         chan struct{}
}

func resolveWatchPath(p string) string {
	clean := filepath.Clean(p)
	if resolved, err := procutil.EvalPath(clean); err == nil {
		return filepath.Clean(resolved)
	}
	// If leaf does not exist yet (e.g. .commons before first write), resolve parent.
	parent := filepath.Dir(clean)
	if resolvedParent, err := procutil.EvalPath(parent); err == nil {
		return filepath.Join(filepath.Clean(resolvedParent), filepath.Base(clean))
	}
	return clean
}

func newCommonsWatcher(dataPath string, debounce time.Duration, publish func(ev engine.SSEEvent)) *commonsWatcher {
	if debounce <= 0 {
		debounce = commonsWatchDebounce
	}
	dir, _, err := store.CommonsFilePath(dataPath)
	if err != nil || dir == "" {
		return nil
	}
	dir = resolveWatchPath(dir)
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return nil
	}
	cw := &commonsWatcher{
		commonsDir: dir,
		parentDir:  filepath.Dir(dir),
		debounce:   debounce,
		publish:    publish,
		watcher:    w,
		stopCh:     make(chan struct{}),
		doneCh:     make(chan struct{}),
	}
	_ = w.Add(cw.parentDir)
	cw.attachCommonsDir()
	initialState := readCommonsFileState(cw.commonsDir)
	go cw.loop(initialState)
	return cw
}

func (cw *commonsWatcher) reattachCommonsDir() {
	info, err := os.Stat(cw.commonsDir)
	if err != nil || !info.IsDir() {
		cw.detachCommonsDir()
		return
	}
	cw.detachCommonsDir()
	cw.attachCommonsDir()
}

func (cw *commonsWatcher) attachCommonsDir() {
	info, err := os.Stat(cw.commonsDir)
	if err != nil || !info.IsDir() {
		return
	}
	cw.mu.Lock()
	already := cw.watchingCommon
	cw.mu.Unlock()
	if already {
		return
	}
	if err := cw.watcher.Add(cw.commonsDir); err == nil {
		cw.mu.Lock()
		cw.watchingCommon = true
		cw.mu.Unlock()
	}
}

func (cw *commonsWatcher) detachCommonsDir() {
	cw.mu.Lock()
	was := cw.watchingCommon
	cw.watchingCommon = false
	cw.mu.Unlock()
	if was {
		_ = cw.watcher.Remove(cw.commonsDir)
		// On kqueue (macOS/BSD), Remove(dir) walks the directory on disk to unwatch
		// child files; if dir was already removed or renamed away, orphaned child-path
		// watches would otherwise block re-watching recreated files at the same path.
		for _, base := range []string{"workspace.db", "workspace.db-wal", "workspace.db-shm", "workspace.db-journal"} {
			_ = cw.watcher.Remove(filepath.Join(cw.commonsDir, base))
		}
	}
}

type commonsFileState struct {
	dbExists       bool
	dbSize         int64
	dbModUnixNano  int64
	dbChangeSeq    [4]byte
	walSize        int64
	walModUnixNano int64
}

func readCommonsFileState(commonsDir string) commonsFileState {
	var st commonsFileState
	dbPath := filepath.Join(commonsDir, "workspace.db")
	if info, err := os.Stat(dbPath); err == nil && !info.IsDir() {
		st.dbExists = true
		st.dbSize = info.Size()
		st.dbModUnixNano = info.ModTime().UnixNano()
		if f, err := os.Open(dbPath); err == nil {
			var hdr [28]byte
			if n, err := f.ReadAt(hdr[:], 0); err == nil || n == len(hdr) {
				copy(st.dbChangeSeq[:], hdr[24:28])
			}
			_ = f.Close()
		}
	}
	// Only treat non-empty WAL files as meaningful state: read-only SQLite
	// connections in WAL mode can create/remove an empty 0-byte -wal file.
	walPath := filepath.Join(commonsDir, "workspace.db-wal")
	if info, err := os.Stat(walPath); err == nil && !info.IsDir() && info.Size() > 0 {
		st.walSize = info.Size()
		st.walModUnixNano = info.ModTime().UnixNano()
	}
	return st
}

func isCommonsDBFile(name string) bool {
	base := filepath.Base(name)
	// Do not watch workspace.db-shm: read-only WAL readers touch -shm on open/close,
	// which would cause SSE commons_changed -> GET /commons/overview -> -shm loop forever.
	return base == "workspace.db" || base == "workspace.db-wal"
}

func (cw *commonsWatcher) loop(initialState commonsFileState) {
	defer close(cw.doneCh)
	defer cw.watcher.Close()

	lastState := initialState
	var timer *time.Timer
	var timerCh <-chan time.Time

	armDebounce := func() {
		if timer == nil {
			timer = time.NewTimer(cw.debounce)
			timerCh = timer.C
			return
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(cw.debounce)
		timerCh = timer.C
	}

	stopTimer := func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		}
		timerCh = nil
	}
	defer stopTimer()

	commonsBase := filepath.Base(cw.commonsDir)
	for {
		select {
		case <-cw.stopCh:
			return
		case ev, ok := <-cw.watcher.Events:
			if !ok {
				return
			}
			cleanName := filepath.Clean(ev.Name)
			base := filepath.Base(cleanName)
			sameCommonsBase := strings.EqualFold(base, commonsBase)
			// Fast-path skip unrelated sibling files (clowder.db, logs, temp files)
			// before resolving symlinks via procutil.SamePath.
			if !sameCommonsBase && !isCommonsDBFile(base) {
				continue
			}
			// Event in parentDir concerning the .commons directory itself
			if sameCommonsBase && procutil.SamePath(cleanName, cw.commonsDir) {
				if ev.Op&(fsnotify.Create|fsnotify.Rename) != 0 {
					cw.reattachCommonsDir()
					armDebounce()
				} else if ev.Op&fsnotify.Remove != 0 {
					cw.detachCommonsDir()
					armDebounce()
				}
				continue
			}
			// Event inside .commons directory: only trigger on workspace.db* files (skip daily snapshots)
			if isCommonsDBFile(base) && procutil.SamePath(filepath.Dir(cleanName), cw.commonsDir) {
				if ev.Op&(fsnotify.Write|fsnotify.Create|fsnotify.Rename|fsnotify.Remove) != 0 {
					armDebounce()
				}
			}
		case _, ok := <-cw.watcher.Errors:
			if !ok {
				return
			}
		case <-timerCh:
			timerCh = nil
			nextState := readCommonsFileState(cw.commonsDir)
			if nextState == lastState {
				continue
			}
			lastState = nextState
			if cw.publish != nil {
				cw.publish(engine.SSEEvent{
					Type: "commons_changed",
					Data: map[string]any{
						"updatedAt": time.Now().UTC().Format(time.RFC3339Nano),
					},
				})
			}
		}
	}
}

func (cw *commonsWatcher) Close() error {
	if cw == nil {
		return nil
	}
	cw.mu.Lock()
	if cw.closed {
		cw.mu.Unlock()
		return nil
	}
	cw.closed = true
	close(cw.stopCh)
	cw.mu.Unlock()
	<-cw.doneCh
	return nil
}
