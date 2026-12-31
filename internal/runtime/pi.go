package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const maxPiInlineImageBytes = 4 * 1024 * 1024

// PiRunner invokes `pi --mode rpc` directly using Pi's native JSONL RPC protocol,
// supporting session persistence, live model/thinking probing, inline images, and mid-turn Steer().
type PiRunner struct {
	Binary       string        // defaults to "pi"
	SessionDir   string        // optional override for --session-dir
	Args         []string      // optional override for tests
	stateTimeout time.Duration // optional override for initial get_state timeout in tests
}

type piRPCResponse struct {
	Success bool
	Error   string
	Data    json.RawMessage
}

type piRunHandle struct {
	events <-chan Event
	proc   *managedProcess

	writeMu sync.Mutex
	stdin   io.WriteCloser
	closed  atomic.Bool

	pendingMu     sync.Mutex
	pending       map[string]chan piRPCResponse
	pendingClosed bool
	nextID        atomic.Int64
}

type piRunSession struct {
	ctx          context.Context
	proc         *managedProcess
	procCancel   context.CancelFunc
	handle       *piRunHandle
	parser       *piEventParser
	eventsCh     chan Event
	readerDone   chan struct{}
	settledCh    chan struct{}
	stateTimeout time.Duration
	settleOnce   sync.Once
	sawError     atomic.Bool
	// State recovery can publish concurrently with EOF or the cancellation fallback.
	eventsMu     sync.RWMutex
	eventsClosed bool
}

func (h *piRunHandle) Events() <-chan Event { return h.events }

func (h *piRunHandle) SnapshotTree() {
	if h != nil && h.proc != nil {
		h.proc.snapshotTree()
	}
}

func (h *piRunHandle) Close() {
	if h != nil {
		h.closeStdin()
	}
}

func (h *piRunHandle) Kill() {
	if h != nil && h.proc != nil {
		h.proc.killNow()
	}
}

func (h *piRunHandle) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')

	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	if h.closed.Load() || h.stdin == nil {
		return ErrSteerClosed
	}
	_, err = h.stdin.Write(b)
	return err
}

func (h *piRunHandle) closeStdin() {
	// Do not wait on writeMu: a Steer/abort write may be stuck on a full pipe.
	if h.closed.CompareAndSwap(false, true) && h.stdin != nil {
		_ = h.stdin.Close()
	}

	h.pendingMu.Lock()
	h.pendingClosed = true
	for id, ch := range h.pending {
		select {
		case ch <- piRPCResponse{Success: false, Error: ErrSteerClosed.Error()}:
		default:
		}
		delete(h.pending, id)
	}
	h.pendingMu.Unlock()
}

func (h *piRunHandle) request(ctx context.Context, cmdType string, fields map[string]any) (piRPCResponse, error) {
	id := fmt.Sprintf("clowder-%d", h.nextID.Add(1))
	ch := make(chan piRPCResponse, 1)

	h.pendingMu.Lock()
	if h.pendingClosed {
		h.pendingMu.Unlock()
		return piRPCResponse{}, ErrSteerClosed
	}
	h.pending[id] = ch
	h.pendingMu.Unlock()

	payload := map[string]any{
		"id":   id,
		"type": cmdType,
	}
	for k, v := range fields {
		payload[k] = v
	}
	if err := h.writeJSON(payload); err != nil {
		h.pendingMu.Lock()
		delete(h.pending, id)
		h.pendingMu.Unlock()
		return piRPCResponse{}, err
	}

	select {
	case resp := <-ch:
		if !resp.Success {
			msg := resp.Error
			if msg == "" {
				msg = fmt.Sprintf("pi rpc %s rejected", cmdType)
			}
			return resp, errors.New(msg)
		}
		return resp, nil
	case <-ctx.Done():
		h.pendingMu.Lock()
		delete(h.pending, id)
		h.pendingMu.Unlock()
		return piRPCResponse{}, ctx.Err()
	}
}

func (h *piRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	fields := map[string]any{"message": text}
	if imgs := buildPiInlineImages(attachments); len(imgs) > 0 {
		fields["images"] = imgs
	}
	_, err := h.request(steerCtx, "steer", fields)
	return err
}

func buildPiInlineImages(attachments []Attachment) []map[string]any {
	var imgs []map[string]any
	for _, att := range attachments {
		if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
			continue
		}
		info, err := os.Stat(att.Path)
		if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxPiInlineImageBytes {
			continue
		}
		raw, err := os.ReadFile(att.Path)
		if err != nil {
			continue
		}
		imgs = append(imgs, map[string]any{
			"type":     "image",
			"mimeType": strings.ToLower(strings.TrimSpace(att.MimeType)),
			"data":     base64.StdEncoding.EncodeToString(raw),
		})
	}
	return imgs
}

func defaultPiSessionDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "clowder-pi-sessions")
	}
	return filepath.Join(home, ".clowder", "pi-sessions")
}

