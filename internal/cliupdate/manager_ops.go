package cliupdate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

// InstallOne downloads and installs a missing CLI using the host-OS-appropriate official installer
// or local package manager, emitting progress updates over OnChange and refreshing detection afterwards.
func (m *Manager) InstallOne(ctx context.Context, id string) (CLIStatus, error) {
	sp, cur, opCtx, op, busy, err := m.claimInstallStart(ctx, id)
	if err != nil {
		return CLIStatus{}, err
	}
	if busy {
		return cur, nil
	}
	defer m.endOperation(sp.ID, op)

	finishCanceled := func(probe bool) (CLIStatus, error) {
		return m.settleCanceled(ctx, sp, probe), nil
	}

	plan := resolveFreshInstallPlanContext(opCtx, sp, m.getInstallEnv())
	if errors.Is(opCtx.Err(), context.Canceled) {
		return finishCanceled(false)
	}
	if plan == nil || !plan.Cap.CanInstall {
		msg := installUnsupportedMessage(sp, plan)
		m.setItemError(id, msg, "")
		m.emitChange(ctx)
		return m.getItem(id), errors.New(msg)
	}
	m.recordInstallPlanCap(sp, plan)

	lockKey := firstNonEmptyStr(plan.LockKey, "install:"+sp.ID)
	unlock, status, lockErr, canceled := m.acquireInstallLock(ctx, opCtx, sp, lockKey)
	if canceled {
		return finishCanceled(false)
	}
	if lockErr != nil {
		return status, lockErr
	}
	defer unlock()

	return m.runInstallBody(ctx, opCtx, sp, plan, finishCanceled)
}

func (m *Manager) claimInstallStart(ctx context.Context, id string) (Spec, CLIStatus, context.Context, *activeCLIOperation, bool, error) {
	m.mu.Lock()
	sp, ok := m.specByID[id]
	if !ok {
		m.mu.Unlock()
		return Spec{}, CLIStatus{}, nil, nil, false, fmt.Errorf("未知 CLI %q", id)
	}
	cur := m.items[id]
	if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
		m.mu.Unlock()
		return sp, cur, nil, nil, true, nil
	}
	cur.State = "installing"
	cur.Step = "准备安装…"
	cur.Progress = 0
	cur.Error = ""
	cur.ErrorOutput = ""
	m.setItemLocked(sp.ID, cur)
	opCtx, op := m.beginOperationLocked(sp.ID, ctx)
	m.mu.Unlock()
	m.emitChange(ctx)
	return sp, cur, opCtx, op, false, nil
}

func (m *Manager) recordInstallPlanCap(sp Spec, plan *freshInstallPlan) {
	m.mu.Lock()
	cur := m.items[sp.ID]
	capCopy := plan.Cap
	cur.Install = &capCopy
	cur.InstallHint = effectiveInstallHint(sp, &capCopy)
	m.setItemLocked(sp.ID, cur)
	m.mu.Unlock()
}

func (m *Manager) acquireInstallLock(ctx, opCtx context.Context, sp Spec, lockKey string) (func(), CLIStatus, error, bool) {
	unlock, acquired := m.locks.tryLock(lockKey)
	if !acquired {
		m.mu.Lock()
		st := m.items[sp.ID]
		st.State = "installing"
		st.Step = "等待同类安装完成…"
		st.Progress = 0
		m.setItemLocked(sp.ID, st)
		m.mu.Unlock()
		m.emitChange(ctx)

		var lockErr error
		unlock, lockErr = m.locks.lock(opCtx, lockKey)
		if lockErr != nil {
			if errors.Is(opCtx.Err(), context.Canceled) {
				return nil, CLIStatus{}, nil, true
			}
			st, err := m.failLockedOperation(ctx, sp.ID, "安装", lockErr)
			return nil, st, err, false
		}
	}
	if errors.Is(opCtx.Err(), context.Canceled) {
		unlock()
		return nil, CLIStatus{}, nil, true
	}
	return unlock, CLIStatus{}, nil, false
}

