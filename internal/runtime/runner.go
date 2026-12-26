package runtime

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	// ErrSteerUnsupported signals that an adapter cannot inject messages mid-turn.
	ErrSteerUnsupported = errors.New("runtime adapter does not support mid-turn steer")
	// ErrSteerClosed signals that the active turn has already completed or closed.
	ErrSteerClosed = errors.New("active run can no longer accept steer")
	// ErrSessionExpired signals that a requested CLI session could not be resumed
	// and the caller should clear persisted session state and retry with full history.
	ErrSessionExpired = errors.New("cli session expired or cannot be resumed")
)

type EventKind string

const (
	EventSessionInit   EventKind = "session_init"
	EventModelUpdate   EventKind = "model_update"
	EventTextDelta     EventKind = "text_delta"
	EventThinkingDelta EventKind = "thinking_delta"
	EventToolUse       EventKind = "tool_use"
	EventToolProgress  EventKind = "tool_progress"
	EventToolResult    EventKind = "tool_result"
	EventRetry         EventKind = "retry"
	EventUsage         EventKind = "usage"
	EventError         EventKind = "error"
	EventDone          EventKind = "done"
)

// ToolImage carries an image viewed or captured by a tool call (inline base64 or local file path).
type ToolImage struct {
	MimeType string // e.g. "image/png", "image/jpeg", "image/webp"
	Data     string // base64-encoded image bytes (without data: prefix), optional when Path is set
	Path     string // local file path (absolute or relative to Cwd), optional when Data is set
	Name     string // optional display label (e.g. "screenshot.png")
}

type Event struct {
	Kind              EventKind
	SessionID         string
	Model             string
	FromModel         string
	ReasoningEffort   string
	FromEffort        string
	ServiceTier       *string // nil for notifications without a thread response
	Text              string
	ToolUseID         string
	ToolName          string
	ToolInput         string
	ToolOutput        string
	ToolOutputReplace bool   // true when EventToolProgress carries a cumulative snapshot instead of an append delta
	ToolStatus        string // ok | error
	ToolExitCode      *int
	ToolImages        []ToolImage
	ReplyImage        bool   // true when ToolImages came directly from assistant reply content (not a tool call)
	RetryPhase        string // start | end (for EventRetry)
	RetryAttempt      int
	RetryMaxAttempts  int
	RetryDelayMS      int64
	RetrySuccess      bool
	InputTokens       int
	OutputTokens      int
	CacheReadTokens   int
	CacheWriteTokens  int
	ReasoningTokens   int
	DurationMS        int64
	APIDurationMS     int64
	CostUSD           float64
	Err               string
}

type Attachment struct {
	Name     string
	MimeType string
	Size     int64
	Path     string
	IsImage  bool
	IsText   bool
	Lines    int
}

// TriggerMeta carries structured metadata about the single message that triggered
// this turn, separate from any assembled history or system prompt text.
type TriggerMeta struct {
	MessageID       string `json:"messageId,omitempty"`
	TopicID         string `json:"topicId,omitempty"`
	Channel         string `json:"channel,omitempty"`
	SenderType      string `json:"senderType,omitempty"`
	SenderID        string `json:"senderId,omitempty"`
	SenderName      string `json:"senderName,omitempty"`
	Content         string `json:"content"`
	ExplicitMention bool   `json:"explicitMention"`
	GroupMention    bool   `json:"groupMention"`
}

type RunRequest struct {
	AgentID          string
	Model            string
	ReasoningEffort  string
	CodexServiceTier string
	Cwd              string
	AdditionalDirs   []string
	SessionID        string
	SystemPrompt     string
	Prompt           string
	Trigger          *TriggerMeta
	Attachments      []Attachment
	Env              map[string]string
	StripEnv         []string
}

// RunHandle represents an active agent turn: callers consume normalized events from
// Events() and may inject mid-turn steering messages (with optional attachments) via Steer().
type RunHandle interface {
	Events() <-chan Event
	Steer(ctx context.Context, text string, attachments ...Attachment) error
}

// staticRunHandle wraps a read-only event channel for adapters without mid-turn steer.
type staticRunHandle struct {
	events <-chan Event
}

