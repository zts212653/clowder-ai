package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type acpRunSession struct {
	runner     *ACPRunner
	ctx        context.Context
	procCancel context.CancelFunc
	eventsCh   chan Event
	parser     *acpEventParser
	handle     *acpRunHandle

	sessionMu       sync.RWMutex
	activeSessionID string
	readyForUpdates atomic.Bool
	sawError        atomic.Bool
	sawTokenUsage   atomic.Bool
	connRef         atomic.Pointer[jsonrpcConn]

	obsMu                     sync.Mutex
	obsSessionID              string
	obsResolvedModel          string
	lastObservedResponseModel string
	observedActiveModel       string

	usageBaseline   acpTokenTotals
	usageModel      string
	resolvedModel   string
	requestedModel  string
	modelMismatch   bool
	resolvedEffort  string
	requestedEffort string
	effortMismatch  bool
	toolObserver    acpToolObserver
}

func (r *ACPRunner) prepareRunEnv(req RunRequest, launchEnv map[string]string) (string, []string) {
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd, _ = os.Getwd()
	} else if abs, err := filepath.Abs(cwd); err == nil {
		cwd = abs
	}
	strip := make([]string, 0, len(r.EnvStrip)+len(req.StripEnv))
	strip = append(strip, r.EnvStrip...)
	strip = append(strip, req.StripEnv...)
	return cwd, sanitizeEnv(cwd, strip, mergeExtraEnv(launchEnv, req.Env))
}

func buildACPAgySystemPromptMeta(req RunRequest, supportsAgySysPrompt bool) map[string]any {
	if req.SessionID != "" || !supportsAgySysPrompt || strings.TrimSpace(req.SystemPrompt) == "" {
		return nil
	}
	return map[string]any{
		"antigravity": map[string]any{
			"systemPrompt": map[string]any{
				"append": req.SystemPrompt,
			},
		},
	}
}

func (s *acpRunSession) abortConn(conn *jsonrpcConn) {
	// Force teardown order: kill the process tree BEFORE closing parent handles
	// or waiting on any stdin write lock (a full pipe may hold a writer forever).
	conn.SnapshotTree()
	conn.Kill()
	s.procCancel()
	conn.Close()
	conn.WaitReaderTimeout(2 * time.Second)
}

func (s *acpRunSession) activeSessionIDSnapshot() string {
	s.sessionMu.RLock()
	defer s.sessionMu.RUnlock()
	return s.activeSessionID
}

func (s *acpRunSession) jsonrpcHandlers() jsonrpcHandlers {
	return jsonrpcHandlers{
		OnServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			c := s.connRef.Load()
			if c == nil {
				return
			}
			if method == "session/request_permission" {
				_ = c.ReplyResult(id, buildACPPermissionReply(s.activeSessionIDSnapshot(), params))
				return
			}
			_ = c.ReplyError(id, -32601, fmt.Sprintf("unsupported client method: %s", method))
		},
		OnNotification: func(method string, params json.RawMessage) bool {
			if method != "session/update" && method != "_x.ai/session_notification" && method != "x.ai/session_notification" {
				return false
			}
			if s.ctx.Err() != nil || !s.readyForUpdates.Load() {
				// Ignore historical replay notifications emitted during session/load before prompt starts,
				// and drop trailing notifications once the turn has been cancelled.
				return false
			}
			s.sessionMu.RLock()
			wantSID := s.activeSessionID
			s.sessionMu.RUnlock()
			s.parser.HandleUpdate(params, wantSID, s.handle.update)
			return false
		},
		OnExit: func(waitErr error) {
			// Prompt goroutine drives EventDone/close(eventsCh) after handshake succeeds.
		},
	}
}

func (s *acpRunSession) initializeConn(conn *jsonrpcConn, initTimeout time.Duration) (acpInit, error) {
	initCtx, initCancel := context.WithTimeout(s.ctx, initTimeout)
	defer initCancel()

	initRaw, err := conn.Call(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo": map[string]any{
			"name":    "clowder",
			"version": "2.0",
		},
	})
	if err == nil && s.runner.ProbeBridgeSteer {
		err = bridgeHello(initCtx, conn)
	}
	if err != nil {
		return acpInit{}, err
	}
	var initResp acpInit
	_ = json.Unmarshal(initRaw, &initResp)
	return initResp, nil
}

