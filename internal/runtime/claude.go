package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	maxClaudeInlineImageBytes    = 4 * 1024 * 1024 // 4 MB raw file cap for base64 image blocks
	defaultClaudeResultExitGrace = 10 * time.Second
)

// ClaudeRateLimitInfo carries passive quota telemetry emitted by Claude Code's
// `rate_limit_event` stream frames (derived from Anthropic's unified rate-limit headers).
type ClaudeRateLimitInfo struct {
	RateLimitType  string  // empty when the frame carried no utilization reading
	Utilization    float64 // 0..1 fraction (or 0..100 if > 1)
	ResetsAt       int64   // Unix seconds
	Status         string  // allowed | allowed_warning | rejected
	IsUsingOverage *bool
}

var (
	claudeRateLimitMu       sync.RWMutex
	claudeRateLimitObserver func(context.Context) func(ClaudeRateLimitInfo)
)

// SetClaudeRateLimitObserver registers a passive listener notified whenever Claude Code
// emits a `rate_limit_event` during a normal turn.
func SetClaudeRateLimitObserver(fn func(context.Context) func(ClaudeRateLimitInfo)) {
	claudeRateLimitMu.Lock()
	claudeRateLimitObserver = fn
	claudeRateLimitMu.Unlock()
}

func bindClaudeRateLimit(ctx context.Context) func(ClaudeRateLimitInfo) {
	claudeRateLimitMu.RLock()
	fn := claudeRateLimitObserver
	claudeRateLimitMu.RUnlock()
	if fn != nil {
		return fn(ctx)
	}
	return nil
}

// ClaudeRunner invokes `claude -p --input-format stream-json --output-format stream-json`
// with a bidirectional stdin pipe so mid-turn Steer() messages are injected live.
type ClaudeRunner struct {
	Binary          string        // defaults to "claude"
	Args            []string      // optional override for tests
	resultExitGrace time.Duration // optional override for tests; defaults to defaultClaudeResultExitGrace
}

type claudeRunHandle struct {
	events <-chan Event

	mu               sync.Mutex
	stdin            io.WriteCloser
	closed           atomic.Bool
	sawInitialReplay bool
	sentMessages     int
	replayedMessages int
	pendingSteers    map[string]struct{}
	reportTimer      *time.Timer                   // deadline for a follow-up on a finished background task
	backgroundPrompt func(running []string) string // RunRequest.BackgroundPrompt
	resultClosed     chan struct{}                 // closed when a result, not a cancel, ends the turn
	endOnce          sync.Once
}

func (h *claudeRunHandle) Events() <-chan Event {
	return h.events
}

func (h *claudeRunHandle) Steer(ctx context.Context, text string, attachments ...Attachment) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	msgUUID := uuid.NewString()
	frame, err := marshalClaudeUserFrameWithUUID(msgUUID, text, attachments)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed.Load() || h.stdin == nil {
		return ErrSteerClosed
	}
	if _, err := h.stdin.Write(frame); err != nil {
		return err
	}
	h.stopReportTimerLocked()
	if h.pendingSteers == nil {
		h.pendingSteers = map[string]struct{}{}
	}
	h.sentMessages++
	h.pendingSteers[msgUUID] = struct{}{}
	return nil
}

func (h *claudeRunHandle) markUserReplay(uuid string) {
	h.mu.Lock()
	h.sawInitialReplay = true
	h.replayedMessages++
	if uuid != "" && h.pendingSteers != nil {
		delete(h.pendingSteers, uuid)
	}
	if h.replayedMessages >= h.sentMessages {
		clear(h.pendingSteers)
	}
	h.mu.Unlock()
}

// finishResult closes stdin once every sent steer frame has been replayed by Claude
// (or immediately when the result is an error or the CLI does not emit user replays).
// Checking pendingSteers and closing stdin under the same mutex eliminates races
// between an arriving Steer() and end-of-turn shutdown. Returns true when this call
// closed stdin.
func (h *claudeRunHandle) finishResult(isError bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if isError || !h.sawInitialReplay || len(h.pendingSteers) == 0 {
		return h.endTurnLocked()
	}
	return false
}

