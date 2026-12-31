package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	defaultCodexInitTimeout   = 15 * time.Second
	defaultCodexResumeTimeout = 120 * time.Second
)

// CodexRunner invokes `codex app-server --stdio` (JSON-RPC 2.0) so active turns
// natively support mid-turn `turn/steer` injection without interrupting execution.
type CodexRunner struct {
	Binary        string        // defaults to "codex"
	Args          []string      // optional override for tests; defaults to app-server --stdio
	InitTimeout   time.Duration // optional initialize/config/start timeout (default 15s)
	ResumeTimeout time.Duration // optional thread/resume timeout for large rollouts (default 120s)
}

type codexAppServerHandle struct {
	events <-chan Event
	conn   *jsonrpcConn

	stateMu      sync.Mutex
	threadID     string
	activeTurnID string
}

type codexRunSession struct {
	ctx           context.Context
	procCancel    context.CancelFunc
	initTimeout   time.Duration
	resumeTimeout time.Duration
	eventsCh      chan Event
	handle        *codexAppServerHandle
	parser        *codexAppServerParser

	sawError    atomic.Bool
	sawTurnDone atomic.Bool
	connRef     atomic.Pointer[jsonrpcConn]

	turnDoneCh    chan struct{}
	turnDoneOnce  sync.Once
	exitCloseOnce sync.Once
}

func (h *codexAppServerHandle) Events() <-chan Event { return h.events }

func isCodexLocalImageMIME(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
		return true
	default:
		return false
	}
}

func buildCodexUserInput(text string, attachments []Attachment) []map[string]any {
	items := make([]map[string]any, 0, 1+len(attachments))
	for _, att := range attachments {
		if att.IsImage && strings.TrimSpace(att.Path) != "" && isCodexLocalImageMIME(att.MimeType) {
			items = append(items, map[string]any{
				"type": "localImage",
				"path": att.Path,
			})
		}
	}
	items = append(items, map[string]any{
		"type": "text",
		"text": text,
	})
	return items
}

func (h *codexAppServerHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	h.stateMu.Lock()
	threadID := h.threadID
	turnID := h.activeTurnID
	h.stateMu.Unlock()

	if threadID == "" || turnID == "" {
		return ErrSteerClosed
	}

	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	_, err := h.conn.Call(steerCtx, "turn/steer", map[string]any{
		"threadId":       threadID,
		"expectedTurnId": turnID,
		"input":          buildCodexUserInput(text, attachments),
	})
	return err
}

func (s *codexRunSession) emit(ev Event) {
	if ev.Kind == EventError {
		s.sawError.Store(true)
	}
	emitEventUnlessCanceled(s.ctx, s.eventsCh, ev)
}

func (s *codexRunSession) emitFinal(ev Event) {
	if ev.Kind == EventError {
		s.sawError.Store(true)
	}
	emitTerminalEvent(s.eventsCh, ev)
}

func (s *codexRunSession) markTurnDone() {
	s.turnDoneOnce.Do(func() { close(s.turnDoneCh) })
}

func (s *codexRunSession) closeEventsOnce() {
	s.exitCloseOnce.Do(func() { close(s.eventsCh) })
}

func (s *codexRunSession) abortConn(conn *jsonrpcConn) {
	conn.SnapshotTree()
	conn.Kill()
	s.procCancel()
	conn.Close()
	conn.WaitReaderTimeout(2 * time.Second)
}

func (s *codexRunSession) jsonrpcHandlers() jsonrpcHandlers {
	return jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, _ string, _ json.RawMessage) {
			if c := s.connRef.Load(); c != nil {
				// Auto-accept approval fallback so headless runs never deadlock.
				_ = c.ReplyResult(id, map[string]any{"decision": "accept"})
			}
		},
		OnNotification: s.onNotification,
		OnExit:         s.onExit,
	}
}

func (s *codexRunSession) onNotification(method string, params json.RawMessage) bool {
	if s.ctx.Err() != nil {
		return false
	}
	if method == "turn/started" {
		var ts struct {
			ThreadID string `json:"threadId"`
			Turn     struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &ts) == nil && ts.Turn.ID != "" {
			s.handle.stateMu.Lock()
			if s.sawTurnDone.Load() || (s.handle.threadID != "" && ts.ThreadID != "" && ts.ThreadID != s.handle.threadID) {
				s.handle.stateMu.Unlock()
				return false
			}
			if s.handle.threadID == "" && ts.ThreadID != "" {
				s.handle.threadID = ts.ThreadID
			}
			s.handle.activeTurnID = ts.Turn.ID
			s.handle.stateMu.Unlock()
			s.parser.SetRootTurn(ts.Turn.ID)
		}
		return false
	}
	done := s.parser.HandleNotification(method, params, s.emit)
	if done {
		s.sawTurnDone.Store(true)
		s.handle.stateMu.Lock()
		s.handle.activeTurnID = ""
		s.handle.stateMu.Unlock()
		s.markTurnDone()
		return true
	}
	return false
}

