package mcprouter

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	defaultProtocolVersion = "2025-03-26"
	defaultInitTimeout     = 20 * time.Second
	defaultListTimeout     = 25 * time.Second
	defaultCallTimeout     = 50 * time.Second
	defaultIdleTimeout     = 10 * time.Minute
	maxRPCMessageBytes     = 16 << 20
)

var envVarRefRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)

// ToolSpec holds one tool definition as returned by a downstream MCP server.
type ToolSpec struct {
	Name        string          `json:"name"`
	Title       string          `json:"title,omitempty"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
	Annotations json.RawMessage `json:"annotations,omitempty"`
	Meta        json.RawMessage `json:"_meta,omitempty"`
}

// CachedServerCard is persisted to <libraryDir>/mcp-router-cache.json so initialize and View
// can show tool counts & summaries without cold-starting every downstream MCP server.
type CachedServerCard struct {
	Fingerprint string     `json:"fingerprint"`
	ServerTitle string     `json:"serverTitle,omitempty"`
	About       string     `json:"about,omitempty"`
	Tools       []ToolSpec `json:"tools,omitempty"`
	Status      string     `json:"status,omitempty"` // "ready" | "error"
	LastError   string     `json:"lastError,omitempty"`
	UpdatedAt   string     `json:"updatedAt,omitempty"`
}

func serverFingerprint(srv library.MCPServer) string {
	b, _ := json.Marshal(struct {
		Name           string            `json:"name"`
		Transport      string            `json:"transport"`
		Command        string            `json:"command,omitempty"`
		Args           []string          `json:"args,omitempty"`
		Env            map[string]string `json:"env,omitempty"`
		URL            string            `json:"url,omitempty"`
		Headers        map[string]string `json:"headers,omitempty"`
		StartupTimeout int               `json:"startupTimeout,omitempty"`
		CallTimeout    int               `json:"callTimeout,omitempty"`
	}{
		Name:           srv.Name,
		Transport:      srv.Transport,
		Command:        srv.Command,
		Args:           srv.Args,
		Env:            srv.Env,
		URL:            srv.URL,
		Headers:        srv.Headers,
		StartupTimeout: srv.StartupTimeout,
		CallTimeout:    srv.CallTimeout,
	})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

func expandEnvString(s string) string {
	return envVarRefRe.ReplaceAllStringFunc(s, func(match string) string {
		m := envVarRefRe.FindStringSubmatch(match)
		if len(m) != 2 {
			return match
		}
		if v, ok := os.LookupEnv(m[1]); ok {
			return v
		}
		return match
	})
}

type rpcReq struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcResp struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcErr         `json:"error,omitempty"`
}

type rpcErr struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcErr) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("MCP error %d: %s", e.Code, e.Message)
}

type mcpBackend struct {
	server      library.MCPServer
	fingerprint string

	mu          sync.Mutex
	lastUsed    time.Time
	tools       []ToolSpec
	toolsLoaded bool
	serverTitle string
	about       string

	// stdio transport state
	cmd       *exec.Cmd
	cancelCmd context.CancelFunc
	stdin     io.WriteCloser
	writeMu   sync.Mutex
	waiters   map[string]chan rpcResp
	closed    bool
	stderrBuf bytes.Buffer
	nextID    atomic.Int64

	// http transport state
	httpClient *http.Client
	sessionID  string
}

func newBackend(srv library.MCPServer) *mcpBackend {
	return &mcpBackend{
		server:      srv,
		fingerprint: serverFingerprint(srv),
		lastUsed:    time.Now(),
		waiters:     make(map[string]chan rpcResp),
		httpClient:  netproxy.NewHTTPClient(0),
	}
}

func (b *mcpBackend) touch() {
	b.mu.Lock()
	b.lastUsed = time.Now()
	b.mu.Unlock()
}

func (b *mcpBackend) idleSince() time.Time {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lastUsed
}

func (b *mcpBackend) initTimeout() time.Duration {
	if b.server.StartupTimeout > 0 {
		return time.Duration(b.server.StartupTimeout) * time.Second
	}
	return defaultInitTimeout
}

func (b *mcpBackend) callTimeout() time.Duration {
	if b.server.CallTimeout > 0 {
		return time.Duration(b.server.CallTimeout) * time.Second
	}
	return defaultCallTimeout
}

func (b *mcpBackend) ensureConnected(ctx context.Context) error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return errors.New("backend closed")
	}
	if b.server.Remote() {
		if b.sessionID != "" || b.toolsLoaded {
			b.mu.Unlock()
			return nil
		}
		b.mu.Unlock()
		return b.initRemote(ctx)
	}
	if b.cmd != nil {
		b.mu.Unlock()
		return nil
	}
	b.mu.Unlock()
	return b.startStdio(ctx)
}

func (b *mcpBackend) startStdio(ctx context.Context) error {
	b.mu.Lock()
	if b.cmd != nil {
		b.mu.Unlock()
		return nil
	}
	if b.closed {
		b.mu.Unlock()
		return errors.New("backend closed")
	}
	procCtx, cancel := context.WithCancel(context.Background())
	cmd := procutil.CommandContextTree(procCtx, b.server.Command, b.server.Args...)
	if home := procutil.HostHomeDir(); home != "" {
		cmd.Dir = home
	}
	env := os.Environ()
	for k, v := range b.server.Env {
		env = append(env, k+"="+expandEnvString(v))
	}
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		b.mu.Unlock()
		return fmt.Errorf("open stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		b.mu.Unlock()
		return fmt.Errorf("open stdout: %w", err)
	}
	b.stderrBuf.Reset()
	cmd.Stderr = &limitedWriter{buf: &b.stderrBuf, max: 4096}

	if err := cmd.Start(); err != nil {
		cancel()
		b.mu.Unlock()
		return fmt.Errorf("start %s: %w", b.server.Command, err)
	}
	b.cmd = cmd
	b.cancelCmd = cancel
	b.stdin = stdin
	b.mu.Unlock()

	go b.readStdioLoop(stdout, cmd)

	initCtx, initCancel := context.WithTimeout(ctx, b.initTimeout())
	defer initCancel()
	if err := b.handshake(initCtx); err != nil {
		b.resetStdio()
		return err
	}
	return nil
}

func (b *mcpBackend) readStdioLoop(r io.Reader, cmd *exec.Cmd) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), maxRPCMessageBytes)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var resp rpcResp
		if err := json.Unmarshal(line, &resp); err != nil {
			continue
		}
		if len(resp.ID) == 0 || string(resp.ID) == "null" {
			continue
		}
		key := normalizeIDKey(resp.ID)
		b.mu.Lock()
		ch, ok := b.waiters[key]
		if ok {
			delete(b.waiters, key)
		}
		b.mu.Unlock()
		if ok {
			ch <- resp
		}
	}
	_ = cmd.Wait()
	b.mu.Lock()
	if b.cmd == cmd {
		b.cmd = nil
		b.stdin = nil
		if b.cancelCmd != nil {
			b.cancelCmd()
			b.cancelCmd = nil
		}
		for k, ch := range b.waiters {
			delete(b.waiters, k)
			close(ch)
		}
	}
	b.mu.Unlock()
}

func (b *mcpBackend) resetStdio() {
	b.mu.Lock()
	cancel := b.cancelCmd
	stdin := b.stdin
	b.cmd = nil
	b.cancelCmd = nil
	b.stdin = nil
	for k, ch := range b.waiters {
		delete(b.waiters, k)
		close(ch)
	}
	b.mu.Unlock()
	if stdin != nil {
		_ = stdin.Close()
	}
	if cancel != nil {
		cancel()
	}
}

func (b *mcpBackend) initRemote(ctx context.Context) error {
	initCtx, cancel := context.WithTimeout(ctx, b.initTimeout())
	defer cancel()
	return b.handshake(initCtx)
}

func (b *mcpBackend) handshake(ctx context.Context) error {
	raw, err := b.roundTrip(ctx, "initialize", map[string]any{
		"protocolVersion": defaultProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "clowder-router", "version": "0.1.0"},
	})
	if err != nil {
		return err
	}
	var initRes struct {
		ServerInfo struct {
			Name        string `json:"name"`
			Title       string `json:"title"`
			Description string `json:"description"`
		} `json:"serverInfo"`
		Instructions string `json:"instructions"`
	}
	if json.Unmarshal(raw, &initRes) == nil {
		b.mu.Lock()
		b.serverTitle = strings.TrimSpace(initRes.ServerInfo.Title)
		about := strings.TrimSpace(initRes.ServerInfo.Description)
		if about == "" {
			about = firstLine(initRes.Instructions)
		}
		b.about = about
		b.mu.Unlock()
	}
	_ = b.notify(ctx, "notifications/initialized", map[string]any{})
	return nil
}

func (b *mcpBackend) roundTrip(ctx context.Context, method string, params any) (json.RawMessage, error) {
	b.touch()
	id := b.nextID.Add(1)
	req := rpcReq{
		JSONRPC: "2.0",
		ID:      id,
		Method:  method,
		Params:  params,
	}
	if b.server.Remote() {
		return b.httpRoundTrip(ctx, req)
	}
	return b.stdioRoundTrip(ctx, id, req)
}

func (b *mcpBackend) notify(ctx context.Context, method string, params any) error {
	req := rpcReq{
		JSONRPC: "2.0",
		Method:  method,
		Params:  params,
	}
	if b.server.Remote() {
		_, err := b.httpRoundTrip(ctx, req)
		return err
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return err
	}
	b.mu.Lock()
	stdin := b.stdin
	b.mu.Unlock()
	if stdin == nil {
		return errors.New("stdio process not running")
	}
	b.writeMu.Lock()
	_, err = stdin.Write(append(payload, '\n'))
	b.writeMu.Unlock()
	return err
}

func (b *mcpBackend) stdioRoundTrip(ctx context.Context, id int64, req rpcReq) (json.RawMessage, error) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	key := fmt.Sprintf("%d", id)
	ch := make(chan rpcResp, 1)

	b.mu.Lock()
	stdin := b.stdin
	if stdin == nil {
		b.mu.Unlock()
		return nil, errors.New("stdio process not running")
	}
	b.waiters[key] = ch
	b.mu.Unlock()

	b.writeMu.Lock()
	_, werr := stdin.Write(append(payload, '\n'))
	b.writeMu.Unlock()
	if werr != nil {
		b.mu.Lock()
		delete(b.waiters, key)
		b.mu.Unlock()
		return nil, werr
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			stderr := b.lastStderrLine()
			if stderr != "" {
				return nil, fmt.Errorf("process exited unexpectedly: %s", stderr)
			}
			return nil, errors.New("process exited unexpectedly")
		}
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-ctx.Done():
		b.mu.Lock()
		delete(b.waiters, key)
		b.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (b *mcpBackend) httpRoundTrip(ctx context.Context, req rpcReq) (json.RawMessage, error) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, b.server.URL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range b.server.Headers {
		httpReq.Header.Set(k, expandEnvString(v))
	}
	b.mu.Lock()
	sid := b.sessionID
	b.mu.Unlock()
	if sid != "" {
		httpReq.Header.Set("Mcp-Session-Id", sid)
	}

	resp, err := b.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if newSID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); newSID != "" {
		b.mu.Lock()
		b.sessionID = newSID
		b.mu.Unlock()
	}
	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRPCMessageBytes))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 240 {
			msg = msg[:240]
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		return parseSSEResponse(body)
	}
	var rpc rpcResp
	if err := json.Unmarshal(bytes.TrimSpace(body), &rpc); err != nil {
		return nil, fmt.Errorf("invalid JSON-RPC response: %w", err)
	}
	if rpc.Error != nil {
		return nil, rpc.Error
	}
	return rpc.Result, nil
}

func parseSSEResponse(body []byte) (json.RawMessage, error) {
	sc := bufio.NewScanner(bytes.NewReader(body))
	sc.Buffer(make([]byte, 64*1024), maxRPCMessageBytes)
	var lastResult json.RawMessage
	var lastErr error
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var rpc rpcResp
		if err := json.Unmarshal([]byte(data), &rpc); err != nil {
			continue
		}
		if rpc.Error != nil {
			lastErr = rpc.Error
		}
		if len(rpc.Result) > 0 {
			lastResult = rpc.Result
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	if len(lastResult) > 0 {
		return lastResult, nil
	}
	return nil, errors.New("empty SSE response")
}

func (b *mcpBackend) listTools(ctx context.Context, forceRefresh bool) ([]ToolSpec, string, string, error) {
	b.mu.Lock()
	if b.toolsLoaded && !forceRefresh {
		out := append([]ToolSpec(nil), b.tools...)
		title, about := b.serverTitle, b.about
		b.mu.Unlock()
		return out, title, about, nil
	}
	b.mu.Unlock()

	listCtx, cancel := context.WithTimeout(ctx, defaultListTimeout)
	defer cancel()
	if err := b.ensureConnected(listCtx); err != nil {
		return nil, "", "", err
	}

	var all []ToolSpec
	cursor := ""
	for page := 0; page < 16; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := b.roundTrip(listCtx, "tools/list", params)
		if err != nil {
			// If stdio died mid-call, drop handle so next attempt restarts cleanly.
			if !b.server.Remote() {
				b.resetStdio()
			}
			return nil, "", "", err
		}
		var res struct {
			Tools      []ToolSpec `json:"tools"`
			NextCursor string     `json:"nextCursor"`
		}
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, "", "", fmt.Errorf("parse tools/list: %w", err)
		}
		all = append(all, res.Tools...)
		if strings.TrimSpace(res.NextCursor) == "" {
			break
		}
		cursor = res.NextCursor
	}

	b.mu.Lock()
	b.tools = append([]ToolSpec(nil), all...)
	b.toolsLoaded = true
	title, about := b.serverTitle, b.about
	b.mu.Unlock()
	return all, title, about, nil
}

func (b *mcpBackend) callTool(ctx context.Context, toolName string, args json.RawMessage) (json.RawMessage, error) {
	callCtx, cancel := context.WithTimeout(ctx, b.callTimeout())
	defer cancel()
	if err := b.ensureConnected(callCtx); err != nil {
		return nil, err
	}
	var parsedArgs any = map[string]any{}
	if len(bytes.TrimSpace(args)) > 0 {
		_ = json.Unmarshal(args, &parsedArgs)
	}
	raw, err := b.roundTrip(callCtx, "tools/call", map[string]any{
		"name":      toolName,
		"arguments": parsedArgs,
	})
	if err != nil {
		if !b.server.Remote() {
			// Restart transparently on next call if process died.
			b.mu.Lock()
			dead := b.cmd == nil
			b.mu.Unlock()
			if dead {
				b.resetStdio()
			}
		}
		return nil, err
	}
	return raw, nil
}

func (b *mcpBackend) close() {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	b.resetStdio()
}

func (b *mcpBackend) lastStderrLine() string {
	b.mu.Lock()
	raw := b.stderrBuf.String()
	b.mu.Unlock()
	lines := strings.Split(strings.TrimSpace(raw), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			return l
		}
	}
	return ""
}

func normalizeIDKey(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if strings.HasPrefix(s, "\"") && strings.HasSuffix(s, "\"") {
		var str string
		if json.Unmarshal(raw, &str) == nil {
			return str
		}
	}
	return s
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimSpace(s)
	if len(s) > 160 {
		s = cutUTF8(s, 160)
	}
	return s
}

type limitedWriter struct {
	buf *bytes.Buffer
	max int
	mu  sync.Mutex
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.buf.Len() < w.max {
		rem := w.max - w.buf.Len()
		if len(p) > rem {
			_, _ = w.buf.Write(p[:rem])
		} else {
			_, _ = w.buf.Write(p)
		}
	}
	return len(p), nil
}
