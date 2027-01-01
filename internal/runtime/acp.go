package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ACPRunner is an internal shared Runner for named CLIs that speak the Agent
// Client Protocol (JSON-RPC 2.0 over stdio), such as Antigravity (`agy acp`),
// Grok (`grok agent --no-leader stdio`), DeepSeek DSH (`dsh --profile acp`),
// and Devin (`devin acp`).
type ACPRunner struct {
	ProbeBridgeSteer                              bool
	AllowConcurrentPromptSteer, PreferSessionLoad bool
	onStartupFailure                              func(error) (RunHandle, error)
	Binary                                        string
	Args                                          []string
	BuildArgs                                     func(RunRequest) []string
	ResolveLaunch                                 func() (binary string, args []string, extraEnv map[string]string, err error)
	EnvStrip                                      []string
	// Mode optionally selects an ACP session mode (e.g. "bypass") when advertised.
	Mode string
	// ConfigOptions optionally applies extra ACP session config options by ID
	// (e.g. {"permission": "unrestricted"} for Relay ACP) when advertised.
	ConfigOptions map[string]string
	// ErrorTextPrefixes optionally lists plain-text line prefixes emitted via
	// agent_message_chunk that should be treated as turn execution errors
	// instead of normal assistant replies (e.g. "[Session Error]").
	ErrorTextPrefixes []string
	// RequireModelOptionSuccess prevents sending a prompt on the wrong route.
	RequireModelOptionSuccess bool
	// RequireModelCatalog aborts before session/prompt when the session returns an empty model catalog.
	RequireModelCatalog bool
	// ResolveDefaultModel optionally selects a fallback model ID when req.Model is empty
	// (e.g. routing DeepSeek DSH to `deepseek-account` when signed into Desktop without DEEPSEEK_API_KEY).
	ResolveDefaultModel func(meta acpSessionMeta) string
	// TurnUsage optionally reads cumulative token totals and the active model from a local
	// session cache before and after a turn, used only when the ACP stream itself reports no
	// non-zero token usage for the turn (e.g. DeepSeek DSH local projection snapshots).
	TurnUsage func(sessionID string) (acpTokenTotals, string)
	// ObserveTurnModel optionally inspects local runtime metadata for the actual
	// backend response model of the current turn (e.g. Antigravity's local gen_metadata).
	// Called once before session/prompt with init=true to snapshot a baseline cursor,
	// and again on usage updates and turn completion with init=false.
	ObserveTurnModel func(sessionID string, init bool) string
	// NewToolObserver optionally creates a per-turn observer that tracks asynchronous
	// tool lifecycles (such as Antigravity `invoke_subagent`, which completes its ACP
	// call immediately on dispatch while running in a child session).
	NewToolObserver func(sessionID string, emit func(Event)) acpToolObserver
	// InitTimeout optionally overrides the ACP initialize/session/new handshake timeout (default 30s).
	InitTimeout time.Duration
	// ResumeTimeout optionally overrides the ACP session/resume and session/load timeout (default 120s).
	ResumeTimeout time.Duration
}

type acpToolObserver interface {
	OnToolUse(toolUseID, toolName, rawInput string)
	InterceptToolResult(toolUseID, toolName, status, output string) bool
	Finish(ctxCanceled bool, emitFinal func(Event))
}

type acpTokenTotals struct {
	InputTokens      int
	OutputTokens     int
	CacheReadTokens  int
	CacheWriteTokens int
}

type acpSelectChoice struct {
	Value       string `json:"value"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Group       string `json:"group,omitempty"`
	GroupName   string `json:"-"`
}

type acpConfigOptionItem struct {
	Value       string            `json:"value"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Group       string            `json:"group"`
	Options     []acpSelectChoice `json:"options"`
}

type acpScalarString string

func (s *acpScalarString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*s = ""
		return nil
	}
	var str string
	if json.Unmarshal(trimmed, &str) == nil {
		*s = acpScalarString(str)
		return nil
	}
	*s = acpScalarString(trimmed)
	return nil
}

type acpConfigOption struct {
	ID           string                `json:"id"`
	Name         string                `json:"name"`
	Category     string                `json:"category"`
	CurrentValue string                `json:"currentValue"`
	Options      []acpConfigOptionItem `json:"options"`
}

