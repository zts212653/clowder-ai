package plugins

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	serviceStateDirName       = ".state"
	defaultServiceStopTimeout = 5 * time.Second
	maxServiceStopTimeoutSec  = 30
	serviceStableResetWindow  = 30 * time.Second
	serviceInitialBackoff     = 2 * time.Second
	serviceMaxBackoff         = 30 * time.Second
)

// ServiceSpec declares an optional long-lived background process managed by Clowder
// for a schemaVersion=2 extension plugin.
type ServiceSpec struct {
	Command            []string            `json:"command,omitempty"`
	CommandByOS        map[string][]string `json:"commandByOs,omitempty"`
	Env                map[string]string   `json:"env,omitempty"`
	StopTimeoutSeconds int                 `json:"stopTimeoutSeconds,omitempty"`
}

// ServiceRuntimeEnv carries host runtime context injected into managed plugin services.
type ServiceRuntimeEnv struct {
	APIURL   string
	DataPath string
	CLIBin   string
}

// ServiceStatus is the public runtime state reported on PluginInfo.Service.
type ServiceStatus struct {
	State     string `json:"state"` // "stopped" | "starting" | "running" | "backoff" | "error"
	PID       int    `json:"pid,omitempty"`
	Restarts  int    `json:"restarts,omitempty"`
	StartedAt string `json:"startedAt,omitempty"`
	StoppedAt string `json:"stoppedAt,omitempty"`
	LastError string `json:"lastError,omitempty"`
	Message   string `json:"message,omitempty"`
}

func validateServiceSpec(pluginID string, spec *ServiceSpec) error {
	if spec == nil {
		return nil
	}
	hasCmd := len(spec.Command) > 0
	for _, v := range spec.CommandByOS {
		if len(v) > 0 {
			hasCmd = true
			break
		}
	}
	if !hasCmd {
		return fmt.Errorf("插件 %q 的 service 缺少启动命令（command 或 commandByOs）", pluginID)
	}
	if spec.StopTimeoutSeconds < 0 || spec.StopTimeoutSeconds > maxServiceStopTimeoutSec {
		return fmt.Errorf("插件 %q 的 service.stopTimeoutSeconds 必须在 0-%d 之间", pluginID, maxServiceStopTimeoutSec)
	}
	for k := range spec.Env {
		if strings.TrimSpace(k) == "" {
			return fmt.Errorf("插件 %q 的 service.env 包含空变量名", pluginID)
		}
	}
	return nil
}

func (s *ServiceSpec) resolveCommand(pluginDir string) []string {
	if s == nil {
		return nil
	}
	return resolveSpecCommand(s.Command, s.CommandByOS, pluginDir)
}

func (s *ServiceSpec) stopTimeout() time.Duration {
	if s == nil || s.StopTimeoutSeconds <= 0 {
		return defaultServiceStopTimeout
	}
	return time.Duration(s.StopTimeoutSeconds) * time.Second
}

type desiredPluginService struct {
	PluginID, Dir, Version, SettingsFile, StateDir, Fingerprint, PendingMsg string
	Spec                                                                    ServiceSpec
	ShouldRun                                                               bool
}

type managedService struct {
	pluginID, fingerprint string
	stopTimeout           time.Duration
	stopCh, doneCh        chan struct{}
	stopOnce              sync.Once
}

func (ms *managedService) stop() {
	ms.stopOnce.Do(func() { close(ms.stopCh) })
	<-ms.doneCh
}

func stopAllManaged(items []*managedService) {
	if len(items) == 0 {
		return
	}
	var wg sync.WaitGroup
	for _, ms := range items {
		wg.Add(1)
		go func(m *managedService) {
			defer wg.Done()
			m.stop()
		}(ms)
	}
	wg.Wait()
}

type serviceSupervisor struct {
	mu       sync.Mutex
	active   bool
	env      ServiceRuntimeEnv
	running  map[string]*managedService
	statuses map[string]ServiceStatus
	onChange func()
}

func newServiceSupervisor() *serviceSupervisor {
	return &serviceSupervisor{running: map[string]*managedService{}, statuses: map[string]ServiceStatus{}}
}

func (s *serviceSupervisor) setOnChange(fn func()) {
	s.mu.Lock()
	s.onChange = fn
	s.mu.Unlock()
}

