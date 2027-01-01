package server

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	maxTreeEntries           = 500
	maxWatchedPathsPerClient = 128
	fsDebounceWindow         = 100 * time.Millisecond
	fsRecoveryInterval       = 3 * time.Second
)

type treeEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Hidden  bool   `json:"hidden,omitempty"`
	ModTime int64  `json:"modTime,omitempty"`
}

type treeListing struct {
	Path      string      `json:"path"`
	Entries   []treeEntry `json:"entries"`
	Truncated bool        `json:"truncated"`
	Error     string      `json:"error,omitempty"`
}

var alwaysIgnoredTreeEntries = map[string]bool{
	".DS_Store": true,
}

func isHiddenTreeEntry(name string) bool {
	return strings.HasPrefix(name, ".") || ignoredTreeEntries[name]
}

func readTreeListing(target string, includeHidden bool) (treeListing, error) {
	if procutil.IsUNCOrDevicePath(target) {
		err := errors.New("UNC, device, and remote file:// paths are not supported")
		return treeListing{
			Path:    strings.TrimSpace(target),
			Entries: []treeEntry{},
			Error:   err.Error(),
		}, err
	}
	clean := filepath.Clean(target)
	if procutil.IsUNCOrDevicePath(clean) {
		err := errors.New("UNC, device, and remote file:// paths are not supported")
		return treeListing{
			Path:    clean,
			Entries: []treeEntry{},
			Error:   err.Error(),
		}, err
	}
	entries, err := os.ReadDir(clean)
	if err != nil {
		return treeListing{
			Path:    clean,
			Entries: []treeEntry{},
			Error:   err.Error(),
		}, err
	}

	items := make([]treeEntry, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if alwaysIgnoredTreeEntries[name] {
			continue
		}
		if !includeHidden && ignoredTreeEntries[name] {
			continue
		}
		var modMs int64
		if info, infoErr := entry.Info(); infoErr == nil {
			modMs = info.ModTime().UnixMilli()
		}
		items = append(items, treeEntry{
			Name:    name,
			Path:    filepath.Join(clean, name),
			IsDir:   procutil.DirEntryIsDir(clean, entry),
			Hidden:  isHiddenTreeEntry(name),
			ModTime: modMs,
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].IsDir != items[j].IsDir {
			return items[i].IsDir
		}
		return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name)
	})
	truncated := false
	if len(items) > maxTreeEntries {
		items = items[:maxTreeEntries]
		truncated = true
	}
	return treeListing{
		Path:      clean,
		Entries:   items,
		Truncated: truncated,
	}, nil
}

func treeListingEqual(a, b treeListing) bool {
	if a.Path != b.Path || a.Truncated != b.Truncated || a.Error != b.Error || len(a.Entries) != len(b.Entries) {
		return false
	}
	for i := range a.Entries {
		ae, be := a.Entries[i], b.Entries[i]
		if ae.Name != be.Name || ae.Path != be.Path || ae.IsDir != be.IsDir || ae.Hidden != be.Hidden {
			return false
		}
	}
	return true
}

type clientWatchState struct {
	topicID string
	paths   map[string]struct{}
}

type watchedDirState struct {
	cleanPath    string
	resolvedPath string
	clients      map[string]struct{}
	watching     bool
	lastSnapshot *treeListing
}

// fsWatcher watches visible directories on behalf of active SSE topic clients
// and pushes deduplicated tree_updated events whenever directory entries change.
type fsWatcher struct {
	publish          func(topicID string, ev engine.SSEEvent)
	debounceWindow   time.Duration
	recoveryInterval time.Duration

	mu             sync.Mutex
	watcher        *fsnotify.Watcher
	watcherInitErr bool
	clients        map[string]*clientWatchState
	connCount      map[string]int
	dirs           map[string]*watchedDirState
	byRealPath     map[string]map[string]struct{}
	dirty          map[string]bool // cleanPath -> needsReattach
	debounceCh     chan struct{}
	closed         bool
	stopCh         chan struct{}
	doneCh         chan struct{}
}

func newFSWatcher(publish func(topicID string, ev engine.SSEEvent)) *fsWatcher {
	return newFSWatcherWithIntervals(publish, fsDebounceWindow, fsRecoveryInterval)
}