func (s *acpRunSession) openOrResumeSession(
	conn *jsonrpcConn,
	req RunRequest,
	cwd string,
	initTimeout time.Duration,
	resumeTimeout time.Duration,
	initResp acpInit,
	dirs []string,
	sessionMetaParam map[string]any,
) (acpSessionMeta, error) {
	var meta acpSessionMeta

	if req.SessionID != "" {
		method := "session/load"
		if initResp.has("resume") && (!s.runner.PreferSessionLoad || !initResp.AgentCapabilities.LoadSession) {
			method = "session/resume"
		}
		loadParams := map[string]any{
			"sessionId":  req.SessionID,
			"cwd":        cwd,
			"mcpServers": []any{},
		}
		if len(dirs) > 0 {
			loadParams["additionalDirectories"] = dirs
		}
		callResume := func(m string) (json.RawMessage, error) {
			callCtx, callCancel := context.WithTimeout(s.ctx, resumeTimeout)
			defer callCancel()
			return conn.Call(callCtx, m, loadParams)
		}
		raw, loadErr := callResume(method)
		if method == "session/resume" && initResp.AgentCapabilities.LoadSession && s.ctx.Err() == nil && retryLoad(loadErr) {
			method = "session/load"
			raw, loadErr = callResume(method)
		}
		if loadErr != nil {
			if s.ctx.Err() != nil {
				return meta, s.ctx.Err()
			}
			if isResumeRPCSessionMissing(loadErr, true) {
				return meta, fmt.Errorf("%w: %w", ErrSessionExpired, loadErr)
			}
			return meta, acpStartupError(method, loadErr, conn.StderrTail())
		}
		_ = json.Unmarshal(raw, &meta)
		if meta.SessionID == "" {
			meta.SessionID = req.SessionID
		} else if meta.SessionID != req.SessionID {
			return meta, fmt.Errorf("%w: acp %s returned mismatched sessionId %s (want %s)", ErrSessionExpired, method, meta.SessionID, req.SessionID)
		}
	} else {
		newParams := map[string]any{
			"cwd":        cwd,
			"mcpServers": []any{},
		}
		if sessionMetaParam != nil {
			newParams["_meta"] = sessionMetaParam
		}
		if len(dirs) > 0 {
			newParams["additionalDirectories"] = dirs
		}
		sessCtx, sessCancel := context.WithTimeout(s.ctx, initTimeout)
		raw, newErr := conn.Call(sessCtx, "session/new", newParams)
		sessCancel()
		if newErr != nil {
			return meta, acpStartupError("session/new", newErr, conn.StderrTail())
		}
		_ = json.Unmarshal(raw, &meta)
	}
	if strings.TrimSpace(meta.SessionID) == "" {
		return meta, fmt.Errorf("acp session missing sessionId")
	}

	s.sessionMu.Lock()
	s.activeSessionID = meta.SessionID
	s.sessionMu.Unlock()
	return meta, nil
}

func (s *acpRunSession) configureSessionAndObservers(conn *jsonrpcConn, req RunRequest, meta acpSessionMeta) error {
	reqModel := strings.TrimSpace(req.Model)
	if s.runner.RequireModelOptionSuccess && meta.Models == nil && findACPConfigOption(meta.ConfigOptions, "model") == nil {
		return fmt.Errorf("model switch failed: missing model metadata")
	}
	if reqModel == "" && s.runner.ResolveDefaultModel != nil {
		reqModel = strings.TrimSpace(s.runner.ResolveDefaultModel(meta))
		if reqModel == "" && s.runner.RequireModelOptionSuccess {
			return fmt.Errorf("model switch failed: no available default model")
		}
	}
	cfgCtx, cfgCancel := context.WithTimeout(s.ctx, 10*time.Second)
	applied, modelErr := applyACPSessionOptions(cfgCtx, conn, &meta, s.runner.Mode, reqModel, req.ReasoningEffort, s.runner.RequireModelOptionSuccess, s.runner.ConfigOptions)
	cfgCancel()
	if s.ctx.Err() != nil {
		return s.ctx.Err()
	}

	if modelErr != nil {
		return fmt.Errorf("model switch failed: %w", modelErr)
	}
	resolvedModel := applied.model
	if resolvedModel == "" && meta.Models != nil {
		resolvedModel = strings.TrimSpace(meta.Models.CurrentModelID)
	}
	if resolvedModel == "" {
		if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
			resolvedModel = strings.TrimSpace(opt.CurrentValue)
		}
	}
	s.resolvedModel = resolvedModel
	s.requestedModel = applied.requestedModel
	s.modelMismatch = applied.modelMismatch
	s.resolvedEffort = applied.effort
	s.requestedEffort = applied.requestedEffort
	s.effortMismatch = applied.effortMismatch
	s.parser.defaultModel = resolvedModel

	if s.runner.TurnUsage != nil {
		s.usageBaseline, s.usageModel = s.runner.TurnUsage(meta.SessionID)
	}
	s.obsMu.Lock()
	s.obsSessionID = meta.SessionID
	s.obsResolvedModel = resolvedModel
	s.obsMu.Unlock()
	if s.runner.ObserveTurnModel != nil {
		_ = s.runner.ObserveTurnModel(meta.SessionID, true)
	}
	if s.runner.NewToolObserver != nil {
		s.toolObserver = s.runner.NewToolObserver(meta.SessionID, s.emit)
		s.parser.toolObserver = s.toolObserver
	}
	return nil
}

