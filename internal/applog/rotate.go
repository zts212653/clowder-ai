package applog

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	// DefaultMaxBytes caps each log file at 2 MiB.
	DefaultMaxBytes int64 = 2 << 20
	// DefaultMaxBackups keeps server.log.1 and server.log.2 (total <= ~6 MiB).
	DefaultMaxBackups = 2

	statCheckInterval = 2 * time.Second
)

// RotatingWriter appends to a file and rolls it over when it exceeds MaxBytes.
// It is safe for concurrent goroutines and tolerates multi-process writers
// (such as hot handover predecessor/successor) by opening with O_APPEND and
// re-checking the target file's identity before writing or rotating.
type RotatingWriter struct {
	path       string
	maxBytes   int64
	maxBackups int

	mu         sync.Mutex
	file       *os.File
	fileInfo   os.FileInfo
	size       int64
	lastStatAt time.Time
	closed     bool
}

// NewRotatingWriter creates a size-capped rotating log writer at path.
func NewRotatingWriter(path string, maxBytes int64, maxBackups int) (*RotatingWriter, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	if maxBackups < 0 {
		maxBackups = 0
	}
	abs, err := filepath.Abs(path)
	if err == nil {
		path = abs
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("create log dir: %w", err)
	}
	w := &RotatingWriter{
		path:       path,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
	}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

// Path returns the active log file path.
func (w *RotatingWriter) Path() string {
	return w.path
}

// Write appends p to the active log file, rotating first when needed.
func (w *RotatingWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return 0, os.ErrClosed
	}

	now := time.Now()
	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	} else if now.Sub(w.lastStatAt) >= statCheckInterval {
		w.syncFileLocked(now)
	}

	if w.size+int64(len(p)) > w.maxBytes && w.size > 0 {
		// Re-check disk before rotating in case another process already rolled it.
		w.syncFileLocked(now)
		if w.size+int64(len(p)) > w.maxBytes && w.size > 0 {
			_ = w.rotateLocked()
		}
	}

	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}

	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

// Close closes the underlying file handle.
func (w *RotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	if w.file != nil {
		err := w.file.Close()
		w.file = nil
		w.fileInfo = nil
		return err
	}
	return nil
}

func (w *RotatingWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	w.file = f
	w.fileInfo = fi
	w.size = fi.Size()
	w.lastStatAt = time.Now()
	return nil
}

// syncFileLocked checks whether another process rotated/truncated w.path.
func (w *RotatingWriter) syncFileLocked(now time.Time) {
	w.lastStatAt = now
	diskInfo, err := os.Stat(w.path)
	if err != nil {
		// File was removed or moved out from under us; reopen.
		if w.file != nil {
			_ = w.file.Close()
			w.file = nil
			w.fileInfo = nil
		}
		_ = w.openLocked()
		return
	}
	if w.fileInfo == nil || !os.SameFile(w.fileInfo, diskInfo) {
		if w.file != nil {
			_ = w.file.Close()
			w.file = nil
			w.fileInfo = nil
		}
		_ = w.openLocked()
		return
	}
	w.size = diskInfo.Size()
}

func (w *RotatingWriter) backupPath(index int) string {
	return fmt.Sprintf("%s.%d", w.path, index)
}

func (w *RotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
		w.fileInfo = nil
	}

	if w.maxBackups == 0 {
		if err := os.Truncate(w.path, 0); err != nil && !os.IsNotExist(err) {
			_ = procutil.Remove(w.path)
		}
		return w.openLocked()
	}

	// Shift existing backups: .(N-1) -> .N ... .1 -> .2
	_ = procutil.Remove(w.backupPath(w.maxBackups))
	for i := w.maxBackups - 1; i >= 1; i-- {
		src := w.backupPath(i)
		dst := w.backupPath(i + 1)
		if _, err := os.Stat(src); err == nil {
			_ = procutil.RenameWithRetry(src, dst)
		}
	}

	// Move active log -> .1; if Windows refuses rename due to another open handle
	// (e.g. inherited stdout/stderr), fall back to copy + truncate.
	if err := procutil.RenameWithRetry(w.path, w.backupPath(1)); err != nil {
		if copyErr := copyFile(w.path, w.backupPath(1)); copyErr == nil {
			_ = os.Truncate(w.path, 0)
		} else {
			// Last resort: truncate active file so disk usage stays bounded.
			_ = os.Truncate(w.path, 0)
		}
	}

	return w.openLocked()
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}