func (h staticRunHandle) Events() <-chan Event { return h.events }
func (h staticRunHandle) Steer(_ context.Context, _ string, _ ...Attachment) error {
	return ErrSteerUnsupported
}

// Runner executes a single agent turn and streams normalized events until close.
type Runner interface {
	Run(ctx context.Context, req RunRequest) (RunHandle, error)
}

// Registry is the single list of supported CLI adapters.
type Registry struct {
	mu        sync.RWMutex
	runners   map[string]Runner
	pluginIDs map[string]bool
}

func NewDefaultRegistry() *Registry {
	r := &Registry{
		runners:   map[string]Runner{},
		pluginIDs: map[string]bool{},
	}
	for _, spec := range BuiltinSpecs() {
		if spec.NewRunner != nil {
			r.Register(spec.ID, spec.NewRunner())
		}
	}
	r.Register("mock", NewMockRunner())
	r.SyncPluginRunners(PluginSpecs())
	return r
}

// SyncPluginRunners atomically replaces externally loaded plugin runners without disturbing
// built-in or mock runners.
func (r *Registry) SyncPluginRunners(specs []AdapterSpec) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pluginIDs == nil {
		r.pluginIDs = map[string]bool{}
	}
	for oldID := range r.pluginIDs {
		delete(r.runners, oldID)
	}
	r.pluginIDs = map[string]bool{}
	for _, sp := range specs {
		id := strings.ToLower(strings.TrimSpace(sp.ID))
		if id == "" || sp.NewRunner == nil {
			continue
		}
		// Never overwrite a built-in or mock runner.
		if _, exists := r.runners[id]; exists {
			continue
		}
		r.runners[id] = sp.NewRunner()
		r.pluginIDs[id] = true
	}
}

func (r *Registry) Register(name string, runner Runner) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.runners[strings.ToLower(strings.TrimSpace(name))] = runner
}

func (r *Registry) Get(name string) (Runner, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	runner, ok := r.runners[strings.ToLower(strings.TrimSpace(name))]
	if !ok {
		return nil, fmt.Errorf("unknown runtime adapter: %q", name)
	}
	return runner, nil
}

func (r *Registry) Adapters() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, 0, len(r.runners))
	for k := range r.runners {
		out = append(out, k)
	}
	return out
}

const (
	maxLineBytes   = 10 * 1024 * 1024 // 10MB NDJSON line cap
	stderrTailCap  = 64 * 1024        // 64KB stderr diagnostic cap
	killGraceDelay = 3 * time.Second
)

// sanitizeEnvForRequest merges runner-specific strip keys with req.StripEnv and applies req.Env.
func sanitizeEnvForRequest(req RunRequest, defaultStrip ...string) []string {
	var strip []string
	if len(defaultStrip) > 0 || len(req.StripEnv) > 0 {
		strip = make([]string, 0, len(defaultStrip)+len(req.StripEnv))
		strip = append(strip, defaultStrip...)
		strip = append(strip, req.StripEnv...)
	}
	return sanitizeEnv(req.Cwd, strip, req.Env)
}

// sanitizeEnv copies os.Environ, strips unwanted vars, syncs PWD/INIT_CWD when cwd is set,
// and ensures the directory containing CLOWDER_BIN is on PATH so agents can run `clowder` directly.
func sanitizeEnv(cwd string, stripKeys []string, extra map[string]string) []string {
	// Background agent turns must never block on interactive Git prompts/GCM dialogs.
	// This only touches agent run environments, not interactive login flows.
	return procutil.WithNonInteractiveGitEnv(sanitizeEnvForOS(os.Environ(), cwd, stripKeys, extra, goruntime.GOOS))
}