func (m *Manager) runInstallBody(ctx, opCtx context.Context, sp Spec, plan *freshInstallPlan, finishCanceled func(bool) (CLIStatus, error)) (CLIStatus, error) {
	report := func(step string, pct int) {
		m.mu.Lock()
		st := m.items[sp.ID]
		if st.State != "installing" {
			m.mu.Unlock()
			return
		}
		st.Step = step
		st.Progress = pct
		m.setItemLocked(sp.ID, st)
		m.mu.Unlock()
		m.emitChange(ctx)
	}

	ictx, cancel := context.WithTimeout(opCtx, upgradeTimeout)
	defer cancel()

	out, err := m.executeFreshInstall(ictx, sp, plan, report)
	nowStr := time.Now().UTC().Format(time.RFC3339)
	if m.hydratePathFn != nil {
		m.hydratePathFn(true)
	}

	if !m.enterVerifying(opCtx, ctx, sp.ID, "检测已安装版本…", 95) {
		return finishCanceled(true)
	}

	after := m.inspectOne(opCtx, sp, nowStr, true)
	if after.Installed {
		return m.finishSuccess(ctx, sp.ID, after), nil
	}

	tail := lastNonEmptyLines(string(out), 6)
	var msg string
	switch {
	case errors.Is(ictx.Err(), context.DeadlineExceeded):
		msg = "安装超时，请检查网络或代理后重试"
	case err != nil:
		msg = fmt.Sprintf("安装失败：%s", err.Error())
	default:
		msg = fmt.Sprintf("安装程序已结束，但仍未检测到 %s 可执行文件，请检查终端环境或重试", sp.Label)
	}
	m.setItemError(sp.ID, msg, tail)
	m.emitChange(ctx)
	return m.getItem(sp.ID), errors.New(msg)
}

func (m *Manager) getInstallEnv() installEnv {
	if m.installEnvFn != nil {
		return m.installEnvFn()
	}
	return defaultInstallEnv()
}

// UpdateOne upgrades a single built-in CLI in place using its detected package manager or self-updater.
func (m *Manager) UpdateOne(ctx context.Context, id string, force bool) (CLIStatus, error) {
	m.mu.Lock()
	sp, ok := m.specByID[id]
	m.mu.Unlock()
	if !ok {
		return CLIStatus{}, fmt.Errorf("未知 CLI %q", id)
	}
	if !force && m.workingFn != nil {
		if wt := m.workingFn(ctx)[id]; len(wt) > 0 {
			return m.getItem(id), &WorkingTopicsError{CLIID: id, Label: sp.Label, Topics: wt}
		}
	}
	status, err := m.runUpgrade(ctx, sp)
	if errors.Is(err, context.Canceled) {
		return status, nil
	}
	return status, err
}

// UpdateAll upgrades all currently updatable CLIs concurrently across independent package managers.
func (m *Manager) UpdateAll(ctx context.Context, force bool) Snapshot {
	targets, earlySnap, early := m.startUpdateAllBatch(ctx)
	if early {
		return earlySnap
	}
	var wg sync.WaitGroup
	for _, sp := range targets {
		wg.Add(1)
		go func(spec Spec) {
			defer wg.Done()
			m.runBatchUpdateTarget(ctx, spec, force)
		}(sp)
	}
	wg.Wait()

	m.mu.Lock()
	if m.batch != nil {
		m.batch.Running = false
		m.batch.CurrentID = ""
		m.batch.CurrentLabel = ""
		m.batch.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		m.revision++
	}
	m.mu.Unlock()

	snap := m.Snapshot(ctx)
	if m.onChange != nil {
		m.onChange(snap)
	}
	return snap
}