func (s *acpRunSession) syncObservedModel(emitFn func(Event)) string {
	if s.runner.ObserveTurnModel == nil {
		return ""
	}
	s.obsMu.Lock()
	sid := s.obsSessionID
	reqM := s.obsResolvedModel
	s.obsMu.Unlock()
	if sid == "" {
		return ""
	}
	actual := strings.TrimSpace(s.runner.ObserveTurnModel(sid, false))
	if actual == "" {
		s.obsMu.Lock()
		active := s.observedActiveModel
		s.obsMu.Unlock()
		return active
	}
	var updateEv *Event
	s.obsMu.Lock()
	if actual != s.lastObservedResponseModel {
		s.lastObservedResponseModel = actual
		if reqM == "" {
			s.observedActiveModel = actual
			updateEv = &Event{Kind: EventModelUpdate, Model: actual}
		} else if !acpResponseModelMatchesRequested(reqM, actual) {
			s.observedActiveModel = actual
			updateEv = &Event{Kind: EventModelUpdate, FromModel: reqM, Model: actual}
		}
	}
	active := s.observedActiveModel
	s.obsMu.Unlock()
	if updateEv != nil {
		emitFn(*updateEv)
	}
	return active
}

func (s *acpRunSession) emit(ev Event) {
	if ev.Kind == EventError {
		s.sawError.Store(true)
	}
	if ev.Kind == EventUsage {
		if active := s.syncObservedModel(s.emit); active != "" {
			ev.Model = active
		}
		if ev.InputTokens > 0 || ev.OutputTokens > 0 || ev.CacheReadTokens > 0 || ev.CacheWriteTokens > 0 || ev.ReasoningTokens > 0 {
			s.sawTokenUsage.Store(true)
		}
	}
	emitEventUnlessCanceled(s.ctx, s.eventsCh, ev)
}

func (s *acpRunSession) emitFinal(ev Event) {
	if ev.Kind == EventError {
		s.sawError.Store(true)
	}
	emitTerminalEvent(s.eventsCh, ev)
}

func (s *acpRunSession) emitTurnUsage(sessionID string) {
	if s.runner.TurnUsage == nil || s.sawTokenUsage.Load() {
		return
	}
	after, model := s.runner.TurnUsage(sessionID)
	diff := func(a, b int) int {
		if a > b {
			return a - b
		}
		return 0
	}
	delta := acpTokenTotals{
		InputTokens:      diff(after.InputTokens, s.usageBaseline.InputTokens),
		OutputTokens:     diff(after.OutputTokens, s.usageBaseline.OutputTokens),
		CacheReadTokens:  diff(after.CacheReadTokens, s.usageBaseline.CacheReadTokens),
		CacheWriteTokens: diff(after.CacheWriteTokens, s.usageBaseline.CacheWriteTokens),
	}
	if delta.InputTokens == 0 && delta.OutputTokens == 0 && delta.CacheReadTokens == 0 && delta.CacheWriteTokens == 0 {
		return
	}
	if model == "" {
		model = s.usageModel
	}
	if model == "" {
		model = s.resolvedModel
	}
	s.emitFinal(Event{
		Kind:             EventUsage,
		Model:            model,
		InputTokens:      delta.InputTokens,
		OutputTokens:     delta.OutputTokens,
		CacheReadTokens:  delta.CacheReadTokens,
		CacheWriteTokens: delta.CacheWriteTokens,
	})
}