func newFSWatcherWithIntervals(
	publish func(topicID string, ev engine.SSEEvent),
	debounceWindow, recoveryInterval time.Duration,
) *fsWatcher {
	if debounceWindow <= 0 {
		debounceWindow = fsDebounceWindow
	}
	if recoveryInterval <= 0 {
		recoveryInterval = fsRecoveryInterval
	}
	return &fsWatcher{
		publish:          publish,
		debounceWindow:   debounceWindow,
		recoveryInterval: recoveryInterval,
		clients:          map[string]*clientWatchState{},
		connCount:        map[string]int{},
		dirs:             map[string]*watchedDirState{},
		byRealPath:       map[string]map[string]struct{}{},
		dirty:            map[string]bool{},
		debounceCh:       make(chan struct{}, 1),
		stopCh:           make(chan struct{}),
		doneCh:           make(chan struct{}),
	}
}

func (fw *fsWatcher) ensureWatcherLocked() {
	if fw.watcher != nil || fw.watcherInitErr || fw.closed {
		return
	}
	w, err := fsnotify.NewWatcher()
	if err != nil {
		fw.watcherInitErr = true
		return
	}
	fw.watcher = w
	go fw.loop(w)
}

func (fw *fsWatcher) Close() error {
	fw.mu.Lock()
	if fw.closed {
		fw.mu.Unlock()
		return nil
	}
	fw.closed = true
	w := fw.watcher
	close(fw.stopCh)
	fw.mu.Unlock()

	if w == nil {
		return nil
	}
	err := w.Close()
	<-fw.doneCh
	return err
}

// TrackConnection binds an SSE stream lifecycle to clientID. When the last
// active SSE connection for clientID closes, all watches owned by that client
// are automatically released.
func (fw *fsWatcher) TrackConnection(clientID string) func() {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" {
		return func() {}
	}
	fw.mu.Lock()
	if !fw.closed {
		fw.connCount[clientID]++
	}
	fw.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			fw.mu.Lock()
			defer fw.mu.Unlock()
			if fw.connCount[clientID] <= 1 {
				delete(fw.connCount, clientID)
				fw.unregisterClientLocked(clientID)
			} else {
				fw.connCount[clientID]--
			}
		})
	}
}

// SetClientWatches replaces the watched directory set for clientID on topicID,
// attaches OS watches before reading so no events are missed, and returns fresh
// directory snapshots for every requested path.
func (fw *fsWatcher) SetClientWatches(clientID, topicID string, rawPaths []string) map[string]treeListing {
	clientID = strings.TrimSpace(clientID)
	topicID = strings.TrimSpace(topicID)

	ordered := make([]string, 0, len(rawPaths))
	desired := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		raw = strings.TrimSpace(raw)
		if raw == "" || procutil.IsUNCOrDevicePath(raw) {
			continue
		}
		clean := filepath.Clean(raw)
		if procutil.IsUNCOrDevicePath(clean) {
			continue
		}
		if _, exists := desired[clean]; exists {
			continue
		}
		desired[clean] = struct{}{}
		ordered = append(ordered, clean)
		if len(ordered) >= maxWatchedPathsPerClient {
			break
		}
	}

	fw.mu.Lock()
	if fw.closed {
		fw.mu.Unlock()
		return map[string]treeListing{}
	}
	if len(desired) == 0 || clientID == "" || topicID == "" {
		if clientID != "" {
			fw.unregisterClientLocked(clientID)
		}
		fw.mu.Unlock()
		return map[string]treeListing{}
	}

	// Remove watches that this client no longer needs.
	if prev := fw.clients[clientID]; prev != nil {
		for oldPath := range prev.paths {
			if _, keep := desired[oldPath]; !keep {
				fw.detachClientFromDirLocked(clientID, oldPath)
			}
		}
	}

	fw.ensureWatcherLocked()

	// Attach watches BEFORE reading listings so concurrent FS changes are captured.
	for _, p := range ordered {
		d := fw.dirs[p]
		if d == nil {
			d = &watchedDirState{
				cleanPath: p,
				clients:   map[string]struct{}{},
			}
			fw.dirs[p] = d
		}
		d.clients[clientID] = struct{}{}
		if !d.watching {
			fw.attachWatchLocked(d)
		}
	}
	fw.clients[clientID] = &clientWatchState{
		topicID: topicID,
		paths:   desired,
	}
	fw.mu.Unlock()

	// Read fresh snapshots without holding the mutex.
	result := make(map[string]treeListing, len(ordered))
	for _, p := range ordered {
		listing, _ := readTreeListing(p, true)
		result[p] = listing
	}

	// Record baseline snapshots so future fsnotify events only publish real diffs.
	fw.mu.Lock()
	for _, p := range ordered {
		d := fw.dirs[p]
		if d == nil {
			continue
		}
		if _, pending := fw.dirty[p]; !pending {
			snap := result[p]
			d.lastSnapshot = &snap
		}
	}
	fw.mu.Unlock()

	return result
}