func (m *Manager) startUpdateAllBatch(ctx context.Context) ([]Spec, Snapshot, bool) {
	var targets []Spec
	m.mu.Lock()
	if m.batch != nil && m.batch.Running {
		snap := m.buildSnapshotLocked(nil)
		m.mu.Unlock()
		return nil, snap, true
	}
	for _, sp := range m.specs {
		st := m.items[sp.ID]
		if st.Installed && st.UpdateAvailable && st.State != "installing" && st.State != "updating" && st.State != "verifying" {
			targets = append(targets, sp)
		}
	}
	if len(targets) == 0 {
		m.mu.Unlock()
		return nil, m.Snapshot(ctx), true
	}
	m.batch = &BatchStatus{
		Running:      true,
		Total:        len(targets),
		Done:         0,
		CurrentID:    targets[0].ID,
		CurrentLabel: targets[0].Label,
	}
	m.revision++
	m.mu.Unlock()
	m.emitChange(ctx)
	return targets, Snapshot{}, false
}

func (m *Manager) runBatchUpdateTarget(ctx context.Context, spec Spec, force bool) {
	if ctx.Err() != nil {
		m.mu.Lock()
		if m.batch != nil {
			m.batch.Done++
			m.revision++
		}
		m.mu.Unlock()
		return
	}
	if !force && m.workingFn != nil {
		if wt := m.workingFn(ctx)[spec.ID]; len(wt) > 0 {
			m.mu.Lock()
			if m.batch != nil {
				m.batch.Skipped = append(m.batch.Skipped, fmt.Sprintf("%s（%d 个话题干活中）", spec.Label, len(wt)))
				m.batch.Done++
				m.revision++
			}
			m.mu.Unlock()
			m.emitChange(ctx)
			return
		}
	}

	before := m.getItem(spec.ID).Version
	after, err := m.runUpgrade(ctx, spec)

	m.mu.Lock()
	if m.batch != nil {
		switch {
		case errors.Is(err, context.Canceled):
		case err != nil:
			m.batch.Failed = append(m.batch.Failed, BatchFailure{ID: spec.ID, Label: spec.Label, Error: err.Error()})
		case after.Version != "" && before != "" && after.Version != before:
			m.batch.Changed = append(m.batch.Changed, fmt.Sprintf("%s %s → %s", spec.Label, before, after.Version))
		default:
			m.batch.Changed = append(m.batch.Changed, spec.Label)
		}
		m.batch.Done++
		m.revision++
		m.refreshBatchCurrentLocked()
	}
	m.mu.Unlock()
	m.emitChange(ctx)
}

func (m *Manager) refreshBatchCurrentLocked() {
	if m.batch == nil {
		return
	}
	for _, sp := range m.specs {
		st := m.items[sp.ID]
		if st.State == "updating" || st.State == "verifying" {
			m.batch.CurrentID = sp.ID
			m.batch.CurrentLabel = sp.Label
			return
		}
	}
	m.batch.CurrentID = ""
	m.batch.CurrentLabel = ""
}

func upgradeLockKey(cliID string, plan *InstallPlan) string {
	if plan == nil {
		return "self:" + cliID
	}
	switch plan.Via {
	case "self", "":
		return "self:" + cliID
	case "npm", "pnpm", "bun":
		p := strings.ToLower(strings.TrimSpace(filepath.ToSlash(plan.Prefix)))
		if p == "" {
			return plan.Via
		}
		return plan.Via + ":" + p
	case "brew", "winget", "uv", "pipx":
		return plan.Via
	default:
		return plan.Via + ":" + cliID
	}
}

func (m *Manager) runUpgrade(ctx context.Context, sp Spec) (CLIStatus, error) {
	beforeVer, cur, opCtx, op, busy := m.claimUpgradeStart(ctx, sp)
	if busy {
		return cur, nil
	}
	defer m.endOperation(sp.ID, op)

	finishCanceled := func(probe bool) (CLIStatus, error) {
		return m.settleCanceled(ctx, sp, probe), context.Canceled
	}

	bin, realPath, beforeVer, plan, cmdArgs, status, err, canceled := m.prepareUpgradePlan(ctx, opCtx, sp, beforeVer)
	if canceled {
		return finishCanceled(false)
	}
	if err != nil {
		return status, err
	}

	unlock, status, err, canceled := m.acquireUpgradeLock(ctx, opCtx, sp, bin, realPath, plan)
	if canceled {
		return finishCanceled(false)
	}
	if err != nil {
		return status, err
	}
	defer unlock()

	return m.executeAndVerifyUpgrade(ctx, opCtx, sp, bin, realPath, beforeVer, plan, cmdArgs, finishCanceled)
}