func (s *acpRunSession) watchTurnLifecycle(conn *jsonrpcConn, sessionID string) {
	defer close(s.eventsCh)
	defer s.procCancel()

	select {
	case <-s.handle.allDone:
		conn.Close()
		if !conn.WaitReaderTimeout(500 * time.Millisecond) {
			s.procCancel()
			conn.Kill()
			conn.WaitReaderTimeout(2 * time.Second)
		}

		s.handle.mu.Lock()
		promptErr := s.handle.firstErr
		s.handle.mu.Unlock()

		if s.ctx.Err() != nil {
			cancelErr := "已取消执行"
			if s.parser != nil {
				if pendingErr := s.parser.finishTurn(s.emitFinal); pendingErr != "" {
					cancelErr = pendingErr
				}
			}
			if s.toolObserver != nil {
				s.toolObserver.Finish(true, s.emitFinal)
			}
			s.syncObservedModel(s.emitFinal)
			s.emitTurnUsage(sessionID)
			s.emitFinal(Event{Kind: EventError, Err: cancelErr})
			s.emitFinal(Event{Kind: EventDone})
			return
		}
		if s.parser != nil {
			if errStr := s.parser.finishTurn(s.emitFinal); errStr != "" && promptErr == nil {
				promptErr = fmt.Errorf("%s", errStr)
			}
		}
		if s.toolObserver != nil {
			s.toolObserver.Finish(false, s.emitFinal)
		}
		if promptErr != nil && !s.sawError.Load() {
			s.emitFinal(Event{Kind: EventError, Err: formatACPTurnError(promptErr, conn.StderrTail())})
		}
		s.syncObservedModel(s.emitFinal)
		s.emitTurnUsage(sessionID)
		s.emitFinal(Event{Kind: EventDone})

	case <-s.ctx.Done():
		// Snapshot the full descendant tree BEFORE sending session/cancel so
		// Store/MSIX children (e.g. Relay's WindowsApps\pwsh.EXE -> PING.EXE)
		// remain tracked even if the agent kills intermediate shells mid-grace.
		// Do not take handle.mu or conn.writeMu here: a Steer()/cancel write may
		// be blocked on a full stdin pipe while holding those locks.
		conn.SnapshotTree()
		// Send ACP session/cancel while stdin is still open so compliant CLIs can
		// abort active turns and child tools cleanly before process tree termination.
		go func() {
			_ = conn.Notify("session/cancel", map[string]any{"sessionId": sessionID})
		}()

		cancelGrace := time.NewTimer(cancelGracePeriod)
		select {
		case <-s.handle.allDone:
			cancelGrace.Stop()
		case <-cancelGrace.C:
		}

		s.abortConn(conn)
		if s.toolObserver != nil {
			s.toolObserver.Finish(true, s.emitFinal)
		}
		s.syncObservedModel(s.emitFinal)
		s.emitTurnUsage(sessionID)
		cancelErr := "已取消执行"
		if s.parser != nil && !s.sawError.Load() {
			if pendingErr := s.parser.peekPendingError(); pendingErr != "" {
				cancelErr = pendingErr
			}
		}
		s.emitFinal(Event{Kind: EventError, Err: cancelErr})
		s.emitFinal(Event{Kind: EventDone})
	}
}

func formatACPTurnError(promptErr error, stderrTail string) string {
	msg := promptErr.Error()
	if errors.Is(promptErr, ErrSteerClosed) {
		msg = "ACP 子进程未返回回合结束信号即提前退出 (stream closed)"
	}
	tail := filterACPErrorStderr(stderrTail)
	if tail != "" && !strings.Contains(msg, tail) {
		return fmt.Sprintf("%s: %s", msg, tail)
	}
	return msg
}

func fallbackACPDefaultModel(meta *acpSessionMeta) (string, bool) {
	if meta == nil {
		return "", false
	}
	flatCur := ""
	hasFlatAvail, flatValid := false, false
	if meta.Models != nil {
		flatCur = strings.TrimSpace(meta.Models.CurrentModelID)
		resolvedFlat := resolveACPFlatModelID(meta.Models.AvailableModels, flatCur)
		for _, m := range meta.Models.AvailableModels {
			if id := firstNonEmptyStr(m.ModelID, m.ID); id != "" {
				hasFlatAvail = true
				if resolvedFlat != "" && strings.EqualFold(id, resolvedFlat) {
					flatValid = true
				}
			}
		}
	}
	if opt := findACPConfigOption(meta.ConfigOptions, "model"); opt != nil {
		if choices := opt.flatChoices(); len(choices) > 0 {
			matchesChoice := func(raw string) (string, bool) {
				raw = strings.TrimSpace(raw)
				if raw == "" {
					return "", false
				}
				norm, _ := resolveACPModelOption(opt, raw)
				if slices.ContainsFunc(choices, func(c acpSelectChoice) bool { return strings.TrimSpace(c.Value) == norm }) {
					return norm, true
				}
				return "", false
			}
			cur := strings.TrimSpace(opt.CurrentValue)
			if norm, ok := matchesChoice(cur); ok {
				if norm != cur {
					return cur, true
				}
				if hasFlatAvail && !flatValid {
					return norm, true
				}
				return "", false
			}
			if _, ok := matchesChoice(flatCur); ok {
				return flatCur, true
			}
			for _, c := range choices {
				if val := strings.TrimSpace(c.Value); val != "" {
					return val, true
				}
			}
		}
	}
	if hasFlatAvail && !flatValid {
		for _, m := range meta.Models.AvailableModels {
			if id := firstNonEmptyStr(m.ModelID, m.ID); id != "" {
				return id, true
			}
		}
	}
	return "", false
}