func (h *claudeRunHandle) endTurnLocked() bool {
	h.endOnce.Do(func() { close(h.resultClosed) })
	return h.closeStdin()
}

func (h *claudeRunHandle) closeStdin() bool {
	// Do not wait on h.mu: Steer() may be blocked on a full stdin pipe.
	if h.closed.CompareAndSwap(false, true) {
		if h.stdin != nil {
			_ = h.stdin.Close()
		}
		return true
	}
	return false
}

func isSupportedInlineImageMIME(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

func marshalClaudeUserFrameWithUUID(uuid, text string, attachments []Attachment) ([]byte, error) {
	var blocks []map[string]any
	for _, att := range attachments {
		if !att.IsImage || att.Path == "" || !isSupportedInlineImageMIME(att.MimeType) {
			continue
		}
		info, err := os.Stat(att.Path)
		if err != nil || info.IsDir() || info.Size() == 0 || info.Size() > maxClaudeInlineImageBytes {
			continue
		}
		raw, err := os.ReadFile(att.Path)
		if err != nil {
			continue
		}
		blocks = append(blocks, map[string]any{
			"type": "image",
			"source": map[string]any{
				"type":       "base64",
				"media_type": strings.ToLower(strings.TrimSpace(att.MimeType)),
				"data":       base64.StdEncoding.EncodeToString(raw),
			},
		})
	}

	var msgContent any = text
	if len(blocks) > 0 {
		blocks = append(blocks, map[string]any{
			"type": "text",
			"text": text,
		})
		msgContent = blocks
	}

	payload := map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": msgContent,
		},
	}
	if uuid != "" {
		payload["uuid"] = uuid
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func buildClaudeArgs(req RunRequest, sysPromptFile string) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--replay-user-messages",
		"--verbose",
		"--permission-mode", "bypassPermissions",
	}
	if req.Model != "" {
		args = append(args, "--model", req.Model)
	}
	if effort := strings.TrimSpace(req.ReasoningEffort); effort != "" {
		args = append(args, "--effort", effort)
	}
	if req.SessionID != "" {
		args = append(args, "--resume", req.SessionID)
	}
	for _, dir := range req.AdditionalDirs {
		if d := strings.TrimSpace(dir); d != "" {
			args = append(args, "--add-dir", d)
		}
	}
	if sysPromptFile != "" {
		args = append(args, "--system-prompt-file", sysPromptFile)
	}
	return args
}

func writeClaudeSystemPromptTempFile(prompt string) (string, error) {
	if strings.TrimSpace(prompt) == "" {
		return "", nil
	}
	f, err := os.CreateTemp("", "clowder-claude-sys-*.md")
	if err != nil {
		return "", fmt.Errorf("create system prompt temp file: %w", err)
	}
	tmpPath := f.Name()
	if _, err := f.WriteString(prompt); err != nil {
		_ = f.Close()
		_ = procutil.Remove(tmpPath)
		return "", err
	}
	_ = f.Close()
	return tmpPath, nil
}

func claudeRunEnvSpec(req RunRequest) (strip []string, extra map[string]string) {
	strip = []string{"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"}
	ttl := strings.TrimSpace(req.ClaudeCacheTTL)
	if ttl != "5m" && ttl != "1h" {
		return strip, req.Env
	}
	extra = make(map[string]string, len(req.Env)+2)
	for k, v := range req.Env {
		if strings.EqualFold(k, "CLAUDE_CODE_PROMPT_CACHE_TTL") || strings.EqualFold(k, "ENABLE_PROMPT_CACHING_1H") {
			continue
		}
		extra[k] = v
	}
	extra["CLAUDE_CODE_PROMPT_CACHE_TTL"] = ttl
	if ttl == "1h" {
		extra["ENABLE_PROMPT_CACHING_1H"] = "1"
	} else {
		strip = append(strip, "ENABLE_PROMPT_CACHING_1H")
	}
	return strip, extra
}

func claudeRunEnv(req RunRequest) []string {
	strip, extra := claudeRunEnvSpec(req)
	req.Env = extra
	return sanitizeEnvForRequest(req, strip...)
}