func (s *codexRunSession) onExit(waitErr error) {
	s.markTurnDone()
	s.procCancel()
	defer s.closeEventsOnce()
	if s.ctx.Err() != nil {
		s.emitFinal(Event{Kind: EventError, Err: "已取消执行"})
		s.emitFinal(Event{Kind: EventDone})
		return
	}
	if !s.sawError.Load() && !s.sawTurnDone.Load() {
		msg := "codex 进程未返回回合结束信号即提前退出"
		if waitErr != nil {
			msg = waitErr.Error()
		}
		if c := s.connRef.Load(); c != nil {
			if tail := c.StderrTail(); tail != "" {
				msg = fmt.Sprintf("%s: %s", msg, tail)
			}
		}
		s.emitFinal(Event{Kind: EventError, Err: msg})
	}
	s.emitFinal(Event{Kind: EventDone})
}

func (r *CodexRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "codex"
		if p, ok := resolveCodexBinaryPath(); ok {
			bin = p
		}
	}

	initTimeout := r.InitTimeout
	if initTimeout <= 0 {
		initTimeout = defaultCodexInitTimeout
	}
	resumeTimeout := r.ResumeTimeout
	if resumeTimeout <= 0 {
		resumeTimeout = max(initTimeout, defaultCodexResumeTimeout)
	}

	eventsCh := make(chan Event, 64)
	procCtx, procCancel := context.WithCancel(context.Background())
	sess := &codexRunSession{
		ctx:           ctx,
		procCancel:    procCancel,
		initTimeout:   initTimeout,
		resumeTimeout: resumeTimeout,
		eventsCh:      eventsCh,
		handle:        &codexAppServerHandle{events: eventsCh},
		parser:        &codexAppServerParser{isResume: req.SessionID != "", streamedItems: map[string]bool{}},
		turnDoneCh:    make(chan struct{}),
	}

	args := r.Args
	if len(args) == 0 {
		args = []string{"app-server", "--stdio"}
	}
	conn, err := startJSONRPCConn(procCtx, bin, args, req.Cwd, sanitizeEnvForRequest(req), nil, sess.jsonrpcHandlers())
	if err != nil {
		procCancel()
		return nil, err
	}
	sess.connRef.Store(conn)
	sess.handle.conn = conn
	guard := armStartupCancelProtection(ctx, conn, procCancel, func() {
		sess.handle.stateMu.Lock()
		tid, turnID := sess.handle.threadID, sess.handle.activeTurnID
		sess.handle.stateMu.Unlock()
		if tid == "" || turnID == "" {
			return
		}
		intCtx, intCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer intCancel()
		_, _ = conn.Call(intCtx, "turn/interrupt", map[string]any{"threadId": tid, "turnId": turnID})
	})
	defer guard.close()

	// Handshake: initialize -> initialized -> thread/resume|start -> turn/start,
	// each with its own timeout so loading a large rollout never starves initialize or turn/start.
	threadID, threadParams, err := sess.handshakeAndStartThread(conn, req)
	if err != nil {
		sess.abortConn(conn)
		return nil, err
	}
	turnCtx, turnCancel := context.WithTimeout(ctx, sess.initTimeout)
	err = sess.startTurn(turnCtx, conn, req, threadID, threadParams)
	turnCancel()
	if err != nil {
		sess.abortConn(conn)
		return nil, err
	}
	if ctx.Err() != nil {
		sess.abortConn(conn)
		return nil, ctx.Err()
	}
	guard.close()

	go sess.watchLifecycle(conn)
	return sess.handle, nil
}

