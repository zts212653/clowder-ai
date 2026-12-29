package elevate

import (
	"errors"
	"strings"
	"time"
)

const (
	DefaultSessionTTL     = 5 * time.Minute
	MaxSessionTTL         = 15 * time.Minute
	DefaultCommandTimeout = 120 * time.Second
	MaxCommandTimeout     = 600 * time.Second
	MinCommandTimeout     = 5 * time.Second
	DefaultMaxOutputBytes = 64 * 1024
	MaxOutputBytesCap     = 256 * 1024
)

var (
	ErrUnsupported    = errors.New("Windows 管理员提权仅支持 Windows 平台")
	ErrUACDenied      = errors.New("用户取消了 Windows UAC 提权确认（或当前会话无法弹出交互式 UAC 窗口）")
	ErrCanceled       = errors.New("管理员命令执行已取消")
	ErrSessionExpired = errors.New("管理员提权会话已过期或被收回")
)

// ExecRequest describes a single elevated command invocation.
type ExecRequest struct {
	Command        string        `json:"command"`
	Args           []string      `json:"args,omitempty"`
	Cwd            string        `json:"cwd,omitempty"`
	Timeout        time.Duration `json:"-"`
	TimeoutMs      int64         `json:"timeoutMs,omitempty"`
	MaxOutputBytes int           `json:"maxOutputBytes,omitempty"`
}

// ExecResult holds the bounded output and status from an elevated command.
type ExecResult struct {
	ExitCode        int    `json:"exitCode"`
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	StdoutTruncated bool   `json:"stdoutTruncated,omitempty"`
	StderrTruncated bool   `json:"stderrTruncated,omitempty"`
	DurationMs      int64  `json:"durationMs"`
}

// SessionInfo is the public snapshot of an active topic-scoped elevated session.
type SessionInfo struct {
	TopicID      string    `json:"topicId"`
	GrantedBy    string    `json:"grantedBy"`
	GrantedAt    time.Time `json:"grantedAt"`
	ExpiresAt    time.Time `json:"expiresAt"`
	RemainingSec int       `json:"remainingSec"`
	CommandCount int       `json:"commandCount"`
}

// RunOutcome pairs an ExecResult with optional topic session metadata.
type RunOutcome struct {
	Result         ExecResult   `json:"result"`
	SessionGranted bool         `json:"sessionGranted,omitempty"`
	SessionReused  bool         `json:"sessionReused,omitempty"`
	Session        *SessionInfo `json:"session,omitempty"`
}

// NormalizeRequest validates and fills safe defaults for an ExecRequest.
func NormalizeRequest(req ExecRequest) (ExecRequest, error) {
	req.Command = strings.TrimSpace(req.Command)
	if req.Command == "" {
		return ExecRequest{}, errors.New("执行命令不能为空")
	}
	if strings.ContainsRune(req.Command, 0) {
		return ExecRequest{}, errors.New("执行命令包含非法空字符")
	}
	if len([]rune(req.Command)) > 1024 {
		return ExecRequest{}, errors.New("执行命令路径过长")
	}
	if len(req.Args) > 128 {
		return ExecRequest{}, errors.New("命令参数数量超出上限（128）")
	}
	cleanedArgs := make([]string, len(req.Args))
	for i, a := range req.Args {
		if strings.ContainsRune(a, 0) {
			return ExecRequest{}, errors.New("命令参数包含非法空字符")
		}
		if len(a) > 32*1024 {
			return ExecRequest{}, errors.New("单个命令参数过长")
		}
		cleanedArgs[i] = a
	}
	req.Args = cleanedArgs

	req.Cwd = strings.TrimSpace(req.Cwd)
	if strings.ContainsRune(req.Cwd, 0) {
		return ExecRequest{}, errors.New("工作目录包含非法空字符")
	}

	timeout := req.Timeout
	if timeout <= 0 && req.TimeoutMs > 0 {
		timeout = time.Duration(req.TimeoutMs) * time.Millisecond
	}
	if timeout <= 0 {
		timeout = DefaultCommandTimeout
	}
	if timeout < MinCommandTimeout {
		timeout = MinCommandTimeout
	}
	if timeout > MaxCommandTimeout {
		timeout = MaxCommandTimeout
	}
	req.Timeout = timeout
	req.TimeoutMs = timeout.Milliseconds()

	if req.MaxOutputBytes <= 0 {
		req.MaxOutputBytes = DefaultMaxOutputBytes
	}
	if req.MaxOutputBytes > MaxOutputBytesCap {
		req.MaxOutputBytes = MaxOutputBytesCap
	}
	return req, nil
}

// FormatCommandDisplay produces a clear, unambiguous preview line for approval cards.
func FormatCommandDisplay(command string, args []string) string {
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, quoteForDisplay(command))
	for _, a := range args {
		parts = append(parts, quoteForDisplay(a))
	}
	return strings.Join(parts, " ")
}

func quoteForDisplay(s string) string {
	if s == "" {
		return `""`
	}
	if !strings.ContainsAny(s, " \t\r\n\"'") {
		return s
	}
	escaped := strings.ReplaceAll(s, `"`, `\"`)
	return `"` + escaped + `"`
}