func (r *ClaudeRunner) Run(ctx context.Context, req RunRequest) (RunHandle, error) {
	bin := r.Binary
	if bin == "" {
		bin = "claude"
	}

	tmpPath, err := writeClaudeSystemPromptTempFile(req.SystemPrompt)
	if err != nil {
		return nil, err
	}
	args := buildClaudeArgs(req, tmpPath)
	if len(r.Args) > 0 {
		args = r.Args
	}

	env := claudeRunEnv(req)
	parser := newClaudeStreamParser()
	if strings.TrimSpace(req.Env["CLAUDE_CONFIG_DIR"]) == "" && strings.TrimSpace(req.Env["CLAUDE_CODE_OAUTH_TOKEN"]) == "" {
		parser.onRateLimit = bindClaudeRateLimit(ctx)
	}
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

	initialFrame, err := marshalClaudeUserFrameWithUUID(uuid.NewString(), req.Prompt, req.Attachments)
	if err != nil {
		proc.killNow()
		procCancel()
		_ = proc.stdin.Close()
		_ = proc.waitAndFinish()
		return nil, err
	}

	ch := make(chan Event, 64)
	handle := &claudeRunHandle{
		events:           ch,
		stdin:            proc.stdin,
		sentMessages:     1,
		pendingSteers:    map[string]struct{}{},
		backgroundPrompt: req.BackgroundPrompt,
		resultClosed:     make(chan struct{}),
	}
	parser.onUserReplay = handle.markUserReplay
	exitGrace := r.resultExitGrace
	if exitGrace <= 0 {
		exitGrace = defaultClaudeResultExitGrace
	}
	done := make(chan struct{})
	var resultKillForced atomic.Bool
	cancelWait := func() {
		// Snapshot descendants before closing stdin so Store/MSIX children
		// cannot detach while the CLI tears down intermediate shells.
		proc.snapshotTree()
		handle.closeStdin()
		timer := time.NewTimer(cancelGracePeriod)
		defer timer.Stop()
		select {
		case <-done:
		case <-timer.C:
			proc.killNow()
		}
	}
	// Establish the cancel escape hatch BEFORE any potentially blocking write:
	// a child that never reads stdin can fill the pipe on the initial frame.
	go func() {
		select {
		case <-ctx.Done():
			cancelWait()
		case <-handle.resultClosed:
			timer := time.NewTimer(exitGrace)
			defer timer.Stop()
			select {
			case <-done:
			case <-ctx.Done():
				cancelWait()
			case <-timer.C:
				proc.snapshotTree()
				resultKillForced.Store(true)
				proc.killNow()
			}
		case <-done:
		}
	}()

	// Start draining stdout before writing the initial frame: Windows anonymous
	// pipes default to 4 KiB, so a CLI that emits >4 KiB of startup frames (e.g.
	// SessionStart hook output) before reading stdin deadlocks with any >4 KiB prompt.
	go streamClaudeOutput(ctx, procCtx, proc, procCancel, handle, parser, ch, done, exitGrace, &resultKillForced)

	// Send initial prompt frame while keeping stdin open for mid-turn Steer().
	if _, err := proc.stdin.Write(initialFrame); err != nil {
		handle.closeStdin()
		proc.killNow()
		procCancel()
		<-done
		if ctx.Err() == nil {
			if msg := strings.TrimSpace(parser.lastSyntheticAPIError); msg != "" {
				return nil, fmt.Errorf("write claude initial prompt: %w: %s", err, msg)
			}
			if tail := proc.stderrTail.String(); tail != "" {
				return nil, fmt.Errorf("write claude initial prompt: %w: %s", err, tail)
			}
		}
		return nil, fmt.Errorf("write claude initial prompt: %w", err)
	}

	return handle, nil
}