func (s *codexRunSession) handshakeAndStartThread(conn *jsonrpcConn, req RunRequest) (string, map[string]any, error) {
	initCtx, initCancel := context.WithTimeout(s.ctx, s.initTimeout)
	defer initCancel()

	if _, err := conn.Call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{
			"name":    "clowder",
			"version": "2.0",
		},
	}); err != nil {
		return "", nil, fmt.Errorf("codex initialize: %w", enrichCodexConfigLoadError(err, req))
	}
	if err := conn.Notify("initialized", nil); err != nil {
		return "", nil, fmt.Errorf("codex initialized: %w", err)
	}

	threadParams, err := buildCodexThreadParams(initCtx, conn, req)
	if err != nil {
		return "", nil, err
	}

	threadRaw, err := s.callThreadStartOrResume(conn, req, threadParams)
	if err != nil {
		return "", nil, err
	}

	var threadResp struct {
		ServiceTier     string `json:"serviceTier"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
		Thread          struct {
			ID    string `json:"id"`
			Model string `json:"model"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(threadRaw, &threadResp); err != nil || threadResp.Thread.ID == "" {
		return "", nil, fmt.Errorf("codex thread start: missing thread id")
	}
	if req.SessionID != "" && threadResp.Thread.ID != req.SessionID {
		return "", nil, fmt.Errorf("%w: codex thread/resume returned mismatched id %s (want %s)", ErrSessionExpired, threadResp.Thread.ID, req.SessionID)
	}

	resolvedModel := strings.TrimSpace(threadResp.Model)
	if resolvedModel == "" {
		resolvedModel = strings.TrimSpace(threadResp.Thread.Model)
	}
	s.handle.stateMu.Lock()
	s.handle.threadID = threadResp.Thread.ID
	s.handle.stateMu.Unlock()
	s.parser.SetRootThread(threadResp.Thread.ID)

	s.emit(Event{
		Kind:            EventSessionInit,
		SessionID:       threadResp.Thread.ID,
		Model:           resolvedModel,
		ReasoningEffort: strings.TrimSpace(threadResp.ReasoningEffort),
		ServiceTier:     &threadResp.ServiceTier,
	})
	return threadResp.Thread.ID, threadParams, nil
}

