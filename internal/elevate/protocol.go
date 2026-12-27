package elevate

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxWireLineBytes = 2 * 1024 * 1024
	handshakeTimeout = 15 * time.Second
)

type wireHello struct {
	Type     string `json:"type"`
	Token    string `json:"token"`
	PID      int    `json:"pid"`
	Elevated bool   `json:"elevated"`
}

type wireClientMsg struct {
	Type    string       `json:"type"` // "exec" | "cancel" | "shutdown"
	ID      string       `json:"id,omitempty"`
	Request *ExecRequest `json:"request,omitempty"`
}

type wireServerMsg struct {
	Type   string      `json:"type"` // "result"
	ID     string      `json:"id,omitempty"`
	Result *ExecResult `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

// LimitedBuffer captures up to limit bytes and records whether additional bytes were dropped.
type LimitedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func NewLimitedBuffer(limit int) *LimitedBuffer {
	if limit <= 0 {
		limit = DefaultMaxOutputBytes
	}
	return &LimitedBuffer{limit: limit}
}

func (b *LimitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(p) == 0 {
		return 0, nil
	}
	rem := b.limit - b.buf.Len()
	if rem <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > rem {
		_, _ = b.buf.Write(p[:rem])
		b.truncated = true
		return len(p), nil
	}
	_, _ = b.buf.Write(p)
	return len(p), nil
}

func (b *LimitedBuffer) StringAndTruncated() (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String(), b.truncated
}

// CommandRunner executes a normalized ExecRequest and returns its result.
type CommandRunner func(ctx context.Context, req ExecRequest) (ExecResult, error)

// ServeConn runs the helper-side protocol loop over an already-connected pipe/stream.
// It enforces maxLifetime independently and cancels any in-flight command immediately
// upon cancel/shutdown message, context cancellation, or peer disconnect (EOF).
func ServeConn(
	ctx context.Context,
	conn io.ReadWriteCloser,
	token string,
	selfPID int,
	elevated bool,
	singleShot bool,
	maxLifetime time.Duration,
	runner CommandRunner,
) error {
	if conn == nil {
		return errors.New("nil elevation connection")
	}
	if runner == nil {
		return errors.New("nil command runner")
	}
	if maxLifetime <= 0 || maxLifetime > MaxSessionTTL+MaxCommandTimeout {
		maxLifetime = MaxSessionTTL + MaxCommandTimeout
	}

	serveCtx, cancelServe := context.WithTimeout(ctx, maxLifetime)
	defer cancelServe()
	go func() {
		<-serveCtx.Done()
		_ = conn.Close()
	}()

	var writeMu sync.Mutex
	writeJSON := func(v any) error {
		raw, err := json.Marshal(v)
		if err != nil {
			return err
		}
		raw = append(raw, '\n')
		writeMu.Lock()
		defer writeMu.Unlock()
		_, err = conn.Write(raw)
		return err
	}

	if err := writeJSON(wireHello{
		Type:     "hello",
		Token:    token,
		PID:      selfPID,
		Elevated: elevated,
	}); err != nil {
		return err
	}

	var activeMu sync.Mutex
	var activeID string
	var activeCancel context.CancelFunc
	var wg sync.WaitGroup

	cancelActive := func(id string) {
		activeMu.Lock()
		defer activeMu.Unlock()
		if activeCancel != nil && (id == "" || activeID == id) {
			activeCancel()
		}
	}

	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 16*1024), maxWireLineBytes)

	for scanner.Scan() {
		var msg wireClientMsg
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "shutdown":
			cancelActive("")
			wg.Wait()
			return nil
		case "cancel":
			cancelActive(msg.ID)
		case "exec":
			if msg.Request == nil {
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: "missing exec request"})
				if singleShot {
					return nil
				}
				continue
			}
			req, err := NormalizeRequest(*msg.Request)
			if err != nil {
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: err.Error()})
				if singleShot {
					return nil
				}
				continue
			}
			cmdCtx, cmdCancel := context.WithTimeout(serveCtx, req.Timeout)
			activeMu.Lock()
			if activeCancel != nil {
				activeMu.Unlock()
				cmdCancel()
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: "已有管理员命令正在执行，请稍后再试"})
				continue
			}
			activeID = msg.ID
			activeCancel = cmdCancel
			activeMu.Unlock()

			wg.Add(1)
			go func(id string, r ExecRequest, cctx context.Context, ccancel context.CancelFunc) {
				defer wg.Done()
				clearActive := func() {
					ccancel()
					activeMu.Lock()
					if activeID == id {
						activeID = ""
						activeCancel = nil
					}
					activeMu.Unlock()
				}
				defer clearActive()
				res, runErr := runner(cctx, r)
				// Clear active slot BEFORE writing the result so a client that
				// immediately sends the next command upon receiving the response
				// never races with the old command slot.
				clearActive()
				out := wireServerMsg{Type: "result", ID: id, Result: &res}
				if runErr != nil {
					out.Error = runErr.Error()
				}
				_ = writeJSON(out)
				if singleShot {
					time.AfterFunc(2*time.Second, cancelServe)
				}
			}(msg.ID, req, cmdCtx, cmdCancel)
		}
	}

	cancelActive("")
	wg.Wait()
	if err := scanner.Err(); err != nil && serveCtx.Err() == nil {
		return err
	}
	return nil
}

// helperClient wraps one authenticated connection to a running elevated helper.
type helperClient struct {
	conn      io.ReadWriteCloser
	writeMu   sync.Mutex
	execMu    sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}

	waitMu sync.Mutex
	waiter map[string]chan wireServerMsg
	reqSeq atomic.Uint64

	onClose func()
}

func dialHelperClient(ctx context.Context, conn io.ReadWriteCloser, expectedToken string, onClose func()) (*helperClient, wireHello, error) {
	if conn == nil {
		return nil, wireHello{}, errors.New("nil helper connection")
	}
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 16*1024), maxWireLineBytes)

	type helloRes struct {
		hello wireHello
		err   error
	}
	ch := make(chan helloRes, 1)
	go func() {
		if !scanner.Scan() {
			err := scanner.Err()
			if err == nil {
				err = io.EOF
			}
			ch <- helloRes{err: err}
			return
		}
		var h wireHello
		if err := json.Unmarshal(scanner.Bytes(), &h); err != nil {
			ch <- helloRes{err: fmt.Errorf("invalid helper hello: %w", err)}
			return
		}
		ch <- helloRes{hello: h}
	}()

	hsCtx, cancelHS := context.WithTimeout(ctx, handshakeTimeout)
	defer cancelHS()

	var hello wireHello
	select {
	case res := <-ch:
		if res.err != nil {
			_ = conn.Close()
			if onClose != nil {
				onClose()
			}
			return nil, wireHello{}, fmt.Errorf("elevated helper handshake failed: %w", res.err)
		}
		hello = res.hello
	case <-hsCtx.Done():
		_ = conn.Close()
		if onClose != nil {
			onClose()
		}
		return nil, wireHello{}, fmt.Errorf("elevated helper handshake timed out: %w", hsCtx.Err())
	}

	if hello.Type != "hello" || subtle.ConstantTimeCompare([]byte(hello.Token), []byte(expectedToken)) != 1 {
		_ = conn.Close()
		if onClose != nil {
			onClose()
		}
		return nil, wireHello{}, errors.New("elevated helper authentication failed")
	}
	if !hello.Elevated {
		_ = conn.Close()
		if onClose != nil {
			onClose()
		}
		return nil, wireHello{}, errors.New("helper process is not running with elevated administrator privileges")
	}

	c := &helperClient{
		conn:    conn,
		closed:  make(chan struct{}),
		waiter:  make(map[string]chan wireServerMsg),
		onClose: onClose,
	}
	go c.readLoop(scanner)
	return c, hello, nil
}

func (c *helperClient) readLoop(scanner *bufio.Scanner) {
	defer c.Close()
	for scanner.Scan() {
		var msg wireServerMsg
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		if msg.Type != "result" || msg.ID == "" {
			continue
		}
		c.waitMu.Lock()
		ch := c.waiter[msg.ID]
		delete(c.waiter, msg.ID)
		c.waitMu.Unlock()
		if ch != nil {
			ch <- msg
			close(ch)
		}
	}
}

func (c *helperClient) send(msg wireClientMsg) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.conn.Write(raw)
	return err
}

func (c *helperClient) Exec(ctx context.Context, req ExecRequest) (ExecResult, error) {
	c.execMu.Lock()
	defer c.execMu.Unlock()

	select {
	case <-c.closed:
		return ExecResult{}, ErrSessionExpired
	default:
	}

	id := fmt.Sprintf("r%d", c.reqSeq.Add(1))
	ch := make(chan wireServerMsg, 1)
	c.waitMu.Lock()
	c.waiter[id] = ch
	c.waitMu.Unlock()
	defer func() {
		c.waitMu.Lock()
		delete(c.waiter, id)
		c.waitMu.Unlock()
	}()

	if err := c.send(wireClientMsg{Type: "exec", ID: id, Request: &req}); err != nil {
		return ExecResult{}, fmt.Errorf("send elevated command failed: %w", err)
	}

	select {
	case msg, ok := <-ch:
		if !ok {
			return ExecResult{}, ErrSessionExpired
		}
		var res ExecResult
		if msg.Result != nil {
			res = *msg.Result
		}
		if msg.Error != "" {
			return res, errors.New(msg.Error)
		}
		return res, nil
	case <-ctx.Done():
		_ = c.send(wireClientMsg{Type: "cancel", ID: id})
		// Give helper a brief moment to emit final result before returning cancel.
		select {
		case msg, ok := <-ch:
			if ok && msg.Result != nil {
				if msg.Error != "" {
					return *msg.Result, errors.New(msg.Error)
				}
				return *msg.Result, nil
			}
		case <-time.After(1500 * time.Millisecond):
		case <-c.closed:
		}
		return ExecResult{}, ErrCanceled
	case <-c.closed:
		return ExecResult{}, ErrSessionExpired
	}
}

func (c *helperClient) Alive() bool {
	select {
	case <-c.closed:
		return false
	default:
		return true
	}
}

func (c *helperClient) Close() error {
	c.closeOnce.Do(func() {
		_ = c.send(wireClientMsg{Type: "shutdown"})
		_ = c.conn.Close()
		close(c.closed)
		c.waitMu.Lock()
		for id, ch := range c.waiter {
			delete(c.waiter, id)
			close(ch)
		}
		c.waitMu.Unlock()
		if c.onClose != nil {
			c.onClose()
		}
	})
	return nil
}