func streamClaudeOutput(ctx, procCtx context.Context, proc *managedProcess, procCancel context.CancelFunc, handle *claudeRunHandle, parser *claudeStreamParser, ch chan Event, done chan struct{}, exitGrace time.Duration, resultKillForced *atomic.Bool) {
	defer close(ch)
	defer handle.closeStdin()
	defer procCancel()
	defer close(done)

	emit := func(ev Event) {
		if ctx.Err() != nil || procCtx.Err() != nil {
			return
		}
		select {
		case ch <- ev:
		case <-ctx.Done():
		case <-procCtx.Done():
		}
	}

	scanner := bufio.NewScanner(proc.stdout)
	scanner.Buffer(make([]byte, 64*1024), maxLineBytes)
	var sawError bool
	for scanner.Scan() {
		if ctx.Err() != nil || procCtx.Err() != nil {
			break
		}
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		isResult := parser.HandleLine(line, func(ev Event) {
			switch ev.Kind {
			case EventError:
				sawError = true
			case EventSessionInit:
				handle.markQueryStarted()
			}
			emit(ev)
		})
		if isResult && (parser.lastResultIsError || !handle.holdForBackground(&parser.background, exitGrace)) {
			handle.finishResult(parser.lastResultIsError)
		}
	}

	waitErr := proc.waitAndFinish()
	sawResult := false
	select {
	case <-handle.resultClosed:
		sawResult = true
	default:
	}

	if procCtx.Err() != nil {
		// Aborted before Run returned a handle; no consumer is reading ch.
		return
	}

	if ctx.Err() != nil {
		emitTerminalEvent(ch, Event{Kind: EventError, Err: "已取消执行"})
		emitTerminalEvent(ch, Event{Kind: EventDone})
		return
	}
	if !sawError && (!sawResult || (waitErr != nil && !(resultKillForced.Load() && !parser.lastResultIsError))) {
		msg := strings.TrimSpace(parser.lastSyntheticAPIError)
		if msg == "" {
			msg = "claude 进程未返回结果事件即提前退出"
			if waitErr != nil {
				msg = waitErr.Error()
			}
			if tail := proc.stderrTail.String(); tail != "" {
				msg = fmt.Sprintf("%s: %s", msg, tail)
			}
		}
		emitTerminalEvent(ch, Event{Kind: EventError, Err: msg})
	}
	emitTerminalEvent(ch, Event{Kind: EventDone})
}

func formatClaudeTaskProgressLine(subtype, lastTool, description, summary, status string) string {
	if s := strings.TrimSpace(summary); s != "" {
		return truncateAntigravityRunes(s, 96)
	}
	if t := strings.TrimSpace(lastTool); t != "" {
		if d := strings.TrimSpace(description); d != "" {
			return truncateAntigravityRunes(t+" · "+d, 96)
		}
		return "调用 " + t
	}
	if d := strings.TrimSpace(description); d != "" {
		return truncateAntigravityRunes(d, 96)
	}
	switch subtype {
	case "task_started":
		return "子代理已启动"
	case "task_notification":
		if st := strings.TrimSpace(status); st != "" {
			return "子代理状态：" + st
		}
		return "子代理状态更新"
	default:
		return ""
	}
}

func summarizeClaudeSubagentTool(name string, rawInput json.RawMessage) string {
	var args map[string]any
	if len(bytes.TrimSpace(rawInput)) > 0 {
		_ = json.Unmarshal(rawInput, &args)
	}
	norm := strings.ToLower(strings.TrimSpace(name))
	strArg := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := args[k].(string); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	switch norm {
	case "read", "read_file":
		if p := strArg("file_path", "path"); p != "" {
			return "读取 " + filepath.Base(p)
		}
		return "读取文件"
	case "edit", "multiedit", "edit_file":
		if p := strArg("file_path", "path"); p != "" {
			return "编辑 " + filepath.Base(p)
		}
		return "编辑文件"
	case "write", "write_file":
		if p := strArg("file_path", "path"); p != "" {
			return "写入 " + filepath.Base(p)
		}
		return "写入文件"
	case "bash", "shell":
		if cmd := strArg("command", "cmd"); cmd != "" {
			return "运行 " + truncateAntigravityRunes(strings.Join(strings.Fields(cmd), " "), 52)
		}
		return "运行命令"
	case "grep", "glob":
		if q := strArg("pattern", "query"); q != "" {
			return "搜索 " + truncateAntigravityRunes(q, 48)
		}
		return "搜索代码"
	case "websearch", "webfetch":
		if q := strArg("query", "url"); q != "" {
			return "联网 " + truncateAntigravityRunes(q, 48)
		}
		return "联网检索"
	default:
		return "调用 " + strings.TrimSpace(name)
	}
}
