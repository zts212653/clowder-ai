package storage

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const maxWalkDepth = 128

type walker struct {
	ctx            context.Context
	sources        Sources
	result         Snapshot
	roots, volumes map[string]bool
	seen           map[uint64]bool
	dev            string
	limit          int
	full           bool
	progress       func(Snapshot)
	last           time.Time
}

func (w *walker) stop() bool {
	if err := w.ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			w.result.Truncated = true
			w.result.TruncatedReason = TruncatedTimeout
		}
		return true
	}
	if !w.full && w.limit > 0 && w.result.Files >= w.limit {
		w.result.Truncated = true
		w.result.TruncatedReason = TruncatedFileLimit
		return true
	}
	if w.progress != nil && time.Since(w.last) >= 250*time.Millisecond {
		w.last = time.Now()
		w.progress(Snapshot{Status: "scanning", Current: w.result.Current, Counts: w.result.Counts})
	}
	return false
}

// Keep only the ten largest direct children plus a nameless remainder.
func (e *Entry) addChild(c Child) {
	top := e.TopChildren
	if len(top) < 10 {
		e.TopChildren = append(top, c)
	} else {
		if len(top) == 10 {
			top = append(top, Child{})
		}
		if top[9].Bytes < c.Bytes {
			top[9], c = c, top[9]
		}
		top[10].Bytes += c.Bytes
		e.TopChildren = top
	}
	top = e.TopChildren[:min(10, len(e.TopChildren))]
	sort.SliceStable(top, func(i, j int) bool { return top[i].Bytes > top[j].Bytes })
}

func (w *walker) walk(e *Entry, p string, fi os.FileInfo, depth int) {
	if w.stop() {
		return
	}
	if depth >= maxWalkDepth {
		e.SkippedCount++
		return
	}
	if depth > 0 && w.roots[procutil.PathKey(p)] {
		return
	}
	if link(fi) || device(p, fi) != w.dev {
		e.SkippedCount++
		return
	}
	if !fi.IsDir() {
		if duplicate(fi, w.seen) {
			return
		}
		if !fi.Mode().IsRegular() {
			e.SkippedCount++
			return
		}
		e.Files++
		w.result.Files++
		e.Bytes += fi.Size()
		w.result.Bytes += fi.Size()
		return
	}
	e.Dirs++
	d, err := os.Open(p)
	if err != nil {
		e.UnreadableCount++
		return
	}
	defer d.Close()
	for !w.stop() {
		batch, err := d.ReadDir(128)
		for _, item := range batch {
			if w.stop() {
				return
			}
			path := filepath.Join(p, item.Name())
			info, statErr := item.Info()
			if statErr != nil {
				e.UnreadableCount++
				continue
			}
			if depth == 0 && e.Group == "clowder" && e.CleanKind == "" && info.IsDir() && !link(info) && device(path, info) == w.dev && !w.roots[procutil.PathKey(path)] && w.orphan(e.Category, item.Name()) {
				child := Entry{Orphan: true, Group: "clowder", Category: e.Category, Path: path, CleanKind: "orphan_topic_dir", original: info}
				w.measure(child)
				continue
			}
			before := e.Bytes
			w.walk(e, path, info, depth+1)
			if depth == 0 && e.Bytes > before {
				e.addChild(Child{item.Name(), e.Bytes - before})
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				e.UnreadableCount++
			}
			return
		}
	}
}

func (w *walker) orphan(cat, id string) bool {
	return validID(cat, id) && w.sources.Orphan != nil && w.sources.Orphan(w.ctx, cat, id)
}