func buildPiArgs(req RunRequest, sessionDir, sysPromptFile string) []string {
	args := []string{"--mode", "rpc"}
	if sessionDir != "" {
		args = append(args, "--session-dir", sessionDir)
	}
	if req.SessionID != "" {
		args = append(args, "--session-id", req.SessionID)
	}
	if model := strings.TrimSpace(req.Model); model != "" {
		args = append(args, "--model", model)
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		args = append(args, "--thinking", effort)
	}
	if sysPromptFile != "" {
		args = append(args, "--append-system-prompt", sysPromptFile)
	}
	return args
}

func writePiSystemPromptFile(sysPrompt string) (string, error) {
	if strings.TrimSpace(sysPrompt) == "" {
		return "", nil
	}
	f, err := os.CreateTemp("", "clowder-pi-sys-*.md")
	if err != nil {
		return "", fmt.Errorf("create pi system prompt file: %w", err)
	}
	tmpPath := f.Name()
	if _, err := f.WriteString(sysPrompt); err != nil {
		_ = f.Close()
		_ = procutil.Remove(tmpPath)
		return "", err
	}
	_ = f.Close()
	return tmpPath, nil
}

func (r *PiRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "pi"
	}

	sessionDir := r.SessionDir
	if sessionDir == "" {
		sessionDir = defaultPiSessionDir()
	}
	_ = os.MkdirAll(sessionDir, 0o755)

	tmpPath, err := writePiSystemPromptFile(req.SystemPrompt)
	if err != nil {
		return nil, err
	}

	args := buildPiArgs(req, sessionDir, tmpPath)
	if len(r.Args) > 0 {
		args = r.Args
	}
	env := sanitizeEnvForRequest(req)
	procCtx, procCancel := context.WithCancel(context.Background())
	proc, err := startManagedProcess(procCtx, bin, args, req.Cwd, env, func() {
		if tmpPath != "" {
			_ = procutil.Remove(tmpPath)
		}
	})
	if err != nil {
		procCancel()
		return nil, err
	}

	eventsCh := make(chan Event, 64)
	handle := &piRunHandle{
		events:  eventsCh,
		stdin:   proc.stdin,
		proc:    proc,
		pending: map[string]chan piRPCResponse{},
	}
	sess := &piRunSession{
		ctx:          ctx,
		proc:         proc,
		procCancel:   procCancel,
		handle:       handle,
		parser:       &piEventParser{},
		eventsCh:     eventsCh,
		readerDone:   make(chan struct{}),
		settledCh:    make(chan struct{}),
		stateTimeout: r.stateTimeout,
	}
	guard := armStartupCancelProtection(ctx, handle, procCancel, func() {
		abortCtx, cancel := context.WithTimeout(context.Background(), cancelGracePeriod)
		defer cancel()
		_, _ = handle.request(abortCtx, "abort", nil)
	})
	defer guard.close()

	go sess.runReaderLoop()

	haveSession := sess.captureState()
	if !haveSession && req.SessionID != "" {
		sess.emit(Event{Kind: EventSessionInit, SessionID: req.SessionID})
		haveSession = true
	}

	promptErr := sess.sendInitialPrompt(req)
	if promptErr != nil {
		return nil, promptErr
	}

	if !haveSession && sess.isActive() {
		// Let Run return so the caller can drain events while Pi answers get_state.
		go sess.captureState()
	}
	if ctx.Err() != nil {
		handle.SnapshotTree()
		handle.Kill()
		procCancel()
		handle.Close()
		return nil, ctx.Err()
	}
	guard.close()

	go sess.watchCancel()
	return handle, nil
}

func (s *piRunSession) markSettled() {
	s.settleOnce.Do(func() { close(s.settledCh) })
}

func (s *piRunSession) isActive() bool {
	select {
	case <-s.settledCh:
		return false
	case <-s.ctx.Done():
		return false
	default:
		return true
	}
}

func (s *piRunSession) send(ev Event, terminal bool) {
	s.eventsMu.RLock()
	defer s.eventsMu.RUnlock()
	if s.eventsClosed {
		return
	}
	if ev.Kind == EventError {
		s.sawError.Store(true)
	}
	if terminal {
		emitTerminalEvent(s.eventsCh, ev)
		return
	}
	select {
	case s.eventsCh <- ev:
	case <-s.ctx.Done():
	case <-s.settledCh:
	}
}

func (s *piRunSession) emit(ev Event)      { s.send(ev, false) }
func (s *piRunSession) emitFinal(ev Event) { s.send(ev, true) }

func (s *piRunSession) finishEvents() {
	s.markSettled()
	s.eventsMu.Lock()
	defer s.eventsMu.Unlock()
	if !s.eventsClosed {
		s.eventsClosed = true
		close(s.eventsCh)
	}
}