func (m *Manager) claimUpgradeStart(ctx context.Context, sp Spec) (string, CLIStatus, context.Context, *activeCLIOperation, bool) {
	m.mu.Lock()
	cur := m.items[sp.ID]
	if cur.State == "installing" || cur.State == "updating" || cur.State == "verifying" {
		m.mu.Unlock()
		return "", cur, nil, nil, true
	}
	beforeVer := cur.Version
	cur.State = "updating"
	cur.Step = "准备升级…"
	cur.Progress = 0
	cur.Error = ""
	cur.ErrorOutput = ""
	m.setItemLocked(sp.ID, cur)
	opCtx, op := m.beginOperationLocked(sp.ID, ctx)
	m.mu.Unlock()
	m.emitChange(ctx)
	return beforeVer, cur, opCtx, op, false
}

func (m *Manager) prepareUpgradePlan(ctx, opCtx context.Context, sp Spec, beforeVer string) (bin, realPath, ver string, plan *InstallPlan, cmdArgs []string, status CLIStatus, err error, canceled bool) {
	bin, ok := m.resolveBinFn(sp)
	if errors.Is(opCtx.Err(), context.Canceled) {
		return "", "", "", nil, nil, CLIStatus{}, nil, true
	}
	if !ok || strings.TrimSpace(bin) == "" {
		err = fmt.Errorf("未检测到本机已安装的 %s", sp.Label)
		m.setItemError(sp.ID, err.Error(), "")
		m.emitChange(ctx)
		return "", "", "", nil, nil, m.getItem(sp.ID), err, false
	}

	realPath, plan = m.detectPlanFn(opCtx, sp, bin, beforeVer)
	if realPath == "" {
		realPath = bin
	}
	if beforeVer == "" {
		beforeVer = m.readInstalledVersion(opCtx, sp, bin, realPath)
		if (sp.LinePackage != nil || sp.configureSelf != nil) && beforeVer != "" {
			realPath, plan = m.detectPlanFn(opCtx, sp, bin, beforeVer)
		}
	}
	if errors.Is(opCtx.Err(), context.Canceled) {
		return "", "", "", nil, nil, CLIStatus{}, nil, true
	}
	if plan == nil || (len(plan.Cmd) == 0 && plan.UpgradeFn == nil) {
		err = fmt.Errorf("无法确定 %s（%s）的安装来源，请按原安装方式手动升级", sp.Label, bin)
		m.setItemError(sp.ID, err.Error(), "")
		m.emitChange(ctx)
		return "", "", "", nil, nil, m.getItem(sp.ID), err, false
	}
	cmdArgs = append([]string(nil), plan.Cmd...)
	if sp.Target && plan.Via == "self" {
		latest := m.readLatestVersion(opCtx, sp, plan)
		if Newer(latest, beforeVer) {
			cmdArgs = append(cmdArgs, latest)
		}
	}
	return bin, realPath, beforeVer, plan, cmdArgs, CLIStatus{}, nil, false
}

func (m *Manager) acquireUpgradeLock(ctx, opCtx context.Context, sp Spec, bin, realPath string, plan *InstallPlan) (func(), CLIStatus, error, bool) {
	lockKey := upgradeLockKey(sp.ID, plan)
	unlock, acquired := m.locks.tryLock(lockKey)
	if !acquired {
		m.setUpgradePlanStatus(ctx, sp.ID, bin, realPath, plan, "等待同类升级完成…")
		var lockErr error
		unlock, lockErr = m.locks.lock(opCtx, lockKey)
		if lockErr != nil {
			if errors.Is(opCtx.Err(), context.Canceled) {
				return nil, CLIStatus{}, nil, true
			}
			st, err := m.failLockedOperation(ctx, sp.ID, "升级", lockErr)
			return nil, st, err, false
		}
	}
	if errors.Is(opCtx.Err(), context.Canceled) {
		unlock()
		return nil, CLIStatus{}, nil, true
	}
	return unlock, CLIStatus{}, nil, false
}

