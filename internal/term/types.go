package term

import (
	"errors"
	"time"
)

const (
	defaultCols = 80
	defaultRows = 24
	minCols     = 20
	minRows     = 5
	maxCols     = 500
	maxRows     = 200
	ringBufCap  = 128 * 1024
	maxSessions = 16
)

var (
	ErrTooManySessions = errors.New("too many active terminal sessions")
	ErrSessionClosed   = errors.New("terminal session closed")
)

// CreateRequest configures a new interactive terminal session.
type CreateRequest struct {
	Cwd  string `json:"cwd,omitempty"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

// SessionInfo is the JSON-safe metadata snapshot for a terminal session.
type SessionInfo struct {
	ID        string    `json:"id"`
	Cwd       string    `json:"cwd"`
	Shell     string    `json:"shell"`
	Cols      int       `json:"cols"`
	Rows      int       `json:"rows"`
	Alive     bool      `json:"alive"`
	ExitCode  *int      `json:"exitCode,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// ptyProcess abstracts OS-specific PTY lifecycle (Unix pty / Windows ConPTY).
type ptyProcess interface {
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	Resize(cols, rows int) error
	Close() error
	Wait() (int, error)
}

func clampDimensions(cols, rows int) (int, int) {
	if cols <= 0 {
		cols = defaultCols
	} else if cols < minCols {
		cols = minCols
	} else if cols > maxCols {
		cols = maxCols
	}
	if rows <= 0 {
		rows = defaultRows
	} else if rows < minRows {
		rows = minRows
	} else if rows > maxRows {
		rows = maxRows
	}
	return cols, rows
}
