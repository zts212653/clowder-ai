package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type pendingRPC struct {
	ch chan rpcResponse
	// Called on the reader before the next notification, preserving wire order.
	observe func(*rpcResponse)
}
type rpcResponse struct {
	closed bool
	Result json.RawMessage
	Err    string
}

type jsonrpcHandlers struct {
	OnNotification  func(method string, params json.RawMessage) (stop bool)
	OnServerRequest func(id json.RawMessage, method string, params json.RawMessage)
	OnStderr        func(chunk string)
	OnExit          func(waitErr error)
}

// jsonrpcConn manages a bidirectional JSON-RPC 2.0 session over a managed child
// process's stdin/stdout pipes. Shared by Codex app-server, ACP, and live model probes.
type jsonrpcConn struct {
	proc *managedProcess

	writeMu sync.Mutex
	stdin   io.WriteCloser
	closed  atomic.Bool

	pendingMu     sync.Mutex
	pending       map[int64]pendingRPC
	pendingClosed bool
	nextID        atomic.Int64

	readerDone chan struct{}
}

type jsonrpcEnvelope struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int             `json:"code"`
		Message string          `json:"message"`
		Data    json.RawMessage `json:"data"`
	} `json:"error"`
}

func startJSONRPCConn(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	cleanup func(),
	handlers jsonrpcHandlers,
) (*jsonrpcConn, error) {
	proc, err := startManagedProcessWithStderr(ctx, binary, args, cwd, env, cleanup, handlers.OnStderr)
	if err != nil {
		return nil, err
	}

	c := &jsonrpcConn{
		proc:       proc,
		stdin:      proc.stdin,
		pending:    map[int64]pendingRPC{},
		readerDone: make(chan struct{}),
	}

	go c.readLoop(handlers)
	return c, nil
}

func (c *jsonrpcConn) readLoop(handlers jsonrpcHandlers) {
	defer close(c.readerDone)
	defer c.Close()

	scanner := bufio.NewScanner(c.proc.stdout)
	scanner.Buffer(make([]byte, 64*1024), maxLineBytes)

	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		if c.dispatchLine(line, handlers) {
			break
		}
	}

	waitErr := c.proc.waitAndFinish()
	c.Close()
	if handlers.OnExit != nil {
		handlers.OnExit(waitErr)
	}
}

func (c *jsonrpcConn) dispatchLine(line []byte, handlers jsonrpcHandlers) bool {
	var env jsonrpcEnvelope
	if err := json.Unmarshal(line, &env); err != nil {
		return false
	}

	// 1. Response to one of our outgoing JSON-RPC requests.
	if len(env.ID) > 0 && env.Method == "" {
		var id int64
		if err := json.Unmarshal(env.ID, &id); err == nil {
			c.pendingMu.Lock()
			ch, ok := c.pending[id]
			if ok {
				delete(c.pending, id)
			}
			c.pendingMu.Unlock()
			if ok {
				res := rpcResponse{Result: env.Result}
				if env.Error != nil {
					res.Err = formatJSONRPCError(env.Error.Code, env.Error.Message, env.Error.Data)
				}
				if ch.observe != nil {
					ch.observe(&res)
				}
				ch.ch <- res
			}
		}
		return false
	}

	// 2. Server-initiated request (has both id and method).
	if len(env.ID) > 0 && env.Method != "" {
		if handlers.OnServerRequest != nil {
			handlers.OnServerRequest(env.ID, env.Method, env.Params)
		}
		return false
	}

	// 3. Server notification (method without id).
	if env.Method != "" && handlers.OnNotification != nil {
		if handlers.OnNotification(env.Method, env.Params) {
			c.Close()
			return true
		}
	}
	return false
}

func (c *jsonrpcConn) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')

	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() || c.stdin == nil || c.proc.isRootExited() {
		return ErrSteerClosed
	}
	_, err = c.stdin.Write(b)
	if err != nil && c.proc.isRootExited() {
		return ErrSteerClosed
	}
	return err
}

func (c *jsonrpcConn) Close() {
	// Never wait on writeMu here: a writer may be blocked on a full stdin pipe
	// and is only released after Kill() tears down the process tree/pipe.
	if c.closed.CompareAndSwap(false, true) && c.stdin != nil {
		_ = c.stdin.Close()
	}

	c.pendingMu.Lock()
	c.pendingClosed = true
	for id, ch := range c.pending {
		select {
		case ch.ch <- rpcResponse{closed: true, Err: ErrSteerClosed.Error()}:
		default:
		}
		delete(c.pending, id)
	}
	c.pendingMu.Unlock()
}