func (m *Manager) setUpgradePlanStatus(ctx context.Context, id, bin, realPath string, plan *InstallPlan, step string) {
	m.mu.Lock()
	st := m.items[id]
	st.Installed = true
	st.Path = bin
	st.RealPath = realPath
	st.Via = plan.Via
	st.ViaLabel = plan.ViaLabel
	st.Command = plan.CommandString()
	st.State = "updating"
	st.Step = step
	st.Progress = 0
	st.Error = ""
	st.ErrorOutput = ""
	m.setItemLocked(id, st)
	m.mu.Unlock()
	m.emitChange(ctx)
}

func (m *Manager) executeAndVerifyUpgrade(
	ctx, opCtx context.Context,
	sp Spec,
	bin, realPath, beforeVer string,
	plan *InstallPlan,
	cmdArgs []string,
	finishCanceled func(bool) (CLIStatus, error),
) (CLIStatus, error) {
	step := "准备升级…"
	if len(cmdArgs) > 0 {
		step = "执行 " + filepath.Base(cmdArgs[0]) + "…"
	}
	m.setUpgradePlanStatus(ctx, sp.ID, bin, realPath, plan, step)

	uctx, cancel := context.WithTimeout(opCtx, upgradeTimeout)
	defer cancel()

	env := buildUpgradeEnv(plan)
	out, err := m.runUpgradeStep(uctx, opCtx, ctx, sp, plan, cmdArgs, env)

	nowStr := time.Now().UTC().Format(time.RFC3339)
	m.versions.forget(realPath)
	if (plan.Via == "brew" || plan.Via == "winget") && plan.Pkg != "" {
		m.latests.forget(plan.Via + ":" + plan.Pkg)
	}
	if m.hydratePathFn != nil {
		m.hydratePathFn(true)
	}

	if !m.enterVerifying(opCtx, ctx, sp.ID, "校验版本…", 0) {
		return finishCanceled(true)
	}
	if err != nil {
		tail := lastNonEmptyLines(string(out), 4)
		msg := fmt.Sprintf("升级命令执行失败：%s", err.Error())
		if errors.Is(uctx.Err(), context.DeadlineExceeded) {
			msg = "升级超时，请检查网络或代理后重试"
		}
		m.setItemError(sp.ID, msg, tail)
		m.emitChange(ctx)
		return m.getItem(sp.ID), errors.New(msg)
	}

	after := m.inspectOne(opCtx, sp, nowStr, true)
	after, mendStatus, mendErr, handled := m.maybeMendNPMOptionalDeps(ctx, opCtx, uctx, sp, plan, cmdArgs, env, nowStr, after, finishCanceled)
	if handled {
		return mendStatus, mendErr
	}

	if after.UpdateAvailable && beforeVer != "" && after.Version == beforeVer {
		msg := fmt.Sprintf("执行完成但版本仍为 %s（最新 %s），请检查终端环境或镜像缓存", after.Version, after.Latest)
		after.State = "error"
		after.Error = msg
		after.ErrorOutput = lastNonEmptyLines(string(out), 4)
		m.saveStatus(ctx, after)
		return after, errors.New(msg)
	}
	return m.finishSuccess(ctx, sp.ID, after), nil
}

func (m *Manager) runUpgradeStep(uctx, opCtx, ctx context.Context, sp Spec, plan *InstallPlan, cmdArgs, env []string) ([]byte, error) {
	var out []byte
	var err error
	if plan.UpgradeFn != nil {
		err = plan.UpgradeFn(uctx, m.downloadClient, func(step string, pct int) {
			m.mu.Lock()
			current := m.items[sp.ID]
			if current.State != "updating" || current.Progress == pct && current.Step == step {
				m.mu.Unlock()
				return
			}
			current.Step = step
			current.Progress = pct
			m.setItemLocked(sp.ID, current)
			m.mu.Unlock()
			m.emitChange(ctx)
		})
	} else {
		out, err = m.runCmdFn(uctx, cmdArgs, env)
	}
	if err == nil && len(plan.ReshimCmd) > 0 && !errors.Is(opCtx.Err(), context.Canceled) {
		reshimKey := "reshim:" + strings.ToLower(filepath.Base(plan.ReshimCmd[0]))
		if unlockReshim, rErr := m.locks.lock(uctx, reshimKey); rErr == nil {
			_, _ = m.runCmdFn(uctx, plan.ReshimCmd, env)
			unlockReshim()
		}
	}
	return out, err
}