func (s *serviceSupervisor) notifyChange() {
	s.mu.Lock()
	cb := s.onChange
	s.mu.Unlock()
	if cb != nil {
		cb()
	}
}

func (s *serviceSupervisor) status(pluginID string) *ServiceStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, ok := s.statuses[pluginID]
	if !ok {
		return nil
	}
	cp := st
	return &cp
}

func (s *serviceSupervisor) setStatus(pluginID string, st ServiceStatus) {
	s.mu.Lock()
	prev, existed := s.statuses[pluginID]
	s.statuses[pluginID] = st
	changed := !existed || prev != st
	s.mu.Unlock()
	if changed {
		s.notifyChange()
	}
}

func (s *serviceSupervisor) start(env ServiceRuntimeEnv, desired map[string]desiredPluginService) {
	s.mu.Lock()
	s.active = true
	s.env = env
	s.mu.Unlock()
	s.reconcile(desired)
}

func (s *serviceSupervisor) stopAll() {
	s.mu.Lock()
	s.active = false
	toStop := make([]*managedService, 0, len(s.running))
	for id, ms := range s.running {
		toStop = append(toStop, ms)
		delete(s.running, id)
	}
	s.mu.Unlock()
	stopAllManaged(toStop)
}

func (s *serviceSupervisor) reconcile(desired map[string]desiredPluginService) {
	s.mu.Lock()
	active := s.active
	var toStop []*managedService
	for id, ms := range s.running {
		d, exists := desired[id]
		if !active || !exists || !d.ShouldRun || ms.fingerprint != d.Fingerprint {
			toStop = append(toStop, ms)
			delete(s.running, id)
		}
	}
	for id := range s.statuses {
		if _, exists := desired[id]; !exists {
			delete(s.statuses, id)
		}
	}
	s.mu.Unlock()
	stopAllManaged(toStop)

	type launchItem struct {
		ms  *managedService
		des desiredPluginService
	}
	var toLaunch []launchItem
	statusChanged := false

	s.mu.Lock()
	active, env := s.active, s.env
	for id, d := range desired {
		if !active || !d.ShouldRun {
			next := ServiceStatus{State: "stopped", Message: d.PendingMsg}
			if prev, ok := s.statuses[id]; !ok || prev.State != next.State || prev.Message != next.Message {
				s.statuses[id] = next
				statusChanged = true
			}
			continue
		}
		if cur, ok := s.running[id]; ok && cur.fingerprint == d.Fingerprint {
			continue
		}
		ms := &managedService{
			pluginID: id, fingerprint: d.Fingerprint, stopTimeout: d.Spec.stopTimeout(),
			stopCh: make(chan struct{}), doneCh: make(chan struct{}),
		}
		s.running[id] = ms
		s.statuses[id] = ServiceStatus{State: "starting"}
		statusChanged = true
		toLaunch = append(toLaunch, launchItem{ms: ms, des: d})
	}
	s.mu.Unlock()

	for _, item := range toLaunch {
		go s.supervise(item.ms, item.des, env)
	}
	if statusChanged {
		s.notifyChange()
	}
}

func (s *serviceSupervisor) restart(pluginID string, desired map[string]desiredPluginService) error {
	d, ok := desired[pluginID]
	if !ok {
		return fmt.Errorf("插件 %q 未声明后台服务", pluginID)
	}
	if !d.ShouldRun {
		if d.PendingMsg != "" {
			return errors.New(d.PendingMsg)
		}
		return fmt.Errorf("插件 %q 当前未启用，无法重启后台服务", pluginID)
	}
	s.mu.Lock()
	if !s.active {
		s.mu.Unlock()
		return errors.New("插件服务托管尚未启动")
	}
	old := s.running[pluginID]
	delete(s.running, pluginID)
	s.mu.Unlock()
	if old != nil {
		old.stop()
	}
	s.reconcile(desired)
	return nil
}

