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
// It enforces singleShot and maxLifetime independently and cancels any in-flight command
// immediately upon cancel/shutdown message, context cancellation, or peer disconnect (EOF).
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
	var singleShotUsed bool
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
			activeMu.Lock()
			if singleShot && singleShotUsed {
				activeMu.Unlock()
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: "单次提权助手仅允许执行一条命令"})
				cancelServe()
				wg.Wait()
				return nil
			}
			if activeCancel != nil {
				activeMu.Unlock()
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: "已有管理员命令正在执行，请稍后再试"})
				continue
			}
			if msg.Request == nil {
				if singleShot {
					singleShotUsed = true
				}
				activeMu.Unlock()
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: "missing exec request"})
				if singleShot {
					time.AfterFunc(2*time.Second, cancelServe)
				}
				continue
			}
			req, err := NormalizeRequest(*msg.Request)
			if err != nil {
				if singleShot {
					singleShotUsed = true
				}
				activeMu.Unlock()
				_ = writeJSON(wireServerMsg{Type: "result", ID: msg.ID, Error: err.Error()})
				if singleShot {
					time.AfterFunc(2*time.Second, cancelServe)
				}
				continue
			}
			cmdCtx, cmdCancel := context.WithTimeout(serveCtx, req.Timeout)
			activeID = msg.ID
			activeCancel = cmdCancel
			if singleShot {
				singleShotUsed = true
			}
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
// Commands are strictly serialized over the exclusive pipe, so a single result
// channel suffices without a multi-request waiter table.
type helperClient struct {
	conn      io.ReadWriteCloser
	writeMu   sync.Mutex
	execMu    sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}
	resCh     chan wireServerMsg
	reqSeq    atomic.Uint64
	onClose   func()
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
		resCh:   make(chan wireServerMsg, 1),
		onClose: onClose,
	}
	go c.readLoop(scanner)
	return c, hello, nil
}

func (c *helperClient) readLoop(scanner *bufio.Scanner) {
	defer func() {
		close(c.resCh)
		c.Close()
	}()
	for scanner.Scan() {
		var msg wireServerMsg
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		if msg.Type != "result" || msg.ID == "" {
			continue
		}
		select {
		case c.resCh <- msg:
		case <-c.closed:
			return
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

// Exec runs one serialized command over the pipe. If beforeSend is non-nil, it is
// evaluated AFTER acquiring execMu so queued callers re-verify session expiry and
// cancellation before anything is dispatched to the helper.
func (c *helperClient) Exec(ctx context.Context, req ExecRequest, beforeSend func() error) (ExecResult, error) {
	c.execMu.Lock()
	defer c.execMu.Unlock()

	if err := ctx.Err(); err != nil {
		return ExecResult{}, ErrCanceled
	}
	select {
	case <-c.closed:
		return ExecResult{}, ErrSessionExpired
	default:
	}
	if beforeSend != nil {
		if err := beforeSend(); err != nil {
			return ExecResult{}, err
		}
	}

	// Drain any stale late result from a previously canceled command.
	for {
		select {
		case _, ok := <-c.resCh:
			if !ok {
				return ExecResult{}, ErrSessionExpired
			}
		default:
			goto ready
		}
	}
ready:
	id := fmt.Sprintf("r%d", c.reqSeq.Add(1))
	if err := c.send(wireClientMsg{Type: "exec", ID: id, Request: &req}); err != nil {
		return ExecResult{}, ErrSessionExpired
	}

	for {
		select {
		case msg, ok := <-c.resCh:
			if !ok {
				return ExecResult{}, ErrSessionExpired
			}
			if msg.ID != id {
				continue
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
			// Send best-effort cancel without blocking indefinitely if the peer is wedged.
			go func() { _ = c.send(wireClientMsg{Type: "cancel", ID: id}) }()
			select {
			case msg, ok := <-c.resCh:
				if ok && msg.ID == id && msg.Result != nil {
					if errors.Is(ctx.Err(), context.Canceled) {
						return *msg.Result, ErrCanceled
					}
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
}

func (c *helperClient) Alive() bool {
	select {
	case <-c.closed:
		return false
	default:
		return true
	}
}

// Close closes the underlying pipe immediately without writing on the pipe first,
// guaranteeing Close never blocks when a peer stops reading. Pipe EOF triggers
// immediate helper shutdown and child Job Object termination.
func (c *helperClient) Close() error {
	c.closeOnce.Do(func() {
		close(c.closed)
		_ = c.conn.Close()
		if c.onClose != nil {
			c.onClose()
		}
	})
	return nil
}
