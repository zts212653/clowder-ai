package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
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

const (
	AuthStateLoggedIn  = "logged_in"
	AuthStateLoggedOut = "logged_out"
	AuthStateUnknown   = "unknown"

	loginFlowTimeout          = 5 * time.Minute
	loginFlowRetention        = 15 * time.Minute
	loginOutputMaxBytes       = 8 * 1024
	authStatusCheckTimout     = 3 * time.Second
	postLoginAuthCheckTimeout = 12 * time.Second
	devinAuthCheckTimeout     = 12 * time.Second
	acpLoginInitTimeout       = 15 * time.Second
	acpBrowserLaunchedDelay   = 300 * time.Millisecond
)

// AuthMethodSpec describes one supported CLI sign-in flow (e.g. browser OAuth or device code).
type AuthMethodSpec struct {
	ID            string   `json:"id"`                // "oauth" | "device"
	Label         string   `json:"label"`             // "浏览器登录" | "设备码登录"
	Command       string   `json:"command,omitempty"` // optional terminal fallback command shown to users (e.g. "claude auth login")
	Args          []string `json:"-"`                 // CLI arguments appended after binary
	ACPAuthMethod string   `json:"-"`                 // when non-empty, authenticate over ACP initialize -> authenticate(methodId)
}

// ResolvedAuthMethods returns a copy of spec.Auth.Methods with Command populated from
// spec.Binary + method.Args when not explicitly set (skipped for ACP-only methods).
func ResolvedAuthMethods(spec AdapterSpec) []AuthMethodSpec {
	if spec.Auth == nil || len(spec.Auth.Methods) == 0 {
		return nil
	}
	bin := strings.TrimSpace(spec.Binary)
	out := make([]AuthMethodSpec, len(spec.Auth.Methods))
	for i, m := range spec.Auth.Methods {
		cp := m
		cp.Args = append([]string(nil), m.Args...)
		if strings.TrimSpace(cp.Command) == "" && strings.TrimSpace(cp.ACPAuthMethod) == "" && bin != "" && len(cp.Args) > 0 {
			cp.Command = bin + " " + strings.Join(cp.Args, " ")
		}
		out[i] = cp
	}
	return out
}

// AuthStatus captures the detected local sign-in state for a CLI harness.
type AuthStatus struct {
	Provider string `json:"provider,omitempty"`
	State    string `json:"state"`             // "logged_in" | "logged_out" | "unknown"
	Account  string `json:"account,omitempty"` // optional email / provider / mode
	Detail   string `json:"detail,omitempty"`
}

// AuthSpec defines how a built-in CLI harness checks login status and launches sign-in.
type AuthSpec struct {
	Methods    []AuthMethodSpec
	ManualHint string
	CheckAuth  func(ctx context.Context, binPath string) AuthStatus
}

// LoginFlowSnapshot is the serializable state of a CLI sign-in process.
type LoginFlowSnapshot struct {
	FlowID          string           `json:"flowId"`
	Adapter         string           `json:"adapter"`
	Label           string           `json:"label"`
	Method          string           `json:"method"`
	MethodLabel     string           `json:"methodLabel"`
	Methods         []AuthMethodSpec `json:"methods,omitempty"`
	Status          string           `json:"status"` // "starting" | "waiting" | "succeeded" | "failed" | "cancelled"
	AuthURL         string           `json:"authUrl,omitempty"`
	BrowserLaunched bool             `json:"browserLaunched,omitempty"`
	UserCode        string           `json:"userCode,omitempty"`
	AcceptsInput    bool             `json:"acceptsInput,omitempty"`
	Account         string           `json:"account,omitempty"`
	Output          string           `json:"output,omitempty"`
	Error           string           `json:"error,omitempty"`
	StartedAt       time.Time        `json:"startedAt"`
	FinishedAt      *time.Time       `json:"finishedAt,omitempty"`
}

// LoginStartOptions customizes a CLI sign-in flow (e.g. isolated CODEX_HOME/CLAUDE_CONFIG_DIR
// when adding an additional account without disturbing the currently active host sign-in).
type LoginStartOptions struct {
	Prepare    func() (map[string]string, []string, error)
	OnFinished func(succeeded bool) (accountLabel string, err error)
	// LoginManager calls Cleanup once after successful preparation, including startup errors.
	Cleanup func()
}