func (m *Manager) maybeMendNPMOptionalDeps(
	ctx, opCtx, uctx context.Context,
	sp Spec,
	plan *InstallPlan,
	cmdArgs, env []string,
	nowStr string,
	after CLIStatus,
	finishCanceled func(bool) (CLIStatus, error),
) (CLIStatus, CLIStatus, error, bool) {
	if sp.SkipVersionProbe || plan.Via != "npm" || !after.Installed || after.Path == "" {
		return after, CLIStatus{}, nil, false
	}
	broken := m.checkBrokenBinary(opCtx, after.Path, env)
	if broken == "" {
		return after, CLIStatus{}, nil, false
	}

	mendCmd := append([]string(nil), cmdArgs...)
	targetVer := firstNonEmptyStr(after.Version, "latest")
	mendCmd[len(mendCmd)-1] = plan.Pkg + "@" + targetVer
	mendCmd = append(mendCmd, "--include=optional")

	m.mu.Lock()
	st := m.items[sp.ID]
	st.State = "updating"
	st.Step = "补装可选依赖…"
	st.Progress = 0
	m.setItemLocked(sp.ID, st)
	m.mu.Unlock()
	m.emitChange(ctx)
	if errors.Is(opCtx.Err(), context.Canceled) {
		st, err := finishCanceled(true)
		return after, st, err, true
	}

	_, mendErr := m.runCmdFn(uctx, mendCmd, env)
	if !m.enterVerifying(opCtx, ctx, sp.ID, "校验版本…", 0) {
		st, err := finishCanceled(true)
		return after, st, err, true
	}
	if mendErr == nil {
		m.versions.forget(after.RealPath)
		if m.hydratePathFn != nil {
			m.hydratePathFn(true)
		}
		after = m.inspectOne(opCtx, sp, nowStr, true)
		broken = m.checkBrokenBinary(opCtx, after.Path, env)
	}
	if broken != "" {
		msg := fmt.Sprintf("%s 升级后自检异常：%s", sp.Label, broken)
		after.State = "error"
		after.Error = msg
		after.ErrorOutput = broken
		m.saveStatus(ctx, after)
		return after, after, errors.New(msg), true
	}
	return after, CLIStatus{}, nil, false
}

func (m *Manager) checkBrokenBinary(ctx context.Context, bin string, env []string) string {
	vctx, cancel := context.WithTimeout(ctx, verifyTimeout)
	defer cancel()
	out, code, err := m.probeVersionFn(vctx, bin, env)
	if err == nil || vctx.Err() != nil || code <= 0 || code == 127 || ParseVersion(out) != "" {
		return ""
	}
	if tail := lastNonEmptyLines(out, 2); tail != "" {
		return tail
	}
	return fmt.Sprintf("exit status %d", code)
}

func (m *Manager) settleCanceled(ctx context.Context, sp Spec, probe bool) CLIStatus {
	prev := m.getItem(sp.ID)
	after := prev
	if probe {
		after = m.inspectLocal(ctx, sp, prev)
	}
	clearOperation(&after)
	if probe && after.Installed && (!prev.Installed || (prev.Version != "" && after.Version != "" && after.Version != prev.Version)) {
		return m.finishSuccess(ctx, sp.ID, after)
	}
	m.saveStatus(ctx, after)
	return after
}

func clearOperation(st *CLIStatus) {
	st.State = "idle"
	st.Step = ""
	st.Progress = 0
	st.Error = ""
	st.ErrorOutput = ""
}