func (s *serviceSupervisor) supervise(ms *managedService, d desiredPluginService, env ServiceRuntimeEnv) {
	defer close(ms.doneCh)
	backoff := serviceInitialBackoff
	restarts := 0
	markStopped := func() {
		s.setStatus(d.PluginID, ServiceStatus{State: "stopped", Restarts: restarts, StoppedAt: time.Now().UTC().Format(time.RFC3339)})
	}
	for {
		select {
		case <-ms.stopCh:
			markStopped()
			return
		default:
		}
		startedAt := time.Now().UTC()
		runErr, stoppedByHost := s.runOnce(ms, d, env, restarts, startedAt)
		if stoppedByHost {
			markStopped()
			return
		}
		restarts++
		if time.Since(startedAt) >= serviceStableResetWindow {
			backoff = serviceInitialBackoff
		}
		errMsg := "进程异常退出"
		if runErr != nil && strings.TrimSpace(runErr.Error()) != "" {
			errMsg = strings.TrimSpace(runErr.Error())
		}
		s.setStatus(d.PluginID, ServiceStatus{
			State: "backoff", Restarts: restarts, StoppedAt: time.Now().UTC().Format(time.RFC3339),
			LastError: errMsg, Message: fmt.Sprintf("%s（%d 秒后重试）", errMsg, int(backoff.Seconds())),
		})
		timer := time.NewTimer(backoff)
		select {
		case <-ms.stopCh:
			timer.Stop()
			markStopped()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, serviceMaxBackoff)
	}
}

type pluginServiceStatusLine struct {
	Status *struct {
		State   string `json:"state,omitempty"`
		Message string `json:"message,omitempty"`
	} `json:"clowderServiceStatus"`
}

func clipServiceText(s string) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) > 240 {
		return string(r[:240]) + "…"
	}
	return string(r)
}

func buildServiceEnv(d desiredPluginService, env ServiceRuntimeEnv) []string {
	procEnv := hookCommandEnv(os.Environ())
	pairs := [][2]string{
		{"CLOWDER_API_URL", env.APIURL}, {"CLOWDER_DATA_PATH", env.DataPath}, {"CLOWDER_BIN", env.CLIBin},
		{"CLOWDER_PLUGIN_ID", d.PluginID}, {"CLOWDER_PLUGIN_DIR", d.Dir}, {"CLOWDER_PLUGIN_VERSION", d.Version},
		{"CLOWDER_PLUGIN_SETTINGS_FILE", d.SettingsFile}, {"CLOWDER_PLUGIN_STATE_DIR", d.StateDir},
	}
	for _, p := range pairs {
		if p[1] != "" {
			procEnv = procutil.SetEnv(procEnv, p[0], p[1])
		}
	}
	for k, v := range d.Spec.Env {
		procEnv = procutil.SetEnv(procEnv, k, v)
	}
	return procEnv
}

func (s *serviceSupervisor) runOnce(
	ms *managedService, d desiredPluginService, env ServiceRuntimeEnv, restarts int, startedAt time.Time,
) (error, bool) {
	cmdArgs := d.Spec.resolveCommand(d.Dir)
	if len(cmdArgs) == 0 {
		return errors.New("后台服务命令为空"), false
	}
	if err := os.MkdirAll(d.StateDir, 0o700); err != nil {
		return fmt.Errorf("创建插件状态目录失败: %w", err), false
	}
	cmd := procutil.Command(cmdArgs[0], cmdArgs[1:]...)
	procutil.ConfigureProcessTree(cmd)
	cmd.Dir = d.Dir
	cmd.Env = buildServiceEnv(d, env)

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("创建 stdin 管道失败: %w", err), false
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinPipe.Close()
		return fmt.Errorf("创建 stdout 管道失败: %w", err), false
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		return fmt.Errorf("创建 stderr 管道失败: %w", err), false
	}
	if err := cmd.Start(); err != nil {
		_ = stdinPipe.Close()
		return fmt.Errorf("启动后台服务失败: %w", err), false
	}

	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}
	startedStr := startedAt.Format(time.RFC3339)
	s.setStatus(d.PluginID, ServiceStatus{State: "running", PID: pid, Restarts: restarts, StartedAt: startedStr})

	var lastStderrMu sync.Mutex
	lastStderr := ""
	var ioWG sync.WaitGroup
	ioWG.Add(2)
	go func() {
		defer ioWG.Done()
		sc := bufio.NewScanner(stdoutPipe)
		sc.Buffer(make([]byte, 0, 16*1024), 256*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if !strings.HasPrefix(line, "{") || !strings.Contains(line, "clowderServiceStatus") {
				continue
			}
			var parsed pluginServiceStatusLine
			if json.Unmarshal([]byte(line), &parsed) != nil || parsed.Status == nil {
				continue
			}
			state := "running"
			switch st := strings.ToLower(strings.TrimSpace(parsed.Status.State)); st {
			case "running", "starting", "error":
				state = st
			}
			s.setStatus(d.PluginID, ServiceStatus{
				State: state, PID: pid, Restarts: restarts, StartedAt: startedStr, Message: clipServiceText(parsed.Status.Message),
			})
		}
		_, _ = io.Copy(io.Discard, stdoutPipe)
	}()
	go func() {
		defer ioWG.Done()
		sc := bufio.NewScanner(stderrPipe)
		sc.Buffer(make([]byte, 0, 16*1024), 256*1024)
		for sc.Scan() {
			if line := clipServiceText(sc.Text()); line != "" {
				lastStderrMu.Lock()
				lastStderr = line
				lastStderrMu.Unlock()
				log.Printf("plugin service[%s]: %s", d.PluginID, line)
			}
		}
		_, _ = io.Copy(io.Discard, stderrPipe)
	}()

	waitCh := make(chan error, 1)
	go func() {
		ioWG.Wait()
		waitCh <- cmd.Wait()
	}()

	select {
	case waitErr := <-waitCh:
		_ = stdinPipe.Close()
		lastStderrMu.Lock()
		tail := lastStderr
		lastStderrMu.Unlock()
		if tail != "" {
			return errors.New(tail), false
		}
		return waitErr, false
	case <-ms.stopCh:
		_ = stdinPipe.Close()
		timer := time.NewTimer(ms.stopTimeout)
		select {
		case <-waitCh:
			timer.Stop()
		case <-timer.C:
			_ = procutil.KillProcessTree(cmd)
			<-waitCh
		}
		return nil, true
	}
}