func sanitizeEnvForOS(baseEnv []string, cwd string, stripKeys []string, extra map[string]string, goos string) []string {
	caseInsensitive := goos == "windows"
	normKey := func(k string) string {
		if caseInsensitive {
			return strings.ToUpper(k)
		}
		return k
	}

	strip := map[string]bool{
		normKey("LS_COLORS"): true,
		normKey("LSCOLORS"):  true,
	}
	for _, k := range stripKeys {
		strip[normKey(k)] = true
	}
	overriddenKeys := make(map[string]bool, len(extra))
	for k := range extra {
		overriddenKeys[normKey(k)] = true
	}

	var (
		hasProxy    bool
		noProxyVal  string
		noProxySeen bool
		clowderBin  string
	)
	env := make([]string, 0, len(baseEnv)+len(extra)+5)
	for _, kv := range baseEnv {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		nk := normKey(k)
		if strip[nk] {
			continue
		}
		if cwd != "" && (nk == normKey("PWD") || nk == normKey("INIT_CWD")) {
			continue
		}
		if overriddenKeys[nk] {
			continue
		}
		switch strings.ToUpper(k) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY":
			if strings.TrimSpace(v) != "" {
				hasProxy = true
			}
		case "NO_PROXY":
			noProxySeen = true
			if noProxyVal == "" {
				noProxyVal = v
			} else if v != "" {
				noProxyVal = noProxyVal + "," + v
			}
			continue
		case "CLOWDER_BIN":
			clowderBin = v
		}
		env = append(env, kv)
	}
	if cwd != "" {
		env = append(env, "PWD="+cwd, "INIT_CWD="+cwd)
	}
	for k, v := range extra {
		switch strings.ToUpper(k) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY":
			if strings.TrimSpace(v) != "" {
				hasProxy = true
			}
		case "NO_PROXY":
			noProxySeen = true
			if noProxyVal == "" {
				noProxyVal = v
			} else if v != "" {
				noProxyVal = noProxyVal + "," + v
			}
			continue
		case "CLOWDER_BIN":
			clowderBin = v
		}
		env = append(env, k+"="+v)
	}
	// Ensure local Clowder API / MCP loopback traffic always bypasses corporate/local HTTP proxies.
	if hasProxy || noProxySeen {
		merged := ensureLoopbackNoProxy(noProxyVal)
		env = append(env, "NO_PROXY="+merged)
		if !caseInsensitive {
			env = append(env, "no_proxy="+merged)
		}
	}
	if binDir := clowderBinDirForOS(clowderBin, goos); binDir != "" {
		env = ensureDirOnPathForOS(env, binDir, goos)
	}
	return env
}