func buildCodexThreadParams(initCtx context.Context, conn *jsonrpcConn, req RunRequest) (map[string]any, error) {
	threadParams := map[string]any{
		"approvalPolicy": "never",
		"sandbox":        "danger-full-access",
	}
	if req.Cwd != "" {
		threadParams["cwd"] = req.Cwd
	}
	if req.Model != "" {
		threadParams["model"] = req.Model
	}
	if req.CodexServiceTier == "priority" || req.CodexServiceTier == "default" {
		threadParams["serviceTier"] = req.CodexServiceTier
	} else if req.SessionID != "" && req.CodexServiceTier == "" {
		// Omitting serviceTier on resume retains the thread's previous override.
		raw, err := conn.Call(initCtx, "config/read", map[string]any{})
		if err != nil {
			return nil, fmt.Errorf("codex config/read: %w", enrichCodexConfigLoadError(err, req))
		}
		var result struct {
			Config struct {
				ServiceTier *string `json:"service_tier"`
			} `json:"config"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return nil, fmt.Errorf("decode codex config/read: %w", err)
		}
		threadParams["serviceTier"] = result.Config.ServiceTier
	}
	if strings.TrimSpace(req.SystemPrompt) != "" {
		threadParams["developerInstructions"] = req.SystemPrompt
	}
	if cfg := buildCodexShellEnvConfig(req); len(cfg) > 0 {
		threadParams["config"] = cfg
	}
	return threadParams, nil
}

func (s *codexRunSession) callThreadStartOrResume(conn *jsonrpcConn, req RunRequest, threadParams map[string]any) (json.RawMessage, error) {
	if req.SessionID != "" {
		s.handle.stateMu.Lock()
		s.handle.threadID = req.SessionID
		s.handle.stateMu.Unlock()
		s.parser.SetRootThread(req.SessionID)
		resumeParams := map[string]any{
			"threadId":     req.SessionID,
			"excludeTurns": true,
		}
		for k, v := range threadParams {
			resumeParams[k] = v
		}
		resumeCtx, resumeCancel := context.WithTimeout(s.ctx, s.resumeTimeout)
		threadRaw, err := conn.Call(resumeCtx, "thread/resume", resumeParams)
		resumeCancel()
		if err != nil {
			if s.ctx.Err() != nil {
				return nil, s.ctx.Err()
			}
			// Only signal ErrSessionExpired when the server explicitly reports a missing,
			// expired, or invalid thread/rollout; timeouts, crashes, config/auth/quota/5xx
			// errors must preserve the persisted session binding for retry or human choice.
			if isResumeRPCSessionMissing(err, false) {
				return nil, fmt.Errorf("%w: codex thread/resume %s: %w", ErrSessionExpired, req.SessionID, err)
			}
			enriched := enrichCodexConfigLoadError(err, req)
			if errors.Is(enriched, ErrSteerClosed) {
				if tail := strings.TrimSpace(conn.StderrTail()); tail != "" {
					return nil, fmt.Errorf("codex thread/resume %s: %s (%w)", req.SessionID, tail, enriched)
				}
			}
			return nil, fmt.Errorf("codex thread/resume %s: %w", req.SessionID, enriched)
		}
		return threadRaw, nil
	}
	startCtx, startCancel := context.WithTimeout(s.ctx, s.initTimeout)
	threadRaw, err := conn.Call(startCtx, "thread/start", threadParams)
	startCancel()
	if err != nil {
		return nil, fmt.Errorf("codex thread start: %w", enrichCodexConfigLoadError(err, req))
	}
	return threadRaw, nil
}

func (s *codexRunSession) startTurn(initCtx context.Context, conn *jsonrpcConn, req RunRequest, threadID string, threadParams map[string]any) error {
	turnParams := map[string]any{
		"threadId":       threadID,
		"approvalPolicy": "never",
		"input":          buildCodexUserInput(req.Prompt, req.Attachments),
	}
	if req.Cwd != "" {
		turnParams["cwd"] = req.Cwd
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		turnParams["effort"] = effort
	}
	if tier, ok := threadParams["serviceTier"]; ok {
		turnParams["serviceTier"] = tier
	}

	turnCh, cleanupTurn, err := conn.startCall("turn/start", turnParams, func(resp *rpcResponse) {
		// Bind the turn before the reader dispatches any subsequent usage notification.
		var turnResp struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(resp.Result, &turnResp) == nil && turnResp.Turn.ID != "" {
			s.handle.stateMu.Lock()
			if !s.sawTurnDone.Load() {
				s.handle.activeTurnID = turnResp.Turn.ID
			}
			s.handle.stateMu.Unlock()
			s.parser.SetRootTurn(turnResp.Turn.ID)
		}
	})
	if err == nil {
		select {
		case resp := <-turnCh:
			if resp.closed {
				err = ErrSteerClosed
			} else if resp.Err != "" {
				err = errors.New(resp.Err)
			}
		case <-initCtx.Done():
			cleanupTurn()
			err = initCtx.Err()
		}
	}
	if err != nil {
		return fmt.Errorf("codex turn start: %w", err)
	}
	return nil
}

// Coordinate graceful turn/interrupt before killing the full process tree on cancel.
func (s *codexRunSession) watchLifecycle(conn *jsonrpcConn) {
	select {
	case <-s.ctx.Done():
		conn.SnapshotTree()
		s.handle.stateMu.Lock()
		tid := s.handle.threadID
		turnID := s.handle.activeTurnID
		s.handle.stateMu.Unlock()
		if tid != "" && turnID != "" {
			// Bounded polite interrupt runs independently so a blocked stdin write
			// can never delay process-tree teardown.
			go func() {
				intCtx, intCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
				_, _ = conn.Call(intCtx, "turn/interrupt", map[string]any{
					"threadId": tid,
					"turnId":   turnID,
				})
				intCancel()
			}()
		}
		grace := time.NewTimer(cancelGracePeriod)
		select {
		case <-s.turnDoneCh:
			grace.Stop()
		case <-grace.C:
		}
		conn.Kill()
		s.procCancel()
		conn.Close()
		if !conn.WaitReaderTimeout(2 * time.Second) {
			s.emitFinal(Event{Kind: EventError, Err: "已取消执行"})
			s.emitFinal(Event{Kind: EventDone})
			s.closeEventsOnce()
		}
	case <-s.turnDoneCh:
		if !conn.WaitReaderTimeout(500 * time.Millisecond) {
			conn.SnapshotTree()
			conn.Kill()
			s.procCancel()
			conn.Close()
			conn.WaitReaderTimeout(2 * time.Second)
		}
	}
}

func resolveCodexBinaryPath() (string, bool) {
	if p, ok := ResolveCLIBinary("codex"); ok {
		return p, true
	}
	return platformCodexDesktopBinary(strings.TrimSpace(os.Getenv("CODEX_DESKTOP_ROOT")))
}

// IsCodexDesktopPath reports whether binPath is a bundled Codex Desktop binary.
func IsCodexDesktopPath(binPath string) bool {
	normalize := func(p string) string {
		if r, err := procutil.EvalPath(p); err == nil {
			p = r
		}
		return strings.ToLower(filepath.ToSlash(filepath.Clean(strings.ReplaceAll(p, `\`, "/"))))
	}
	s := normalize(binPath)
	dir, ok := strings.CutSuffix(s, "/app/resources/codex.exe")
	if ok {
		if strings.HasPrefix(filepath.Base(dir), "openai.codex_") {
			return true
		}
	} else if dir, ok = strings.CutSuffix(s, "/contents/resources/codex"); ok && filepath.Base(dir) == "codex.app" {
		return true
	}
	if !ok {
		return false
	}
	envRoot := strings.TrimSpace(os.Getenv("CODEX_DESKTOP_ROOT"))
	return envRoot != "" && !isCodexPrimaryRuntimeDir(dir) && dir == normalize(envRoot)
}

func isCodexPrimaryRuntimeDir(dir string) bool {
	return strings.HasPrefix(strings.ToLower(filepath.Base(dir)), "openai.codexprimaryruntime.")
}