func (fw *fsWatcher) WatchedDirCount() int {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	return len(fw.dirs)
}

func (fw *fsWatcher) unregisterClientLocked(clientID string) {
	prev := fw.clients[clientID]
	if prev == nil {
		return
	}
	for p := range prev.paths {
		fw.detachClientFromDirLocked(clientID, p)
	}
	delete(fw.clients, clientID)
}

func (fw *fsWatcher) detachClientFromDirLocked(clientID, cleanPath string) {
	d := fw.dirs[cleanPath]
	if d == nil {
		return
	}
	delete(d.clients, clientID)
	if len(d.clients) == 0 {
		fw.removeDirWatchLocked(d)
	}
}

func (fw *fsWatcher) attachWatchLocked(d *watchedDirState) {
	if fw.watcher == nil || fw.closed {
		return
	}
	if err := fw.watcher.Add(d.cleanPath); err != nil {
		d.watching = false
		return
	}
	d.watching = true
	if resolved, err := procutil.EvalPath(d.cleanPath); err == nil && resolved != "" && resolved != d.cleanPath {
		if d.resolvedPath != "" && d.resolvedPath != resolved {
			fw.removeRealPathMappingLocked(d.resolvedPath, d.cleanPath)
		}
		d.resolvedPath = resolved
		if fw.byRealPath[resolved] == nil {
			fw.byRealPath[resolved] = map[string]struct{}{}
		}
		fw.byRealPath[resolved][d.cleanPath] = struct{}{}
	}
}

func (fw *fsWatcher) removeDirWatchLocked(d *watchedDirState) {
	if d.watching && fw.watcher != nil {
		_ = fw.watcher.Remove(d.cleanPath)
	}
	if d.resolvedPath != "" {
		fw.removeRealPathMappingLocked(d.resolvedPath, d.cleanPath)
	}
	delete(fw.dirs, d.cleanPath)
	delete(fw.dirty, d.cleanPath)
}

func (fw *fsWatcher) removeRealPathMappingLocked(resolved, cleanPath string) {
	m := fw.byRealPath[resolved]
	if m == nil {
		return
	}
	delete(m, cleanPath)
	if len(m) == 0 {
		delete(fw.byRealPath, resolved)
	}
}

func (fw *fsWatcher) matchingWatchedDirsLocked(candidate string) []string {
	var out []string
	if _, ok := fw.dirs[candidate]; ok {
		out = append(out, candidate)
	}
	if m := fw.byRealPath[candidate]; len(m) > 0 {
		for cleanPath := range m {
			if cleanPath != candidate {
				out = append(out, cleanPath)
			}
		}
	}
	return out
}

func (fw *fsWatcher) handleFSEvent(ev fsnotify.Event) {
	if ev.Name == "" {
		return
	}
	name := filepath.Clean(ev.Name)
	parent := filepath.Dir(name)
	base := filepath.Base(name)

	changed := false
	fw.mu.Lock()
	if fw.closed {
		fw.mu.Unlock()
		return
	}

	// Case 1: event directly on a watched directory (e.g. removed, renamed, or dir write).
	if directMatches := fw.matchingWatchedDirsLocked(name); len(directMatches) > 0 {
		reattach := ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename)
		if reattach || ev.Has(fsnotify.Create) || ev.Has(fsnotify.Write) {
			for _, cleanPath := range directMatches {
				if reattach {
					fw.dirty[cleanPath] = true
					if d := fw.dirs[cleanPath]; d != nil {
						d.watching = false
					}
				} else if _, exists := fw.dirty[cleanPath]; !exists {
					fw.dirty[cleanPath] = false
				}
				changed = true
			}
		}
	}

	// Case 2: event on an immediate child inside a watched directory.
	if parent != name && !alwaysIgnoredTreeEntries[base] {
		if ev.Has(fsnotify.Create) || ev.Has(fsnotify.Remove) || ev.Has(fsnotify.Rename) {
			for _, cleanPath := range fw.matchingWatchedDirsLocked(parent) {
				if _, exists := fw.dirty[cleanPath]; !exists {
					fw.dirty[cleanPath] = false
				}
				changed = true
			}
		}
	}
	fw.mu.Unlock()

	if changed {
		fw.triggerDebounce()
	}
}