func (s *piRunSession) runReaderLoop() {
	defer close(s.readerDone)
	defer s.finishEvents()
	defer s.handle.closeStdin()
	defer s.markSettled()
	defer s.procCancel()

	scanner := bufio.NewScanner(s.proc.stdout)
	scanner.Buffer(make([]byte, 64*1024), maxLineBytes)
	var sawSettled bool

	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}

		var env struct {
			ID      string          `json:"id"`
			Command string          `json:"command"`
			Type    string          `json:"type"`
			Success bool            `json:"success"`
			Error   string          `json:"error"`
			Data    json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(line, &env); err != nil {
			continue
		}

		if env.Type == "response" && env.ID != "" {
			handledPrompt := false
			if env.Success && env.Command == "prompt" && len(bytes.TrimSpace(env.Data)) > 0 {
				var pdata struct {
					Disposition string `json:"disposition"`
				}
				if json.Unmarshal(env.Data, &pdata) == nil {
					switch strings.ToLower(strings.TrimSpace(pdata.Disposition)) {
					case "started", "queued":
						s.parser.expectSettled = true
					case "handled":
						handledPrompt = true
					}
				}
			}
			s.handle.pendingMu.Lock()
			ch, ok := s.handle.pending[env.ID]
			if ok {
				delete(s.handle.pending, env.ID)
			}
			s.handle.pendingMu.Unlock()
			if ok {
				ch <- piRPCResponse{Success: env.Success, Error: env.Error, Data: env.Data}
			}
			if handledPrompt {
				sawSettled = true
				s.markSettled()
				s.handle.closeStdin()
				break
			}
			continue
		}

		if s.ctx.Err() != nil {
			continue
		}
		if s.parser.HandleEvent(line, s.emit) {
			sawSettled = true
			s.markSettled()
			s.handle.closeStdin()
			break
		}
	}

	waitErr := s.proc.waitAndFinish()
	if s.ctx.Err() != nil {
		s.emitFinal(Event{Kind: EventError, Err: "已取消执行"})
		s.emitFinal(Event{Kind: EventDone})
		return
	}
	if msg := s.parser.FlushPendingError(); msg != "" {
		s.emitFinal(Event{Kind: EventError, Err: msg})
	}
	if !s.sawError.Load() && !sawSettled {
		msg := "Pi 进程未返回回合结束信号即提前退出"
		if waitErr != nil {
			msg = waitErr.Error()
		}
		if tail := s.proc.stderrTail.String(); tail != "" {
			msg = fmt.Sprintf("%s: %s", msg, tail)
		}
		s.emitFinal(Event{Kind: EventError, Err: msg})
	}
	s.emitFinal(Event{Kind: EventDone})
}

func (s *piRunSession) captureState() bool {
	timeout := s.stateTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	stateCtx, cancel := context.WithTimeout(s.ctx, timeout)
	defer cancel()
	resp, err := s.handle.request(stateCtx, "get_state", nil)
	if err != nil || !s.isActive() {
		return false
	}
	var st struct {
		SessionID string `json:"sessionId"`
		Model     struct {
			ID string `json:"id"`
		} `json:"model"`
	}
	if json.Unmarshal(resp.Data, &st) != nil {
		return false
	}
	model := strings.TrimSpace(st.Model.ID)
	if model == "unknown" {
		model = ""
	}
	if model != "" {
		s.parser.setModel(model)
	}
	if st.SessionID == "" {
		return false
	}
	s.emit(Event{Kind: EventSessionInit, SessionID: st.SessionID, Model: model})
	return true
}

func (s *piRunSession) sendInitialPrompt(req RunRequest) error {
	// Send initial prompt command; keep stdin open so mid-turn Steer() works.
	promptFields := map[string]any{"message": req.Prompt}
	if imgs := buildPiInlineImages(req.Attachments); len(imgs) > 0 {
		promptFields["images"] = imgs
	}
	promptCtx, promptCancel := context.WithTimeout(s.ctx, 15*time.Second)
	_, promptErr := s.handle.request(promptCtx, "prompt", promptFields)
	promptCancel()
	if promptErr == nil {
		return nil
	}
	// If the turn already settled fast before the response arrived, let events drain cleanly.
	select {
	case <-s.settledCh:
		return nil
	default:
		s.proc.snapshotTree()
		s.proc.killNow()
		s.procCancel()
		s.handle.closeStdin()
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-s.readerDone:
			timer.Stop()
		case <-timer.C:
		}
		return fmt.Errorf("pi prompt: %w", promptErr)
	}
}

func (s *piRunSession) watchCancel() {
	// On cancellation, snapshot descendants, politely request abort while stdin is
	// still open, then force-kill the full process tree / Job Object.
	select {
	case <-s.ctx.Done():
		s.proc.snapshotTree()
		go func() {
			abortCtx, cancel := context.WithTimeout(context.Background(), cancelGracePeriod)
			_, _ = s.handle.request(abortCtx, "abort", nil)
			cancel()
		}()
		grace := time.NewTimer(cancelGracePeriod)
		select {
		case <-s.settledCh:
			grace.Stop()
		case <-grace.C:
		}
		s.proc.killNow()
		s.procCancel()
		s.handle.closeStdin()
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-s.readerDone:
			timer.Stop()
		case <-timer.C:
			s.emitFinal(Event{Kind: EventError, Err: "已取消执行"})
			s.emitFinal(Event{Kind: EventDone})
			s.finishEvents()
		}
	case <-s.settledCh:
	}
}