func (m *Manager) serviceStateDir(id string) string {
	return filepath.Join(m.dir, serviceStateDirName, id)
}

func (m *Manager) collectDesiredServices() map[string]desiredPluginService {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[string]desiredPluginService)
	for _, id := range m.order {
		lp := m.loaded[id]
		if lp == nil || lp.Manifest.Service == nil {
			continue
		}
		d := desiredPluginService{
			PluginID: lp.ID, Dir: lp.Dir, Version: lp.Manifest.Version, Spec: *lp.Manifest.Service,
			SettingsFile: m.settingsFilePath(lp.ID), StateDir: m.serviceStateDir(lp.ID),
		}
		if lp.Enabled && lp.Err == "" && !lp.Superseded {
			if len(lp.Manifest.Settings) > 0 {
				eff := effectiveSettingsValues(lp.Manifest.Settings, lp.Settings.Values)
				if missing := missingRequiredSettingKeys(lp.Manifest.Settings, eff); len(missing) > 0 {
					d.PendingMsg = "等待完成必填参数配置"
					out[lp.ID] = d
					continue
				}
			}
			d.ShouldRun = true
			d.Fingerprint = computeServiceFingerprint(lp, d.SettingsFile)
		}
		out[lp.ID] = d
	}
	return out
}

func computeServiceFingerprint(lp *loadedPlugin, settingsFile string) string {
	h := sha256.New()
	_, _ = h.Write([]byte(lp.Dir + "\x00" + lp.Manifest.Version + "\x00" + lp.Settings.UpdatedAt + "\x00"))
	if raw, err := json.Marshal(lp.Manifest.Service); err == nil {
		_, _ = h.Write(raw)
	}
	if raw, err := os.ReadFile(settingsFile); err == nil {
		_, _ = h.Write(raw)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (m *Manager) StartServices(env ServiceRuntimeEnv) {
	if m != nil && m.services != nil {
		m.services.start(env, m.collectDesiredServices())
	}
}

func (m *Manager) StopServices() {
	if m != nil && m.services != nil {
		m.services.stopAll()
	}
}

func (m *Manager) RestartService(id string) error {
	if m == nil || m.services == nil {
		return errors.New("插件服务托管未初始化")
	}
	id = strings.ToLower(strings.TrimSpace(id))
	if !validPluginIDRe.MatchString(id) {
		return fmt.Errorf("无效的插件 id %q", id)
	}
	return m.services.restart(id, m.collectDesiredServices())
}

func (m *Manager) OnServiceStatusChange(fn func()) {
	if m != nil && m.services != nil {
		m.services.setOnChange(fn)
	}
}

func (m *Manager) reconcileServices() {
	if m != nil && m.services != nil {
		m.services.reconcile(m.collectDesiredServices())
	}
}