type loginFlow struct {
	mu              sync.Mutex
	snap            LoginFlowSnapshot
	cancel          context.CancelFunc
	stdin           io.WriteCloser
	done            chan struct{}
	shimDir         string
	shimIntercepted bool
	onFinished      func(succeeded bool) (string, error)
	cleanup         func()
	rawAccum        strings.Builder
}

// LoginManager orchestrates interactive CLI sign-in flows (OAuth / device code)
// with process-group cleanup and safe browser-open interception.
type LoginManager struct {
	starts      sync.Map // adapter ID -> *sync.Mutex
	mu          sync.Mutex
	flows       map[string]*loginFlow
	activeByAdp map[string]string // adapterID -> flowID
	onSucceeded func(adapterID string)

	// resolveSpecForTest overrides BuiltinSpecs lookup in tests.
	resolveSpecForTest func(adapterID string) (AdapterSpec, string, bool)
}

func NewLoginManager(onSucceeded func(adapterID string)) *LoginManager {
	return &LoginManager{
		flows:       map[string]*loginFlow{},
		activeByAdp: map[string]string{},
		onSucceeded: onSucceeded,
	}
}

func (m *LoginManager) Start(adapterID, methodID string) (LoginFlowSnapshot, error) {
	return m.StartWithOptions(adapterID, methodID, LoginStartOptions{})
}

func (m *LoginManager) StartWithOptions(adapterID, methodID string, opts LoginStartOptions) (LoginFlowSnapshot, error) {
	adapterID = strings.ToLower(strings.TrimSpace(adapterID))
	if adapterID == "" {
		return LoginFlowSnapshot{}, errors.New("adapter id is required")
	}

	spec, binPath, chosen, err := m.resolveLoginTarget(adapterID, methodID)
	if err != nil {
		return LoginFlowSnapshot{}, err
	}

	// Serialize preparation through registration, including ordinary sign-ins.
	gate, _ := m.starts.LoadOrStore(adapterID, &sync.Mutex{})
	lock := gate.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()

	if err := m.cancelActiveFlowForAdapter(adapterID); err != nil {
		return LoginFlowSnapshot{}, err
	}

	var extra map[string]string
	var strip []string
	if opts.Prepare != nil {
		extra, strip, err = opts.Prepare()
		if err != nil {
			return LoginFlowSnapshot{}, err
		}
	}
	shimDir, shimPath, err := createBrowserInterceptShim()
	if err != nil {
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
		return LoginFlowSnapshot{}, fmt.Errorf("准备登录环境失败: %w", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), loginFlowTimeout)
	env := buildLoginEnvWithOptions(shimDir, shimPath, extra, strip)
	if spec.ID == "antigravity" {
		env = WithAgyAutoUpdateDisabled(env)
	} else {
		env = WithAgyAutoUpdateDisabledIfAgy(binPath, env)
	}
	workDir, _ := os.UserHomeDir()
	// When isolated login overrides HOME to a dedicated temp dir, run the login CLI
	// there too so project-scoped configs under host $HOME cannot leak into auth.
	if isoHome := strings.TrimSpace(extra["HOME"]); isoHome != "" {
		if st, statErr := os.Stat(isoHome); statErr == nil && st.IsDir() {
			workDir = isoHome
		}
	}

	if strings.TrimSpace(chosen.ACPAuthMethod) != "" {
		return m.startACPLoginFlow(ctx, cancel, adapterID, spec, binPath, workDir, chosen, env, shimDir, opts), nil
	}
	return m.startCLILoginFlow(ctx, cancel, adapterID, spec, binPath, workDir, chosen, env, shimDir, opts)
}