func (fw *fsWatcher) triggerDebounce() {
	select {
	case fw.debounceCh <- struct{}{}:
	default:
	}
}

func (fw *fsWatcher) loop(w *fsnotify.Watcher) {
	defer close(fw.doneCh)

	var debounceTimer *time.Timer
	var debounceC <-chan time.Time
	recoveryTicker := time.NewTicker(fw.recoveryInterval)
	defer recoveryTicker.Stop()

	stopTimer := func() {
		if debounceTimer != nil {
			if !debounceTimer.Stop() {
				select {
				case <-debounceTimer.C:
				default:
				}
			}
			debounceTimer = nil
			debounceC = nil
		}
	}
	defer stopTimer()

	for {
		select {
		case <-fw.stopCh:
			return
		case ev, ok := <-w.Events:
			if !ok {
				return
			}
			fw.handleFSEvent(ev)
		case _, ok := <-w.Errors:
			if !ok {
				return
			}
		case <-fw.debounceCh:
			// Leading-edge batching: wait debounceWindow without starving under bursts.
			if debounceTimer == nil {
				debounceTimer = time.NewTimer(fw.debounceWindow)
				debounceC = debounceTimer.C
			}
		case <-debounceC:
			debounceTimer = nil
			debounceC = nil
			fw.flushDirty()
		case <-recoveryTicker.C:
			fw.recoverUnwatchedDirs()
		}
	}
}

func (fw *fsWatcher) recoverUnwatchedDirs() {
	reattached := false
	fw.mu.Lock()
	if fw.closed {
		fw.mu.Unlock()
		return
	}
	for cleanPath, d := range fw.dirs {
		if d.watching {
			continue
		}
		fw.attachWatchLocked(d)
		if d.watching {
			fw.dirty[cleanPath] = false
			reattached = true
		}
	}
	fw.mu.Unlock()

	if reattached {
		fw.flushDirty()
	}
}

func (fw *fsWatcher) flushDirty() {
	fw.mu.Lock()
	if fw.closed || len(fw.dirty) == 0 {
		fw.mu.Unlock()
		return
	}
	batch := fw.dirty
	fw.dirty = map[string]bool{}

	paths := make([]string, 0, len(batch))
	for cleanPath, needsReattach := range batch {
		d := fw.dirs[cleanPath]
		if d == nil {
			continue
		}
		if needsReattach || !d.watching {
			if fw.watcher != nil {
				_ = fw.watcher.Remove(d.cleanPath)
			}
			d.watching = false
			fw.attachWatchLocked(d)
		}
		paths = append(paths, cleanPath)
	}
	fw.mu.Unlock()

	if len(paths) == 0 {
		return
	}

	listings := make(map[string]treeListing, len(paths))
	for _, p := range paths {
		listing, _ := readTreeListing(p, true)
		listings[p] = listing
	}

	type publishItem struct {
		topicIDs []string
		listing  treeListing
	}
	var toPublish []publishItem

	fw.mu.Lock()
	if fw.closed {
		fw.mu.Unlock()
		return
	}
	for _, p := range paths {
		d := fw.dirs[p]
		if d == nil {
			continue
		}
		listing := listings[p]
		if d.lastSnapshot != nil && treeListingEqual(*d.lastSnapshot, listing) {
			continue
		}
		snap := listing
		d.lastSnapshot = &snap

		topicSet := map[string]struct{}{}
		for cid := range d.clients {
			if c := fw.clients[cid]; c != nil && c.topicID != "" {
				topicSet[c.topicID] = struct{}{}
			}
		}
		if len(topicSet) == 0 {
			continue
		}
		topicIDs := make([]string, 0, len(topicSet))
		for tid := range topicSet {
			topicIDs = append(topicIDs, tid)
		}
		toPublish = append(toPublish, publishItem{topicIDs: topicIDs, listing: listing})
	}
	fw.mu.Unlock()

	if fw.publish == nil {
		return
	}
	for _, item := range toPublish {
		ev := engine.SSEEvent{
			Type: "fs_tree_updated",
			Data: item.listing,
		}
		for _, tid := range item.topicIDs {
			fw.publish(tid, ev)
		}
	}
}
