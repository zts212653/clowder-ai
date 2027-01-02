package commons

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
	"github.com/meow-club/clowder-ai-air/internal/server/httpx"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const defaultWatchDebounce = 250 * time.Millisecond

// Handler serves the read-only shared SQLite commons API and manages its fsnotify watcher.
type Handler struct {
	engine *engine.Engine

	mu           sync.Mutex
	pathOverride string
	debounce     time.Duration
	watcher      *commonsWatcher
}

func NewHandler(eng *engine.Engine) *Handler { return &Handler{engine: eng} }

// DataPath returns the active database path backing the commons SQLite directory.
func (h *Handler) DataPath() string {
	if h == nil {
		return ""
	}
	h.mu.Lock()
	p := h.pathOverride
	h.mu.Unlock()
	if p != "" {
		return p
	}
	if h.engine != nil {
		return h.engine.DataPath()
	}
	return ""
}

// SetDebounce overrides the filesystem watch debounce window (used by tests).
func (h *Handler) SetDebounce(d time.Duration) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.debounce = d
	h.mu.Unlock()
}

// SetDataPath overrides the instance database path and restarts the commons watcher.
func (h *Handler) SetDataPath(dataPath string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.pathOverride = strings.TrimSpace(dataPath)
	old := h.watcher
	h.watcher = nil
	h.mu.Unlock()

	if old != nil {
		_ = old.Close()
	}
	h.EnsureWatcher()
}

// Close stops any active filesystem watcher cleanly.
func (h *Handler) Close() error {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	cw := h.watcher
	h.watcher = nil
	h.mu.Unlock()
	if cw != nil {
		return cw.Close()
	}
	return nil
}

func (h *Handler) EnsureWatcher() {
	if h == nil {
		return
	}
	dataPath := h.DataPath()
	if dataPath == "" || h.engine == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.watcher != nil {
		return
	}
	debounce := h.debounce
	if debounce <= 0 {
		debounce = defaultWatchDebounce
	}
	h.watcher = newCommonsWatcher(dataPath, debounce, func(ev engine.SSEEvent) {
		h.engine.Broker().Publish(engine.GlobalTopicKey, ev)
	})
}

func (h *Handler) HandleOverview(w http.ResponseWriter, r *http.Request) {
	h.EnsureWatcher()
	overview, err := store.ReadCommonsOverview(r.Context(), h.DataPath())
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, overview)
}

func (h *Handler) HandleTableRows(w http.ResponseWriter, r *http.Request) {
	h.EnsureWatcher()
	tableName := r.PathValue("name")
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	offset, _ := strconv.Atoi(q.Get("offset"))

	page, err := store.ReadCommonsTableRows(r.Context(), h.DataPath(), tableName, store.CommonsRowsOptions{
		Query:   q.Get("q"),
		SortCol: q.Get("sort"),
		SortDir: q.Get("dir"),
		Limit:   limit,
		Offset:  offset,
	})
	if err != nil {
		httpx.WriteErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "table not found")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, page)
}

func (h *Handler) HandleTableRow(w http.ResponseWriter, r *http.Request) {
	h.EnsureWatcher()
	tableName := r.PathValue("name")
	rowIDStr := strings.TrimSpace(r.URL.Query().Get("rowid"))
	rowID, err := strconv.ParseInt(rowIDStr, 10, 64)
	if err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, errors.New("invalid rowid"))
		return
	}

	detail, err := store.ReadCommonsTableRow(r.Context(), h.DataPath(), tableName, rowID)
	if err != nil {
		httpx.WriteErrOrNotFoundMsg(w, http.StatusInternalServerError, err, "row not found")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, detail)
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
	parent := filepath.Dir(clean)
	if resolvedParent, err := procutil.EvalPath(parent); err == nil {
		return filepath.Join(filepath.Clean(resolvedParent), filepath.Base(clean))
	}
	return clean
}

func newCommonsWatcher(dataPath string, debounce time.Duration, publish func(ev engine.SSEEvent)) *commonsWatcher {
	if debounce <= 0 {
		debounce = defaultWatchDebounce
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
	walPath := filepath.Join(commonsDir, "workspace.db-wal")
	if info, err := os.Stat(walPath); err == nil && !info.IsDir() && info.Size() > 0 {
		st.walSize = info.Size()
		st.walModUnixNano = info.ModTime().UnixNano()
	}
	return st
}

func isCommonsDBFile(name string) bool {
	base := filepath.Base(name)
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
			if !sameCommonsBase && !isCommonsDBFile(base) {
				continue
			}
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
