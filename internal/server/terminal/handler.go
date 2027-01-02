package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/term"
)

// Handler serves local PTY terminal REST endpoints, browser WebSockets, and owned-node tunnel streams.
type Handler struct {
	terms         *term.Manager
	stopCh        <-chan struct{}
	allowedOrigin func(origin, host string) bool
}

// NewHandler creates a terminal HTTP/WS handler with explicit narrow dependencies.
func NewHandler(terms *term.Manager, stopCh <-chan struct{}, allowedOrigin func(origin, host string) bool) *Handler {
	return &Handler{terms: terms, stopCh: stopCh, allowedOrigin: allowedOrigin}
}

type streamConn interface {
	Read(ctx context.Context) (websocket.MessageType, []byte, error)
	Write(ctx context.Context, typ websocket.MessageType, data []byte) error
}

type tunnelTermConn struct {
	conn relay.TunnelWSConn
}

func (c tunnelTermConn) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	bin, data, err := c.conn.Read(ctx)
	if err != nil {
		return 0, nil, err
	}
	if bin {
		return websocket.MessageBinary, data, nil
	}
	return websocket.MessageText, data, nil
}

func (c tunnelTermConn) Write(ctx context.Context, typ websocket.MessageType, data []byte) error {
	return c.conn.Write(ctx, typ == websocket.MessageBinary, data)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	dec := json.NewDecoder(io.LimitReader(r.Body, 4<<20))
	if err := dec.Decode(dst); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func (h *Handler) HandleTunnelWS(ctx context.Context, rawPath string, conn relay.TunnelWSConn) {
	if !relay.IsOwnedNodeTunnel(ctx) {
		conn.Close("forbidden")
		return
	}
	p := rawPath
	if idx := strings.IndexAny(p, "?#"); idx >= 0 {
		p = p[:idx]
	}
	const prefix = "/api/v1/terminals/"
	const suffix = "/ws"
	if !strings.HasPrefix(p, prefix) || !strings.HasSuffix(p, suffix) {
		conn.Close("not_found")
		return
	}
	id := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(p, prefix), suffix))
	if id == "" || strings.Contains(id, "/") {
		conn.Close("not_found")
		return
	}
	sess, ok := h.terms.Get(id)
	if !ok {
		conn.Close("terminal_not_found")
		return
	}
	h.streamSession(ctx, tunnelTermConn{conn: conn}, sess)
}

type clientMsg struct {
	Type string `json:"type"`
	Data string `json:"data,omitempty"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

func (h *Handler) HandleList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"terminals": h.terms.List(),
	})
}

func (h *Handler) HandleCreate(w http.ResponseWriter, r *http.Request) {
	var req term.CreateRequest
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if procutil.IsUNCOrDevicePath(req.Cwd) {
		writeErr(w, http.StatusBadRequest, errors.New("UNC, device, and remote file:// paths are not supported"))
		return
	}
	info, err := h.terms.Create(req)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, term.ErrTooManySessions) {
			status = http.StatusTooManyRequests
		}
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"terminal": info})
}

func (h *Handler) HandleDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	deleted := h.terms.Delete(id)
	writeJSON(w, http.StatusOK, map[string]any{"deleted": deleted})
}

func (h *Handler) HandleClear(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !h.terms.Clear(id) {
		writeErr(w, http.StatusNotFound, errors.New("terminal session not found"))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cleared": true})
}

func (h *Handler) HandleWS(w http.ResponseWriter, r *http.Request) {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" && h.allowedOrigin != nil && !h.allowedOrigin(origin, r.Host) {
		writeErr(w, http.StatusForbidden, errors.New("forbidden cross-origin terminal websocket"))
		return
	}

	id := strings.TrimSpace(r.PathValue("id"))
	sess, ok := h.terms.Get(id)
	if !ok {
		writeErr(w, http.StatusNotFound, errors.New("terminal session not found"))
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin validated above and by corsMiddleware.
	})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	conn.SetReadLimit(256 * 1024)

	h.streamSession(r.Context(), conn, sess)
}

func (h *Handler) streamSession(parentCtx context.Context, conn streamConn, sess *term.Session) {
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	sub, history, info := sess.Subscribe()
	defer sess.Unsubscribe(sub)

	if err := writeTermJSON(ctx, conn, map[string]any{"type": "meta", "session": info}); err != nil {
		return
	}
	if len(history) > 0 {
		if err := conn.Write(ctx, websocket.MessageBinary, history); err != nil {
			return
		}
	}
	if !info.Alive {
		_ = writeTermExit(ctx, conn, info.ExitCode)
		return
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		pumpOutput(ctx, conn, sess, sub, h.stopCh)
	}()

	pumpInput(ctx, conn, sess)
	cancel()
	wg.Wait()
}

func pumpOutput(
	ctx context.Context,
	conn streamConn,
	sess *term.Session,
	sub *term.Subscriber,
	stopCh <-chan struct{},
) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-stopCh:
			return
		case chunk := <-sub.Data:
			if err := conn.Write(ctx, websocket.MessageBinary, chunk); err != nil {
				return
			}
		case <-sub.Done:
			drainSub(ctx, conn, sub)
			_ = writeTermExit(ctx, conn, sess.Info().ExitCode)
			return
		}
	}
}

func drainSub(ctx context.Context, conn streamConn, sub *term.Subscriber) {
	for {
		select {
		case chunk := <-sub.Data:
			if err := conn.Write(ctx, websocket.MessageBinary, chunk); err != nil {
				return
			}
		default:
			return
		}
	}
}

func pumpInput(ctx context.Context, conn streamConn, sess *term.Session) {
	for {
		msgType, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if msgType == websocket.MessageBinary {
			if err := sess.Write(data); err != nil {
				return
			}
			continue
		}
		var msg clientMsg
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "input":
			if msg.Data != "" && sess.Write([]byte(msg.Data)) != nil {
				return
			}
		case "resize":
			_ = sess.Resize(msg.Cols, msg.Rows)
		}
	}
}

func writeTermJSON(ctx context.Context, conn streamConn, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, raw)
}

func writeTermExit(ctx context.Context, conn streamConn, code *int) error {
	exitCode := 0
	if code != nil {
		exitCode = *code
	}
	return writeTermJSON(ctx, conn, map[string]any{"type": "exit", "exitCode": exitCode})
}