func (m *Manager) saveStatus(ctx context.Context, st CLIStatus) {
	m.mu.Lock()
	m.setItemLocked(st.ID, st)
	m.mu.Unlock()
	m.emitChange(ctx)
}

func (m *Manager) finishSuccess(ctx context.Context, id string, st CLIStatus) CLIStatus {
	clearOperation(&st)
	st.ID = id
	m.saveStatus(ctx, st)
	if m.onUpdated != nil {
		m.onUpdated(id)
	}
	return st
}

// RecordError persists an error on a known idle/errored CLI and broadcasts the updated snapshot.
// It never clobbers an in-flight install/upgrade/verify operation.
func (m *Manager) RecordError(ctx context.Context, id, msg, tail string) {
	m.mu.Lock()
	if _, ok := m.specByID[id]; !ok {
		m.mu.Unlock()
		return
	}
	if state := m.items[id].State; state == "installing" || state == "updating" || state == "verifying" {
		m.mu.Unlock()
		return
	}
	m.setItemErrorLocked(id, msg, tail)
	m.mu.Unlock()
	m.emitChange(ctx)
}

func (m *Manager) setItemError(id, msg, tail string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.setItemErrorLocked(id, msg, tail)
}

func (m *Manager) setItemErrorLocked(id, msg, tail string) {
	st := m.items[id]
	st.State = "error"
	st.Step = ""
	st.Progress = 0
	st.Error = msg
	st.ErrorOutput = tail
	m.setItemLocked(id, st)
}

func (m *Manager) failLockedOperation(ctx context.Context, id, action string, lockErr error) (CLIStatus, error) {
	msg := fmt.Sprintf("%s失败：%s", action, lockErr)
	if errors.Is(lockErr, context.DeadlineExceeded) {
		msg = action + "超时，请检查网络或代理后重试"
	}
	m.setItemError(id, msg, "")
	m.emitChange(ctx)
	return m.getItem(id), fmt.Errorf("%s：%w", msg, lockErr)
}

func (m *Manager) getItem(id string) CLIStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.items[id]
}

func buildUpgradeEnv(plan *InstallPlan) []string {
	env := prependPathEnv(os.Environ(), plan.PathFirst)
	env = netproxy.ApplyProxyEnv(env, "https://registry.npmjs.org")
	return append(env,
		"NONINTERACTIVE=1",
		"HOMEBREW_NO_ENV_HINTS=1",
		"NO_COLOR=1",
		"CLINE_NO_AUTO_UPDATE=1",
	)
}

func defaultRunCommand(ctx context.Context, cmdArgs []string, env []string) ([]byte, error) {
	cmd := procutil.CommandContextTree(ctx, cmdArgs[0], cmdArgs[1:]...)
	cmd.Stdin = nil
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cmd.Dir = home
	}
	cmd.Env = env
	return cmd.CombinedOutput()
}

func defaultProbeVersion(ctx context.Context, bin string, env []string) (string, int, error) {
	execBin, execArgs := runtime.ResolveProbeCommand(bin, "--version")
	cmd := procutil.CommandContextTree(ctx, execBin, execArgs...)
	cmd.Stdin = nil
	cmd.Env = procutil.WithNonInteractiveProbeEnv(env)
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		code = -1
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			code = ee.ExitCode()
		}
	}
	return string(out), code, err
}

func binaryStamp(realPath string) string {
	st, err := os.Stat(realPath)
	if err != nil {
		return realPath
	}
	extra := ""
	if strings.HasSuffix(strings.ToLower(filepath.ToSlash(realPath)), "/.pi/agent/bin/pi") {
		curFile := filepath.Join(filepath.Dir(filepath.Dir(realPath)), "install", "current-version")
		if raw, rErr := os.ReadFile(curFile); rErr == nil {
			extra = "|" + strings.TrimSpace(string(raw))
		}
	}
	return fmt.Sprintf("%s|%d|%d|%s%s", realPath, st.Size(), st.ModTime().UnixNano(), goruntime.GOOS, extra)
}