func (m *LoginManager) resolveLoginTarget(adapterID, methodID string) (AdapterSpec, string, AuthMethodSpec, error) {
	spec, binPath, ok := m.resolveAdapter(adapterID)
	if !ok {
		return AdapterSpec{}, "", AuthMethodSpec{}, fmt.Errorf("未找到 CLI %q 或本机未安装", adapterID)
	}
	if spec.Auth == nil || len(spec.Auth.Methods) == 0 {
		hint := "该 CLI 暂不支持在猫咖内直接登录"
		if spec.Auth != nil && strings.TrimSpace(spec.Auth.ManualHint) != "" {
			hint = spec.Auth.ManualHint
		}
		return AdapterSpec{}, "", AuthMethodSpec{}, errors.New(hint)
	}

	chosen := spec.Auth.Methods[0]
	if reqMethod := strings.ToLower(strings.TrimSpace(methodID)); reqMethod != "" {
		found := false
		for _, cand := range spec.Auth.Methods {
			if strings.EqualFold(cand.ID, reqMethod) {
				chosen = cand
				found = true
				break
			}
		}
		if !found {
			return AdapterSpec{}, "", AuthMethodSpec{}, fmt.Errorf("不支持的登录方式 %q", methodID)
		}
	}
	return spec, binPath, chosen, nil
}

func (m *LoginManager) cancelActiveFlowForAdapter(adapterID string) error {
	m.mu.Lock()
	m.pruneLocked(time.Now().UTC())
	prev := m.flows[m.activeByAdp[adapterID]]
	m.mu.Unlock()
	if prev == nil {
		return nil
	}
	prev.cancelFlow()
	select {
	case <-prev.done:
		return nil
	case <-time.After(10 * time.Second):
		return errors.New("上次登录仍在清理，请稍后重试")
	}
}

func newLoginFlowRecord(spec AdapterSpec, chosen AuthMethodSpec, cancel context.CancelFunc, stdin io.WriteCloser, shimDir string, opts LoginStartOptions) *loginFlow {
	return &loginFlow{
		snap: LoginFlowSnapshot{
			FlowID:      newLoginFlowID(),
			Adapter:     spec.ID,
			Label:       spec.Label,
			Method:      chosen.ID,
			MethodLabel: chosen.Label,
			Methods:     ResolvedAuthMethods(spec),
			Status:      "starting",
			StartedAt:   time.Now().UTC(),
		},
		cancel:     cancel,
		stdin:      stdin,
		done:       make(chan struct{}),
		shimDir:    shimDir,
		onFinished: opts.OnFinished,
		cleanup:    opts.Cleanup,
	}
}

func (m *LoginManager) registerFlow(adapterID string, f *loginFlow) {
	m.mu.Lock()
	m.flows[f.snap.FlowID] = f
	m.activeByAdp[adapterID] = f.snap.FlowID
	m.mu.Unlock()
}

func (m *LoginManager) startCLILoginFlow(
	ctx context.Context, cancel context.CancelFunc, adapterID string, spec AdapterSpec,
	binPath, homeDir string, chosen AuthMethodSpec, env []string, shimDir string, opts LoginStartOptions,
) (LoginFlowSnapshot, error) {
	cleanupOnErr := func() {
		cancel()
		_ = procutil.RemoveAll(shimDir)
		if opts.Cleanup != nil {
			opts.Cleanup()
		}
	}

	cmd := exec.CommandContext(ctx, binPath, chosen.Args...)
	if homeDir != "" {
		cmd.Dir = homeDir
	}
	configureProcessGroup(cmd)
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	var stdout, stderr io.ReadCloser
	if err == nil {
		stdout, err = cmd.StdoutPipe()
	}
	if err == nil {
		stderr, err = cmd.StderrPipe()
	}
	if err != nil {
		cleanupOnErr()
		return LoginFlowSnapshot{}, err
	}
	if err := cmd.Start(); err != nil {
		cleanupOnErr()
		return LoginFlowSnapshot{}, fmt.Errorf("启动 %s 登录失败: %w", spec.Label, err)
	}

	f := newLoginFlowRecord(spec, chosen, cancel, stdin, shimDir, opts)
	// Windows handles tree cancellation in cmd.Cancel before the root exits.
	if goruntime.GOOS != "windows" {
		go func() {
			select {
			case <-ctx.Done():
				terminateProcessTree(cmd, 2*time.Second, f.done)
			case <-f.done:
			}
		}()
	}

	m.registerFlow(adapterID, f)
	go m.watchFlow(ctx, f, cmd, stdout, stderr, spec, binPath)
	return f.snapshot(), nil
}

func (m *LoginManager) Get(flowID string) (LoginFlowSnapshot, bool) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, false
	}
	return f.snapshot(), true
}