func clowderBinDirForOS(binPath, goos string) string {
	binPath = strings.TrimSpace(binPath)
	if binPath == "" {
		return ""
	}
	if goos == "windows" {
		isDriveAbs := len(binPath) >= 3 &&
			((binPath[0] >= 'a' && binPath[0] <= 'z') || (binPath[0] >= 'A' && binPath[0] <= 'Z')) &&
			binPath[1] == ':' && (binPath[2] == '\\' || binPath[2] == '/')
		isUNC := strings.HasPrefix(binPath, `\\`) || strings.HasPrefix(binPath, "//")
		if !isDriveAbs && !isUNC {
			return ""
		}
		idx := strings.LastIndexAny(binPath, `/\`)
		if idx < 0 {
			return ""
		}
		if isDriveAbs && idx == 2 {
			return strings.ReplaceAll(binPath[:3], "/", `\`)
		}
		dir := strings.TrimRight(binPath[:idx], `/\`)
		if dir == "" {
			return ""
		}
		dir = strings.ReplaceAll(dir, "/", `\`)
		if len(dir) == 2 && dir[1] == ':' {
			dir += `\`
		}
		return dir
	}
	if !strings.HasPrefix(binPath, "/") {
		return ""
	}
	idx := strings.LastIndexByte(binPath, '/')
	if idx <= 0 {
		return "/"
	}
	dir := strings.TrimRight(binPath[:idx], "/")
	if dir == "" {
		return "/"
	}
	return dir
}

func normalizePathEntryForOS(entry, goos string) string {
	s := strings.TrimSpace(entry)
	if goos == "windows" {
		s = strings.Trim(s, `"`)
		s = strings.TrimSpace(s)
		s = strings.ReplaceAll(s, "/", `\`)
		if len(s) > 3 || (len(s) > 1 && s[1] != ':') {
			s = strings.TrimRight(s, `\`)
		}
		if len(s) == 2 && s[1] == ':' {
			s += `\`
		}
		return strings.ToLower(s)
	}
	if len(s) > 1 {
		s = strings.TrimRight(s, "/")
		if s == "" {
			return "/"
		}
	}
	return s
}

func ensureDirOnPathForOS(env []string, dir, goos string) []string {
	caseInsensitive := goos == "windows"
	listSep := ":"
	if caseInsensitive {
		listSep = ";"
	}
	normDir := normalizePathEntryForOS(dir, goos)
	for i, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		isPathKey := k == "PATH"
		if caseInsensitive {
			isPathKey = strings.EqualFold(k, "PATH")
		}
		if !isPathKey {
			continue
		}
		for _, elem := range strings.Split(v, listSep) {
			if normalizePathEntryForOS(elem, goos) == normDir {
				return env
			}
		}
		if strings.TrimSpace(v) == "" {
			env[i] = k + "=" + dir
		} else {
			env[i] = k + "=" + dir + listSep + v
		}
		return env
	}
	return append(env, "PATH="+dir)
}

func ensureLoopbackNoProxy(existing string) string {
	var parts []string
	seen := map[string]bool{}
	add := func(item string) {
		item = strings.TrimSpace(item)
		if item == "" {
			return
		}
		key := strings.ToLower(item)
		if seen[key] {
			return
		}
		seen[key] = true
		parts = append(parts, item)
	}
	for _, p := range strings.Split(existing, ",") {
		add(p)
	}
	add("localhost")
	add("127.0.0.1")
	add("::1")
	return strings.Join(parts, ",")
}

// tailBuffer keeps only the last capBytes written to it.
type tailBuffer struct {
	mu       sync.Mutex
	buf      bytes.Buffer
	capBytes int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf.Write(p)
	if t.buf.Len() > t.capBytes {
		excess := t.buf.Len() - t.capBytes
		t.buf.Next(excess)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(t.buf.String())
}

type lineHandler func(line []byte, emit func(Event))

type managedProcess struct {
	cmd        *exec.Cmd
	guard      *processGuard
	stdin      io.WriteCloser
	stdout     io.ReadCloser
	stderrTail *tailBuffer
	doneProc   chan struct{}
	cleanup    func()
}

type stderrCallbackWriter func(chunk string)

func (fn stderrCallbackWriter) Write(p []byte) (int, error) {
	if len(p) > 0 && fn != nil {
		fn(string(p))
	}
	return len(p), nil
}

func startManagedProcess(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	cleanup func(),
) (*managedProcess, error) {
	return startManagedProcessWithStderr(ctx, binary, args, cwd, env, cleanup, nil)
}

func startManagedProcessWithStderr(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	cleanup func(),
	onStderr func(chunk string),
) (*managedProcess, error) {
	if resolved, ok := ResolveCLIBinary(binary); ok {
		binary = resolved
	} else if _, err := exec.LookPath(binary); err != nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, fmt.Errorf("CLI %q not found in PATH: %w", binary, err)
	}

	cmd := exec.Command(binary, args...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = WithAgyAutoUpdateDisabledIfAgy(binary, env)
	configureProcessGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		if cleanup != nil {
			cleanup()
		}
		return nil, err
	}
	stderrTail := &tailBuffer{capBytes: stderrTailCap}
	if onStderr != nil {
		cmd.Stderr = io.MultiWriter(stderrTail, stderrCallbackWriter(onStderr))
	} else {
		cmd.Stderr = stderrTail
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		if cleanup != nil {
			cleanup()
		}
		return nil, fmt.Errorf("start %s: %w", binary, err)
	}

	guard := attachProcessGuard(cmd)
	doneProc := make(chan struct{})
	// Watch context cancellation and tear down the child process tree cleanly.
	go func() {
		select {
		case <-ctx.Done():
			guard.Terminate(cmd, killGraceDelay, doneProc)
		case <-doneProc:
		}
	}()

	return &managedProcess{
		cmd:        cmd,
		guard:      guard,
		stdin:      stdin,
		stdout:     stdout,
		stderrTail: stderrTail,
		doneProc:   doneProc,
		cleanup:    cleanup,
	}, nil
}

func (p *managedProcess) snapshotTree() {
	if p == nil {
		return
	}
	p.guard.SnapshotTree(p.cmd)
}

func (p *managedProcess) killNow() {
	if p == nil {
		return
	}
	p.guard.KillNow(p.cmd)
}

// emitEventUnlessCanceled forwards streaming events while ctx is still live,
// guaranteeing zero post-cancel event leakage (unlike an unguarded select).
func emitEventUnlessCanceled(ctx context.Context, ch chan<- Event, ev Event) bool {
	if ctx.Err() != nil {
		return false
	}
	select {
	case ch <- ev:
		return true
	case <-ctx.Done():
		return false
	}
}

// emitTerminalEvent delivers final cancel/error/done events reliably even after
// ctx has been canceled, bounded so a stopped consumer cannot leak a goroutine.
func emitTerminalEvent(ch chan<- Event, ev Event) {
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	select {
	case ch <- ev:
	case <-timer.C:
	}
}

func (p *managedProcess) waitAndFinish() error {
	err := p.cmd.Wait()
	p.guard.Close()
	close(p.doneProc)
	if p.cleanup != nil {
		p.cleanup()
	}
	return err
}

// runStreamingCLI spawns a one-shot CLI command, feeds stdinPrompt on stdin and closes EOF,
// parses stdout line-by-line via handleLine, and ensures SIGTERM -> SIGKILL cleanup on ctx cancel.
func runStreamingCLI(
	ctx context.Context,
	binary string,
	args []string,
	cwd string,
	env []string,
	stdinPrompt string,
	cleanup func(),
	handleLine lineHandler,
) (RunHandle, error) {
	proc, err := startManagedProcess(ctx, binary, args, cwd, env, cleanup)
	if err != nil {
		return nil, err
	}

	// Feed prompt on stdin asynchronously and close EOF.
	go func() {
		_, _ = io.WriteString(proc.stdin, stdinPrompt)
		_ = proc.stdin.Close()
	}()

	ch := make(chan Event, 64)
	go func() {
		defer close(ch)

		emit := func(ev Event) {
			emitEventUnlessCanceled(ctx, ch, ev)
		}

		scanner := bufio.NewScanner(proc.stdout)
		scanner.Buffer(make([]byte, 64*1024), maxLineBytes)
		var sawError bool
		for scanner.Scan() {
			if ctx.Err() != nil {
				break
			}
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			handleLine(line, func(ev Event) {
				if ev.Kind == EventError {
					sawError = true
				}
				emit(ev)
			})
		}

		waitErr := proc.waitAndFinish()

		if ctx.Err() != nil {
			emitTerminalEvent(ch, Event{Kind: EventError, Err: "已取消执行"})
			emitTerminalEvent(ch, Event{Kind: EventDone})
			return
		}
		if waitErr != nil && !sawError {
			msg := waitErr.Error()
			if tail := proc.stderrTail.String(); tail != "" {
				msg = fmt.Sprintf("%s: %s", msg, tail)
			}
			emitTerminalEvent(ch, Event{Kind: EventError, Err: msg})
		}
		emitTerminalEvent(ch, Event{Kind: EventDone})
	}()

	return staticRunHandle{events: ch}, nil
}

// composePromptWithSystemAndImages builds a plain-text prompt for CLIs without
// dedicated system-prompt or native image-block flags.
func composePromptWithSystemAndImages(prompt, systemPrompt string, includeSystem bool, attachments []Attachment) string {
	var b strings.Builder
	if includeSystem && strings.TrimSpace(systemPrompt) != "" {
		b.WriteString("<system>\n")
		b.WriteString(systemPrompt)
		b.WriteString("\n</system>\n\n")
	}
	b.WriteString(prompt)

	var imgPaths []string
	for _, att := range attachments {
		if att.IsImage && strings.TrimSpace(att.Path) != "" {
			imgPaths = append(imgPaths, att.Path)
		}
	}
	if len(imgPaths) > 0 {
		b.WriteString("\n\n[Attached local image files — inspect via file/read tool if supported]\n")
		for _, p := range imgPaths {
			b.WriteString("- ")
			b.WriteString(p)
			b.WriteByte('\n')
		}
	}
	return b.String()
}