// StartCall registers and writes a JSON-RPC request synchronously, returning a
// channel that delivers the response once received and a cancel function to
// remove the pending entry if the caller gives up early.
func (c *jsonrpcConn) StartCall(method string, params any) (<-chan rpcResponse, func(), error) {
	return c.startCall(method, params, nil)
}
func (c *jsonrpcConn) startCall(method string, params any, observe func(*rpcResponse)) (<-chan rpcResponse, func(), error) {
	id := c.nextID.Add(1)
	ch := make(chan rpcResponse, 1)

	c.pendingMu.Lock()
	if c.pendingClosed {
		c.pendingMu.Unlock()
		return nil, nil, ErrSteerClosed
	}
	c.pending[id] = pendingRPC{ch, observe}
	c.pendingMu.Unlock()

	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	if err := c.writeJSON(req); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, nil, err
	}

	cleanup := func() {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
	}
	return ch, cleanup, nil
}

func (c *jsonrpcConn) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	ch, cleanup, err := c.StartCall(method, params)
	if err != nil {
		return nil, err
	}
	select {
	case resp := <-ch:
		if resp.closed {
			return nil, ErrSteerClosed
		}
		if resp.Err != "" {
			return nil, errors.New(resp.Err)
		}
		return resp.Result, nil
	case <-ctx.Done():
		cleanup()
		return nil, ctx.Err()
	}
}

func (c *jsonrpcConn) Notify(method string, params any) error {
	msg := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		msg["params"] = params
	}
	return c.writeJSON(msg)
}

func (c *jsonrpcConn) ReplyResult(id json.RawMessage, result any) error {
	return c.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(id),
		"result":  result,
	})
}

func (c *jsonrpcConn) ReplyError(id json.RawMessage, code int, message string) error {
	return c.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(id),
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

// WaitReaderTimeout waits for the stdout reader loop and process wait to finish
// up to d, returning true if it drained before the deadline.
func (c *jsonrpcConn) WaitReaderTimeout(d time.Duration) bool {
	if d <= 0 {
		select {
		case <-c.readerDone:
			return true
		default:
			return false
		}
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-c.readerDone:
		return true
	case <-timer.C:
		return false
	}
}

// SnapshotTree records current descendant PIDs (with creation timestamps on
// Windows) before sending a protocol cancel request that may kill intermediate
// shells and orphan Store/MSIX grandchildren.
func (c *jsonrpcConn) SnapshotTree() {
	if c == nil || c.proc == nil {
		return
	}
	c.proc.snapshotTree()
}

// Kill immediately terminates the underlying child process tree (and Windows Job
// Object + recorded descendants when attached) without waiting for graceful shutdown.
func (c *jsonrpcConn) Kill() {
	if c == nil || c.proc == nil {
		return
	}
	c.proc.killNow()
}

// closeJSONRPCProbe closes a short-lived probe connection cleanly without
// blocking on LIFO context-cancel ordering when the server lingers after stdin EOF.
func closeJSONRPCProbe(conn *jsonrpcConn, cancel context.CancelFunc) {
	if conn != nil {
		conn.Close()
		if !conn.WaitReaderTimeout(300 * time.Millisecond) {
			if cancel != nil {
				cancel()
			}
			conn.Kill()
			conn.WaitReaderTimeout(2 * time.Second)
		}
	}
	if cancel != nil {
		cancel()
	}
}

func (c *jsonrpcConn) StderrTail() string {
	if c.proc == nil || c.proc.stderrTail == nil {
		return ""
	}
	return c.proc.stderrTail.String()
}

func formatJSONRPCError(code int, message string, data json.RawMessage) string {
	msg := strings.TrimSpace(message)
	detail := extractJSONRPCErrorData(data)
	switch {
	case msg == "" && detail == "":
		return fmt.Sprintf("rpc error %d", code)
	case msg == "":
		return detail
	case detail == "" || strings.Contains(msg, detail):
		return msg
	default:
		return fmt.Sprintf("%s: %s", msg, detail)
	}
}

func extractJSONRPCErrorData(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("{}")) {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s)
	}
	var obj struct {
		Message string `json:"message"`
		Error   string `json:"error"`
		Detail  string `json:"detail"`
		Details string `json:"details"`
	}
	if json.Unmarshal(trimmed, &obj) == nil {
		for _, cand := range []string{obj.Message, obj.Error, obj.Detail, obj.Details} {
			if c := strings.TrimSpace(cand); c != "" {
				return c
			}
		}
	}
	return string(trimmed)
}