func (m *LoginManager) SendInput(flowID, text string) (LoginFlowSnapshot, error) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, errors.New("登录会话不存在或已过期")
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.snap.Status != "starting" && f.snap.Status != "waiting" {
		return f.snap, errors.New("登录会话已结束")
	}
	if f.stdin == nil {
		return f.snap, errors.New("当前登录流程不接受输入")
	}
	line := strings.TrimSpace(text) + "\n"
	if _, err := io.WriteString(f.stdin, line); err != nil {
		return f.snap, fmt.Errorf("发送回调内容失败: %w", err)
	}
	return f.snap, nil
}

func (m *LoginManager) Cancel(flowID string) (LoginFlowSnapshot, bool) {
	m.mu.Lock()
	f := m.flows[strings.TrimSpace(flowID)]
	m.mu.Unlock()
	if f == nil {
		return LoginFlowSnapshot{}, false
	}
	f.cancelFlow()
	return f.snapshot(), true
}

func (f *loginFlow) cancelFlow() {
	f.mu.Lock()
	if f.snap.Status == "starting" || f.snap.Status == "waiting" {
		now := time.Now().UTC()
		f.snap.Status = "cancelled"
		f.snap.FinishedAt = &now
	}
	if f.stdin != nil {
		_ = f.stdin.Close()
		f.stdin = nil
	}
	cancel := f.cancel
	f.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (f *loginFlow) snapshot() LoginFlowSnapshot {
	f.syncCapturedShimURL()
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := f.snap
	cp.Methods = append([]AuthMethodSpec{}, f.snap.Methods...)
	return cp
}

func (f *loginFlow) isCancelled() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snap.Status == "cancelled"
}

func (f *loginFlow) activeShimDir() (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	active := f.snap.Status == "starting" || f.snap.Status == "waiting"
	return f.shimDir, active
}

func (f *loginFlow) markBrowserLaunched() {
	f.mu.Lock()
	if (f.snap.Status == "starting" || f.snap.Status == "waiting") && !f.shimIntercepted {
		f.snap.BrowserLaunched = true
		f.snap.Status = "waiting"
	}
	f.mu.Unlock()
}

func (f *loginFlow) ingestChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	parsedURL, parsedCode, acceptsInput := parseLoginOutput(full)
	if parsedURL != "" && (f.snap.AuthURL == "" || len(parsedURL) > len(f.snap.AuthURL)) {
		f.snap.AuthURL = parsedURL
	}
	if parsedCode != "" {
		f.snap.UserCode = parsedCode
	}
	if acceptsInput {
		f.snap.AcceptsInput = true
	}
	if f.snap.Status == "starting" && (f.snap.AuthURL != "" || f.snap.UserCode != "" || f.snap.Output != "") {
		f.snap.Status = "waiting"
	}
}