// UnmarshalJSON decodes currentValue via acpScalarString so boolean ACP options
// (such as CodeBuddy's `_codebuddy.ai/multitask`) never fail session metadata decoding.
func (o *acpConfigOption) UnmarshalJSON(data []byte) error {
	type alias acpConfigOption
	aux := struct {
		*alias
		CurrentValue acpScalarString `json:"currentValue"`
	}{alias: (*alias)(o)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	o.CurrentValue = string(aux.CurrentValue)
	return nil
}

type acpFlatModel struct {
	ModelID     string `json:"modelId"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

type acpSessionMeta struct {
	SessionID     string            `json:"sessionId"`
	ConfigOptions []acpConfigOption `json:"configOptions"`
	Modes         *struct {
		CurrentModeID  string `json:"currentModeId"`
		AvailableModes []struct {
			ID string `json:"id"`
		} `json:"availableModes"`
	} `json:"modes"`
	Models *struct {
		CurrentModelID  string         `json:"currentModelId"`
		AvailableModels []acpFlatModel `json:"availableModels"`
	} `json:"models"`
}

type acpRunHandle struct {
	mode                              acpSteerMode
	images, segmented                 bool
	completedUsage, activePromptUsage Event
	completedMissingDuration          bool
	completedMissingAPIDuration       bool
	delivery                          atomic.Uint64
	ctx                               context.Context
	events                            <-chan Event
	conn                              *jsonrpcConn
	sessionID                         string
	resolvedModel                     string
	emit                              func(Event)
	parser                            *acpEventParser

	mu         sync.Mutex
	closed     bool
	inFlight   int
	lastPrompt uint64
	doneOnce   sync.Once
	firstErr   error
	allDone    chan struct{}
}

func (o *acpConfigOption) flatChoices() []acpSelectChoice {
	if o == nil || len(o.Options) == 0 {
		return nil
	}
	out := make([]acpSelectChoice, 0, len(o.Options))
	for _, item := range o.Options {
		if len(item.Options) > 0 {
			groupName := strings.TrimSpace(item.Name)
			if groupName == "" {
				groupName = strings.TrimSpace(item.Group)
			}
			for _, sub := range item.Options {
				if strings.TrimSpace(sub.Value) == "" {
					continue
				}
				sub.Group = strings.TrimSpace(item.Group)
				sub.GroupName = groupName
				out = append(out, sub)
			}
			continue
		}
		if strings.TrimSpace(item.Value) != "" {
			out = append(out, acpSelectChoice{
				Value:       item.Value,
				Name:        item.Name,
				Description: item.Description,
			})
		}
	}
	return out
}

func (h *acpRunHandle) Events() <-chan Event { return h.events }

func (h *acpRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if h.ctx.Err() != nil {
		return ErrSteerClosed
	}
	blocks := acpBlocks(text, "", false, attachments, h.images && h.mode != acpSteerDSHBridge)
	h.mu.Lock()
	if err := ctx.Err(); err != nil {
		h.mu.Unlock()
		return err
	}
	if h.closed || h.ctx.Err() != nil {
		h.mu.Unlock()
		return ErrSteerClosed
	}
	params := map[string]any{"sessionId": h.sessionID, "prompt": blocks}
	switch h.mode {
	case acpSteerDSHBridge:
		h.mu.Unlock()
		return h.steerBridge(ctx, blocks[0]["text"].(string))
	case acpSteerMethodSteering:
		h.mu.Unlock()
		return h.steerViaMethod(ctx, params)
	}
	ch, cleanup, err := h.conn.startCall("session/prompt", params, h.observeResult)
	if err != nil {
		h.mu.Unlock()
		return err
	}
	h.inFlight++
	h.lastPrompt++
	seq := h.lastPrompt
	h.mu.Unlock()

	go h.awaitPrompt(ch, cleanup, seq)
	return nil
}

func (h *acpRunHandle) steerViaMethod(ctx context.Context, params map[string]any) error {
	params["_meta"] = map[string]any{"steering": map[string]string{"idleBehavior": "promptRequired"}}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	raw, err := h.conn.Call(ctx, "_session/steering", params)
	if err != nil {
		return err
	}
	var reply struct{ Outcome string }
	if err = json.Unmarshal(raw, &reply); err != nil {
		return err
	}
	if reply.Outcome == "promptRequired" {
		return ErrSteerClosed
	}
	if reply.Outcome != "injected" {
		return fmt.Errorf("unexpected steering outcome %q", reply.Outcome)
	}
	return nil
}

func (h *acpRunHandle) startInitialPrompt(fullPrompt []map[string]any, trigger *TriggerMeta) error {
	params := map[string]any{"sessionId": h.sessionID, "prompt": fullPrompt}
	if trigger != nil {
		params["_meta"] = map[string]any{
			"clowder": map[string]any{
				"trigger": trigger,
			},
		}
	}
	h.mu.Lock()
	ch, cleanup, err := h.conn.startCall("session/prompt", params, h.observeResult)
	if err != nil {
		h.firstErr = err
		h.closed = true
		h.doneOnce.Do(func() { close(h.allDone) })
		h.mu.Unlock()
		return err
	}
	h.inFlight++
	h.lastPrompt++
	seq := h.lastPrompt
	h.mu.Unlock()
	go h.awaitPrompt(ch, cleanup, seq)
	return nil
}

func (h *acpRunHandle) awaitPrompt(ch <-chan rpcResponse, cleanup func(), seq uint64) {
	res := <-ch
	var callErr error
	if res.closed {
		callErr = ErrSteerClosed
	} else if res.Err != "" {
		callErr = fmt.Errorf("%s", res.Err)
	}

	h.mu.Lock()
	// Sequence numbers distinguish supersession even when waiters run out of order.
	if callErr == nil && h.ctx.Err() == nil {
		reason := acpStopReason(res.Result)
		if reason != "cancelled" || seq == h.lastPrompt {
			callErr = acpAbnormalStopError(reason)
		}
	}
	if callErr != nil && h.firstErr == nil {
		h.firstErr = callErr
	}
	h.inFlight--
	if h.inFlight == 0 {
		h.closed = true
		h.doneOnce.Do(func() { close(h.allDone) })
	}
	h.mu.Unlock()
	cleanup()
}

func (r *ACPRunner) resolveCmd(req RunRequest) (string, []string, map[string]string, error) {
	if r.ResolveLaunch != nil {
		return r.ResolveLaunch()
	}
	if strings.TrimSpace(r.Binary) == "" {
		return "", nil, nil, fmt.Errorf("acp runner missing binary")
	}
	if r.BuildArgs != nil {
		return r.Binary, r.BuildArgs(req), nil, nil
	}
	return r.Binary, append([]string{}, r.Args...), nil, nil
}

func mergeExtraEnv(base, override map[string]string) map[string]string {
	if len(base) == 0 {
		return override
	}
	if len(override) == 0 {
		return base
	}
	merged := make(map[string]string, len(base)+len(override))
	for k, v := range base {
		merged[k] = v
	}
	for k, v := range override {
		merged[k] = v
	}
	return merged
}

func (r *ACPRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin, args, launchEnv, err := r.resolveCmd(req)
	if err != nil {
		return nil, err
	}
	fallback := func(err error) (RunHandle, error) {
		if r.onStartupFailure != nil && ctx.Err() == nil {
			return r.onStartupFailure(err)
		}
		return nil, err
	}

	cwd, env := r.prepareRunEnv(req, launchEnv)
	procCtx, procCancel := context.WithCancel(context.Background())
	sess := &acpRunSession{
		runner:     r,
		ctx:        ctx,
		procCancel: procCancel,
		eventsCh:   make(chan Event, 64),
		parser: &acpEventParser{
			emittedTools:      map[string]string{},
			errorTextPrefixes: normalizeACPErrorTextPrefixes(r.ErrorTextPrefixes),
		},
	}

	conn, err := startJSONRPCConn(procCtx, bin, args, cwd, env, nil, sess.jsonrpcHandlers())
	if err != nil {
		procCancel()
		return fallback(err)
	}
	sess.connRef.Store(conn)
	guard := armStartupCancelProtection(ctx, conn, procCancel, func() {
		if sid := sess.activeSessionIDSnapshot(); sid != "" {
			_ = conn.Notify("session/cancel", map[string]any{"sessionId": sid})
		}
	})
	defer guard.close()

	initTimeout := r.InitTimeout
	if initTimeout <= 0 {
		initTimeout = 30 * time.Second
	}
	resumeTimeout := r.ResumeTimeout
	if resumeTimeout <= 0 {
		resumeTimeout = max(initTimeout, 120*time.Second)
	}

	// 1. Handshake: initialize.
	initResp, err := sess.initializeConn(conn, initTimeout)
	if err != nil {
		sess.abortConn(conn)
		return fallback(acpStartupError("initialize", err, conn.StderrTail()))
	}

	mode := r.steerMode(initResp)
	dirs := initResp.dirs(req.AdditionalDirs)
	supportsAgySysPrompt := acpSupportsAntigravitySystemPromptAppend(initResp.AgentCapabilities.Meta)
	sessionMetaParam := buildACPAgySystemPromptMeta(req, supportsAgySysPrompt)

	// 2. Open or resume ACP session.
	meta, err := sess.openOrResumeSession(conn, req, cwd, initTimeout, resumeTimeout, initResp, dirs, sessionMetaParam)
	if err != nil {
		sess.abortConn(conn)
		return nil, err
	}
	if r.RequireModelCatalog {
		hasFlat := meta.Models != nil && (len(meta.Models.AvailableModels) > 0 || strings.TrimSpace(meta.Models.CurrentModelID) != "")
		modelOpt := findACPConfigOption(meta.ConfigOptions, "model")
		hasOpt := modelOpt != nil && (len(modelOpt.flatChoices()) > 0 || strings.TrimSpace(modelOpt.CurrentValue) != "")
		if !hasFlat && !hasOpt {
			sess.abortConn(conn)
			return nil, acpStartupError("model catalog", errors.New("FetchAvailableModels failed: empty model catalog"), conn.StderrTail())
		}
	}

	// 3. Apply mode, config options, model & reasoning effort, and set up observers.
	if err := sess.configureSessionAndObservers(conn, req, meta); err != nil {
		sess.abortConn(conn)
		return nil, err
	}

	// Emit session_init before streaming prompt output.
	sess.emit(Event{
		Kind:            EventSessionInit,
		SessionID:       meta.SessionID,
		Model:           sess.resolvedModel,
		ReasoningEffort: sess.resolvedEffort,
	})
	if sess.modelMismatch && sess.resolvedModel != "" {
		sess.emit(Event{
			Kind:      EventModelUpdate,
			Model:     sess.resolvedModel,
			FromModel: sess.requestedModel,
		})
	}
	if sess.effortMismatch && sess.resolvedEffort != "" {
		sess.emit(Event{
			Kind:            EventModelUpdate,
			ReasoningEffort: sess.resolvedEffort,
			FromEffort:      sess.requestedEffort,
		})
	}

	includeSystem := req.SessionID == "" && sessionMetaParam == nil
	images := initResp.AgentCapabilities.PromptCapabilities.Image
	fullPrompt := acpBlocks(req.Prompt, req.SystemPrompt, includeSystem, req.Attachments, images)

	// 4. Execute session/prompt in background; cancel cleanly on ctx.Done().
	sess.handle = &acpRunHandle{
		mode:          mode,
		images:        images,
		segmented:     r.AllowConcurrentPromptSteer && supportsAgySysPrompt,
		ctx:           ctx,
		events:        sess.eventsCh,
		conn:          conn,
		sessionID:     meta.SessionID,
		resolvedModel: sess.resolvedModel,
		emit:          sess.emit,
		parser:        sess.parser,
		allDone:       make(chan struct{}),
	}
	sess.readyForUpdates.Store(true)
	var promptTrigger *TriggerMeta
	if acpSupportsTriggerMeta(initResp.AgentCapabilities.Meta) {
		promptTrigger = req.Trigger
	}
	if err := sess.handle.startInitialPrompt(fullPrompt, promptTrigger); err != nil {
		sess.abortConn(conn)
		return nil, fmt.Errorf("acp session/prompt: %w", err)
	}
	if ctx.Err() != nil {
		sess.abortConn(conn)
		return nil, ctx.Err()
	}
	guard.close()

	go sess.watchTurnLifecycle(conn, meta.SessionID)

	if mode != acpSteerNone {
		return sess.handle, nil
	}
	return staticRunHandle{events: sess.eventsCh}, nil
}
