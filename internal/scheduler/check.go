package scheduler

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	DefaultCheckTimeoutSec = 30
	MaxCheckTimeoutSec     = 300
	maxCheckStdoutBytes    = 16 * 1024
	maxCheckStderrBytes    = 8 * 1024
)

const (
	CheckStatusMatched = "matched"
	CheckStatusSkipped = "skipped"
	CheckStatusError   = "error"
)

const (
	envCheckState     = "CLOWDER_CHECK_STATE"
	envScheduleDry    = "CLOWDER_SCHEDULE_DRY_RUN"
	checkStateDirName = "schedule-checks"
	checkStateSuffix  = ".state.json"
)

// CheckResult captures the outcome of running a schedule's pre-flight check script.
//
// Exit code contract:
//   - 0      -> matched (wake agents and pass stdout as context)
//   - 1      -> skipped (condition not met; silent no-op, zero token cost)
//   - >= 2 / timeout / execution failure -> error (wake agents to diagnose and repair script)
type CheckResult struct {
	Status     string `json:"status"`
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout,omitempty"`
	Stderr     string `json:"stderr,omitempty"`
	Summary    string `json:"summary"`
	DurationMS int64  `json:"durationMs"`
	Truncated  bool   `json:"truncated,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
	WorkingDir string `json:"workingDir,omitempty"`
}

// limitedBuffer keeps up to limit bytes while silently draining any further writes
// so a chatty subprocess never blocks or receives SIGPIPE on stdout/stderr.
type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.buf.Len() < l.limit {
		remain := l.limit - l.buf.Len()
		if len(p) <= remain {
			l.buf.Write(p)
		} else {
			l.buf.Write(p[:remain])
			l.truncated = true
		}
	} else if len(p) > 0 {
		l.truncated = true
	}
	return len(p), nil
}

func (l *limitedBuffer) String() string {
	return strings.TrimSpace(l.buf.String())
}

// NormalizeCheckTimeout clamps timeout seconds to [1, MaxCheckTimeoutSec], defaulting to DefaultCheckTimeoutSec.
func NormalizeCheckTimeout(sec int) int {
	if sec <= 0 {
		return DefaultCheckTimeoutSec
	}
	if sec > MaxCheckTimeoutSec {
		return MaxCheckTimeoutSec
	}
	return sec
}

// ValidateProjectPaths cleans, expands ~, deduplicates (case-insensitively on Windows),
// and verifies that every non-empty configured project path exists and is a directory.
// Empty/whitespace-only entries are ignored; an empty list returns (nil, nil).
func ValidateProjectPaths(paths []string) ([]string, error) {
	return engine.ValidateScheduleProjectPaths(paths)
}

func resolveCheckWorkingDir(projectPaths []string) (string, error) {
	valid, err := ValidateProjectPaths(projectPaths)
	if err != nil {
		return "", err
	}
	if len(valid) > 0 {
		return valid[0], nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home, nil
	}
	return "", nil
}

// ScheduleCheckStatePath returns the host-owned check-state file path for
// scheduleID derived from the SQLite database path. It returns "" for a missing
// schedule ID or a non-file database (":memory:").
func ScheduleCheckStatePath(dbPath, scheduleID string) string {
	dbPath = strings.TrimSpace(dbPath)
	scheduleID = strings.TrimSpace(scheduleID)
	if dbPath == "" || dbPath == ":memory:" || scheduleID == "" {
		return ""
	}
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return scheduleCheckStatePath(filepath.Dir(abs), scheduleID)
}

// scheduleCheckStatePath returns the deterministic state file path for one schedule
// inside dir. The schedule ID is hashed into the file name so arbitrary IDs can
// never escape the directory.
func scheduleCheckStatePath(dir, scheduleID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(scheduleID)))
	return filepath.Join(dir, checkStateDirName, hex.EncodeToString(sum[:16])+checkStateSuffix)
}

// scheduleStatePath resolves the host-owned state path from the scheduler's store
// so trial and formal checks always share the same real data directory.
func (s *Scheduler) scheduleStatePath(scheduleID string) (string, error) {
	if strings.TrimSpace(scheduleID) == "" {
		return "", fmt.Errorf("schedule id is required for check state isolation")
	}
	if s.store == nil {
		return "", fmt.Errorf("scheduler store is not configured")
	}
	statePath := ScheduleCheckStatePath(s.store.Path(), scheduleID)
	if statePath == "" {
		return "", fmt.Errorf("schedule check state requires a file-backed database")
	}
	return statePath, nil
}

// RunCheck executes a schedule's pre-flight condition script locally without waking any agent.
// It is the read-only trial path: the script receives CLOWDER_SCHEDULE_DRY_RUN=1
// and writes no state.
func RunCheck(ctx context.Context, sc store.Schedule) CheckResult {
	return runCheckWithEnv(ctx, sc, checkEnvOptions{dryRun: true})
}

// RunCheckWithState is RunCheck with a read-only CLOWDER_CHECK_STATE path so a saved
// schedule's trial can inherit the host-managed cooldown state. Callers derive the
// path from the store via ScheduleCheckStatePath; it never writes that path.
func RunCheckWithState(ctx context.Context, sc store.Schedule, statePath string) CheckResult {
	return runCheckWithEnv(ctx, sc, checkEnvOptions{dryRun: true, statePath: statePath})
}

// WebhookCheckRequest configures a pre-flight local condition script for an incoming event.
type WebhookCheckRequest struct {
	SourceID     string
	SourceName   string
	EventType    string
	Title        string
	URL          string
	TopicID      string
	ProjectPaths []string
	CheckCmd     string
	TimeoutSec   int
	Stdin        []byte
	BatchCount   int
	DroppedCount int
}

// RunWebhookCheck executes an external event source's optional pre-flight check script
// using the same cross-platform shell, timeout, output truncation, and exit-code
// classification contract as schedule checks.
func RunWebhookCheck(ctx context.Context, req WebhookCheckRequest) CheckResult {
	script := strings.TrimSpace(req.CheckCmd)
	if script == "" {
		return CheckResult{Status: CheckStatusMatched, Summary: "未配置前置条件"}
	}
	wd, wdErr := resolveCheckWorkingDir(req.ProjectPaths)
	if wdErr != nil {
		return CheckResult{Status: CheckStatusError, ExitCode: -1, Summary: wdErr.Error()}
	}
	batchCount := max(1, req.BatchCount)
	env := filteredProcessEnv(func(name string) bool {
		return strings.HasPrefix(strings.ToUpper(name), "CLOWDER_EVENT_")
	},
		"CLOWDER_EVENT_SOURCE_ID="+strings.TrimSpace(req.SourceID),
		"CLOWDER_EVENT_SOURCE_NAME="+strings.TrimSpace(req.SourceName),
		"CLOWDER_EVENT_TYPE="+strings.TrimSpace(req.EventType),
		"CLOWDER_EVENT_TITLE="+strings.TrimSpace(req.Title),
		"CLOWDER_EVENT_URL="+strings.TrimSpace(req.URL),
		"CLOWDER_EVENT_TOPIC_ID="+strings.TrimSpace(req.TopicID),
		fmt.Sprintf("CLOWDER_EVENT_BATCH_COUNT=%d", batchCount),
		fmt.Sprintf("CLOWDER_EVENT_DROPPED_COUNT=%d", max(0, req.DroppedCount)),
	)
	return executeShellCheck(ctx, script, wd, req.TimeoutSec, req.Stdin, env)
}

func filteredProcessEnv(drop func(name string) bool, extra ...string) []string {
	base := os.Environ()
	env := make([]string, 0, len(base)+len(extra))
	for _, kv := range base {
		name, _, _ := strings.Cut(kv, "=")
		if drop != nil && drop(name) {
			continue
		}
		env = append(env, kv)
	}
	return append(env, extra...)
}

func executeShellCheck(ctx context.Context, script, wd string, timeoutSec int, stdin []byte, env []string) CheckResult {
	clowderruntime.HydrateProcessPATH(false)
	timeoutSec = NormalizeCheckTimeout(timeoutSec)
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	cmd := buildShellCheckCmd(runCtx, script, wd)
	if len(stdin) > 0 {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	cmd.Env = env

	stdout := &limitedBuffer{limit: maxCheckStdoutBytes}
	stderr := &limitedBuffer{limit: maxCheckStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	start := time.Now()
	err := cmd.Run()
	durMS := time.Since(start).Milliseconds()

	outStr := stdout.String()
	errStr := stderr.String()
	if stdout.truncated && outStr != "" {
		outStr += "\n…（输出超过 16KB 已截断）"
	}
	res := CheckResult{
		Stdout: outStr, Stderr: errStr, DurationMS: durMS,
		Truncated: stdout.truncated || stderr.truncated, WorkingDir: wd,
	}
	return classifyCheckResult(res, runCtx.Err(), err, timeoutSec)
}

func buildShellCheckCmd(runCtx context.Context, script, wd string) *exec.Cmd {
	var cmd *exec.Cmd
	if goruntime.GOOS == "windows" {
		psScript := "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; " + script
		cmd = procutil.CommandContextTree(runCtx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", psScript)
	} else {
		cmd = procutil.CommandContextTree(runCtx, "/bin/sh", "-c", script)
	}
	if wd != "" {
		cmd.Dir = wd
	}
	return cmd
}

type checkEnvOptions struct {
	dryRun    bool
	statePath string
}

func runCheckWithEnv(ctx context.Context, sc store.Schedule, opts checkEnvOptions) CheckResult {
	script := strings.TrimSpace(sc.CheckCmd)
	if script == "" {
		return CheckResult{Status: CheckStatusMatched, Summary: "未配置前置条件"}
	}
	wd, wdErr := resolveCheckWorkingDir(sc.ProjectPaths)
	if wdErr != nil {
		return CheckResult{Status: CheckStatusError, ExitCode: -1, Summary: wdErr.Error()}
	}
	var extra []string
	if sc.ID != "" {
		extra = append(extra, "CLOWDER_SCHEDULE_ID="+sc.ID)
	}
	if strings.TrimSpace(sc.Name) != "" {
		extra = append(extra, "CLOWDER_SCHEDULE_NAME="+strings.TrimSpace(sc.Name))
	}
	if strings.TrimSpace(sc.TopicID) != "" {
		extra = append(extra, "CLOWDER_SCHEDULE_TOPIC_ID="+strings.TrimSpace(sc.TopicID))
	}
	if sc.LastRunAt != nil && !sc.LastRunAt.IsZero() {
		extra = append(extra, "CLOWDER_SCHEDULE_LAST_RUN="+sc.LastRunAt.UTC().Format(time.RFC3339))
	}
	if opts.dryRun {
		extra = append(extra, envScheduleDry+"=1")
	}
	if opts.statePath != "" {
		extra = append(extra, envCheckState+"="+opts.statePath)
	}
	// Never inherit the host process's own protocol variables: a trial run must not
	// inherit a stale state path, and a formal run must not inherit dry-run mode.
	env := filteredProcessEnv(func(name string) bool {
		return strings.EqualFold(name, envCheckState) || strings.EqualFold(name, envScheduleDry)
	}, extra...)
	return executeShellCheck(ctx, script, wd, sc.CheckTimeoutSec, nil, env)
}

func classifyCheckResult(res CheckResult, ctxErr, runErr error, timeoutSec int) CheckResult {
	if errors.Is(ctxErr, context.DeadlineExceeded) {
		res.Status = CheckStatusError
		res.ExitCode = 124
		res.TimedOut = true
		res.Summary = fmt.Sprintf("检查脚本超时（%ds）", timeoutSec)
		return res
	}
	if errors.Is(ctxErr, context.Canceled) {
		res.Status = CheckStatusSkipped
		res.ExitCode = -1
		res.Summary = "检查已取消"
		return res
	}
	if runErr == nil {
		res.Status = CheckStatusMatched
		res.ExitCode = 0
		if line := firstCheckLine(res.Stdout, 120); line != "" {
			res.Summary = line
		} else {
			res.Summary = "条件命中（退出码 0）"
		}
		return res
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		code := exitErr.ExitCode()
		res.ExitCode = code
		if code == 1 && !isShellExecutionFailureOnExitOne(res.Stdout, res.Stderr) {
			res.Status = CheckStatusSkipped
			if line := firstCheckLine(res.Stdout, 120); line != "" {
				res.Summary = line
			} else if line := firstCheckLine(res.Stderr, 120); line != "" {
				res.Summary = line
			} else {
				res.Summary = "未命中（退出码 1）"
			}
			return res
		}
		res.Status = CheckStatusError
		detail := firstMeaningfulCheckErrorLine(res.Stderr, 120)
		if detail == "" {
			detail = firstCheckLine(res.Stdout, 120)
		}
		prefix := fmt.Sprintf("脚本异常（退出码 %d）", code)
		if code == 1 {
			prefix = "脚本执行失败（退出码 1）"
		}
		if detail != "" {
			res.Summary = fmt.Sprintf("%s：%s", prefix, detail)
		} else {
			res.Summary = prefix
		}
		return res
	}
	res.Status = CheckStatusError
	res.ExitCode = -1
	res.Summary = fmt.Sprintf("启动检查脚本失败：%s", firstCheckLine(runErr.Error(), 120))
	return res
}

// isShellExecutionFailureOnExitOne distinguishes a broken check script (syntax error,
// missing command/script, unhandled PowerShell/interpreter exception) from an intentional
// condition-not-met `exit 1`. Windows PowerShell reports parser/runtime/command-not-found
// failures with exit code 1 rather than POSIX 2/126/127.
func isShellExecutionFailureOnExitOne(stdout, stderr string) bool {
	errTrim := strings.TrimSpace(stderr)
	if errTrim == "" {
		return false
	}
	lower := strings.ToLower(errTrim)

	// PowerShell ErrorRecord markers are emitted on parser errors, missing commands/scripts,
	// parameter binding failures, and unhandled `throw` / terminating errors.
	psFailureMarkers := []string{
		"fullyqualifiederrorid",
		"categoryinfo",
		"commandnotfoundexception",
		"parentcontainserrorrecordexception",
		"parsererror",
		"is not recognized as the name of a cmdlet",
		"项识别为 cmdlet",
	}
	for _, marker := range psFailureMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}

	// Cross-platform interpreter / missing entrypoint failures when stdout is empty.
	if strings.TrimSpace(stdout) == "" {
		interpreterFailureMarkers := []string{
			"command not found",
			"is not recognized as an internal or external command",
			"不是内部或外部命令",
			"no such file or directory",
			"cannot find module",
			"cannot open file",
			"syntaxerror:",
			"traceback (most recent call last):",
			"permission denied",
		}
		for _, marker := range interpreterFailureMarkers {
			if strings.Contains(lower, marker) {
				return true
			}
		}
	}
	return false
}

// firstMeaningfulCheckErrorLine picks the first human-readable error line from stderr,
// skipping PowerShell source-location framing lines (`At line:...`, `+ ...`, `+ ~~~`).
func firstMeaningfulCheckErrorLine(text string, maxRunes int) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if isPowerShellLocationNoiseLine(line) {
			continue
		}
		runes := []rune(line)
		if len(runes) > maxRunes {
			return string(runes[:maxRunes]) + "…"
		}
		return line
	}
	return firstCheckLine(text, maxRunes)
}

func isPowerShellLocationNoiseLine(line string) bool {
	lower := strings.ToLower(line)
	if strings.HasPrefix(lower, "at line:") || strings.HasPrefix(line, "所在位置 ") || strings.HasPrefix(line, "所在位置:") {
		return true
	}
	if strings.HasPrefix(line, "+ ") {
		return true
	}
	return false
}

func firstCheckLine(text string, maxRunes int) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > maxRunes {
			return string(runes[:maxRunes]) + "…"
		}
		return line
	}
	return ""
}