func (f *loginFlow) ingestACPChunk(chunk string) {
	cleaned := cleanTerminalChunk(chunk)
	if cleaned == "" {
		return
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	f.rawAccum.WriteString(cleaned)
	full := f.rawAccum.String()
	if len(full) > loginOutputMaxBytes {
		full = full[len(full)-loginOutputMaxBytes:]
	}
	f.snap.Output = strings.TrimSpace(full)

	shimURL, _ := parseAuthURL(full)
	if shimURL != "" {
		f.recordInterceptedAuthURLLocked(shimURL)
	}
}

func (f *loginFlow) recordInterceptedAuthURL(rawURL string) {
	u := strings.TrimSpace(rawURL)
	if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recordInterceptedAuthURLLocked(u)
}

func (f *loginFlow) recordInterceptedAuthURLLocked(u string) {
	f.shimIntercepted = true
	f.snap.BrowserLaunched = false
	if f.snap.AuthURL == "" || len(u) > len(f.snap.AuthURL) {
		f.snap.AuthURL = u
	}
	if f.snap.Status == "starting" {
		f.snap.Status = "waiting"
	}
}

// finishFlow releases the adapter only after credential restoration.
func (m *LoginManager) finishFlow(f *loginFlow, adapterID string) {
	defer close(f.done)
	if f.shimDir != "" {
		_ = procutil.RemoveAll(f.shimDir)
	}
	if f.cleanup != nil {
		f.cleanup()
	}
	m.mu.Lock()
	if m.activeByAdp[adapterID] == f.snap.FlowID {
		delete(m.activeByAdp, adapterID)
	}
	m.mu.Unlock()
}

func (m *LoginManager) watchFlow(
	ctx context.Context,
	f *loginFlow,
	cmd *exec.Cmd,
	stdout io.ReadCloser,
	stderr io.ReadCloser,
	spec AdapterSpec,
	binPath string,
) {
	defer m.finishFlow(f, spec.ID)

	var wg sync.WaitGroup
	readPipe := func(r io.Reader) {
		defer wg.Done()
		buf := make([]byte, 4096)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				f.ingestChunk(string(buf[:n]))
			}
			if err != nil {
				return
			}
		}
	}
	wg.Add(2)
	go readPipe(stdout)
	go readPipe(stderr)

	wg.Wait()
	waitErr := cmd.Wait()

	f.mu.Lock()
	if f.stdin != nil {
		_ = f.stdin.Close()
		f.stdin = nil
	}
	wasCancelled := f.snap.Status == "cancelled"
	f.mu.Unlock()

	if wasCancelled {
		if f.onFinished != nil {
			_, _ = f.onFinished(false)
		}
		return
	}

	if waitErr == nil {
		m.completeFlowSuccess(f, spec, binPath)
		return
	}
	if f.onFinished != nil {
		_, _ = f.onFinished(false)
	}

	errMsg := waitErr.Error()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		errMsg = "登录超时（超过 5 分钟），请重试"
	} else if parsed := extractLoginErrorMessage(f.snapshot().Output); parsed != "" {
		errMsg = parsed
	}
	m.completeFlowFailure(f, errMsg)
}

func (m *LoginManager) completeFlowSuccess(f *loginFlow, spec AdapterSpec, binPath string) {
	now := time.Now().UTC()
	var account string
	if f.onFinished != nil {
		lbl, finErr := f.onFinished(true)
		if finErr != nil {
			f.mu.Lock()
			if f.snap.Status != "cancelled" {
				f.snap.Status = "failed"
				f.snap.Error = finErr.Error()
				f.snap.FinishedAt = &now
			}
			f.mu.Unlock()
			return
		}
		account = lbl
	} else if spec.Auth != nil && spec.Auth.CheckAuth != nil {
		checkCtx, cancel := context.WithTimeout(context.Background(), postLoginAuthCheckTimeout)
		st := spec.Auth.CheckAuth(checkCtx, binPath)
		cancel()
		account = st.Account
	}
	var shouldNotify bool
	f.mu.Lock()
	if f.snap.Status != "cancelled" {
		f.snap.Status = "succeeded"
		if account != "" {
			f.snap.Account = account
		}
		f.snap.FinishedAt = &now
		shouldNotify = true
	}
	f.mu.Unlock()

	if shouldNotify && m.onSucceeded != nil {
		m.onSucceeded(spec.ID)
	}
}

func (m *LoginManager) completeFlowFailure(f *loginFlow, errMsg string) {
	now := time.Now().UTC()
	f.mu.Lock()
	if f.snap.Status != "cancelled" {
		f.snap.Status = "failed"
		f.snap.Error = errMsg
		f.snap.FinishedAt = &now
	}
	f.mu.Unlock()
}

func (m *LoginManager) resolveAdapter(adapterID string) (AdapterSpec, string, bool) {
	if m.resolveSpecForTest != nil {
		return m.resolveSpecForTest(adapterID)
	}
	for _, sp := range AllSpecs() {
		if sp.ID != adapterID {
			continue
		}
		if sp.ResolveBinary != nil {
			if p, ok := sp.ResolveBinary(); ok && p != "" {
				return sp, p, true
			}
			return sp, "", false
		}
		if sp.Binary != "" {
			if p, ok := ResolveCLIBinary(sp.Binary); ok {
				return sp, p, true
			}
		}
		return sp, "", false
	}
	return AdapterSpec{}, "", false
}

func (m *LoginManager) pruneLocked(now time.Time) {
	for id, f := range m.flows {
		snap := f.snapshot()
		if m.activeByAdp[snap.Adapter] != id && snap.FinishedAt != nil && now.Sub(*snap.FinishedAt) > loginFlowRetention {
			delete(m.flows, id)
		}
	}
}

func newLoginFlowID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "login-" + hex.EncodeToString(b[:])
}
