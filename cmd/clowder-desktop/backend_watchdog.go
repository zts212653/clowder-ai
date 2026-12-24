package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	defaultAttachedWatchdogInterval   = 4 * time.Second
	defaultAttachedFailureThreshold   = 2
	defaultAttachedRecheckGraceWindow = 1200 * time.Millisecond
)

type desktopBackendRecoveryResult struct {
	Status    string `json:"status"` // "healthy" | "recovered" | "failed"
	URL       string `json:"url,omitempty"`
	Attached  bool   `json:"attached"`
	Navigated bool   `json:"navigated,omitempty"`
	Error     string `json:"error,omitempty"`
}

// desktopBackendController owns the active backend target for the thin desktop shell
// and automatically recovers when the backend stops listening (whether external or
// a desktop-managed detached `clowder serve` child).
type desktopBackendController struct {
	preferredAddr string
	dataPath      string
	version       string
	quitting      *atomic.Bool

	watchdogInterval time.Duration
	failureThreshold int
	recheckDelay     time.Duration

	queryHealthFn      func(addr string) (handoff.HealthSnapshot, bool)
	queryRuntimeFn     func(ctx context.Context, addr string) (handoff.RuntimeSnapshot, error)
	resolveBackendFn   func(addr, dataPath, ver string) (*backendTarget, error)
	hasHandoverOfferFn func(dataPath string) bool
	shutdownFn         func(ctx context.Context, addr, reason string) error

	mu               sync.RWMutex
	target           *backendTarget
	onBackendChanged func(prevURL string, next *backendTarget)

	recoverMu sync.Mutex
}

func newDesktopBackendController(
	initial *backendTarget,
	preferredAddr string,
	dataPath string,
	ver string,
	quitting *atomic.Bool,
) *desktopBackendController {
	return &desktopBackendController{
		preferredAddr:      preferredAddr,
		dataPath:           dataPath,
		version:            ver,
		quitting:           quitting,
		watchdogInterval:   defaultAttachedWatchdogInterval,
		failureThreshold:   defaultAttachedFailureThreshold,
		recheckDelay:       defaultAttachedRecheckGraceWindow,
		queryHealthFn:      handoff.QueryHealth,
		queryRuntimeFn:     handoff.QueryRuntime,
		resolveBackendFn:   resolveOrStartBackend,
		hasHandoverOfferFn: handoff.HasHandoverOffer,
		shutdownFn:         handoff.RequestShutdown,
		target:             initial,
	}
}

func (c *desktopBackendController) SetOnBackendChanged(fn func(prevURL string, next *backendTarget)) {
	c.mu.Lock()
	c.onBackendChanged = fn
	c.mu.Unlock()
}

func (c *desktopBackendController) Current() (string, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.target == nil {
		return "", false
	}
	return c.target.URL, c.target.Attached
}

// runtimeMatchesDataDir verifies that a live backend reporting DataDir actually
// belongs to this desktop shell's configured data directory before claiming
// desktop-managed ownership over it.
func runtimeMatchesDataDir(rt handoff.RuntimeSnapshot, dataPath string) bool {
	rtDir := strings.TrimSpace(rt.DataDir)
	dp := strings.TrimSpace(dataPath)
	if rtDir == "" || dp == "" {
		return true
	}
	absData, err := filepath.Abs(dp)
	if err != nil {
		absData = dp
	}
	return procutil.SamePath(rtDir, filepath.Dir(absData))
}

// syncTargetIdentity refreshes PID and desktop-managed ownership from the live
// backend's /api/v1/system/runtime (falling back to server.json) so cached startup
// identity never goes stale after hot handovers or port reuse by an independent server.
func (c *desktopBackendController) syncTargetIdentity(ctx context.Context) (curURL string, attached bool, pid int) {
	c.mu.RLock()
	target := c.target
	c.mu.RUnlock()
	if target == nil || strings.TrimSpace(target.URL) == "" {
		return "", false, 0
	}
	curURL, attached, pid = target.URL, target.Attached, target.PID

	rtFn := c.queryRuntimeFn
	if rtFn != nil {
		if ctx == nil {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer cancel()
		}
		if rt, err := rtFn(ctx, curURL); err == nil {
			liveManaged := rt.ManagedByDesktop && runtimeMatchesDataDir(rt, c.dataPath)
			liveAttached := !liveManaged
			livePID := pid
			if rt.PID > 0 {
				livePID = rt.PID
			}
			c.updateTargetIdentity(curURL, liveAttached, livePID)
			return curURL, liveAttached, livePID
		}
	}

	if c.dataPath != "" {
		if st, err := handoff.ReadState(c.dataPath); err == nil && st != nil && st.PID > 0 {
			if normalizeOriginOrURL(handoff.NormalizeLoopbackURL(st.Addr)) == normalizeOriginOrURL(curURL) {
				liveAttached := !st.ManagedByDesktop
				c.updateTargetIdentity(curURL, liveAttached, st.PID)
				return curURL, liveAttached, st.PID
			}
		}
	}
	return curURL, attached, pid
}

func (c *desktopBackendController) updateTargetIdentity(curURL string, attached bool, pid int) {
	c.mu.Lock()
	if c.target == nil || normalizeOriginOrURL(c.target.URL) != normalizeOriginOrURL(curURL) {
		c.mu.Unlock()
		return
	}
	changed := c.target.Attached != attached || (pid > 0 && c.target.PID != pid)
	if !changed {
		c.mu.Unlock()
		return
	}
	next := &backendTarget{
		URL:      c.target.URL,
		Attached: attached,
		PID:      pid,
	}
	c.target = next
	cb := c.onBackendChanged
	c.mu.Unlock()
	if cb != nil {
		cb(curURL, next)
	}
}

// ShutdownManaged gracefully stops a desktop-managed `clowder serve` backend when
// the user explicitly quits the desktop app, skipping independent external servers
// (Attached=true or server-rejected ErrDesktopManagedRequired) without error.
func (c *desktopBackendController) ShutdownManaged(ctx context.Context, reason string) error {
	return c.shutdownManaged(ctx, reason, false)
}

// StopManagedForReset stops the desktop-managed backend before factory reset and
// requires confirmed ownership & full shutdown: losing managed ownership mid-reset
// returns ErrDesktopManagedRequired instead of silently skipping.
func (c *desktopBackendController) StopManagedForReset(ctx context.Context, reason string) error {
	return c.shutdownManaged(ctx, reason, true)
}

func (c *desktopBackendController) shutdownManaged(ctx context.Context, reason string, requireManaged bool) error {
	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
	}
	curURL, attached, pid := c.syncTargetIdentity(ctx)
	if attached || strings.TrimSpace(curURL) == "" {
		if requireManaged {
			return handoff.ErrDesktopManagedRequired
		}
		return nil
	}
	fn := c.shutdownFn
	if fn == nil {
		fn = handoff.RequestShutdown
	}
	if err := fn(ctx, curURL, reason); err != nil {
		if errors.Is(err, handoff.ErrDesktopManagedRequired) {
			c.updateTargetIdentity(curURL, true, pid)
			if requireManaged {
				return handoff.ErrDesktopManagedRequired
			}
			return nil
		}
		return err
	}
	return c.waitBackendStopped(ctx, curURL, pid)
}

func (c *desktopBackendController) waitBackendStopped(ctx context.Context, backendURL string, pid int) error {
	healthFn := c.queryHealthFn
	if healthFn == nil {
		healthFn = handoff.QueryHealth
	}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		_, alive := healthFn(backendURL)
		stateGone := true
		if c.dataPath != "" {
			if st, err := handoff.ReadState(c.dataPath); err == nil && st != nil {
				if (pid > 0 && st.PID == pid) || (pid == 0 && normalizeOriginOrURL(handoff.NormalizeLoopbackURL(st.Addr)) == normalizeOriginOrURL(backendURL)) {
					stateGone = false
				}
			}
		}
		if !alive && stateGone {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("timed out waiting for managed server (pid=%d, alive=%v, stateGone=%v) to stop: %w", pid, alive, stateGone, ctx.Err())
		case <-ticker.C:
		}
	}
}

// RecoverNow verifies the current backend health and, if the backend has stopped
// listening, re-attaches to a live server or launches a detached `clowder serve`.
func (c *desktopBackendController) RecoverNow() desktopBackendRecoveryResult {
	c.recoverMu.Lock()
	defer c.recoverMu.Unlock()

	if c.quitting != nil && c.quitting.Load() {
		return desktopBackendRecoveryResult{Status: "failed", Error: "desktop is shutting down"}
	}

	curURL, attached := c.Current()
	if _, ok := c.queryHealthFn(curURL); ok {
		_, liveAttached, _ := c.syncTargetIdentity(nil)
		return desktopBackendRecoveryResult{
			Status:   "healthy",
			URL:      curURL,
			Attached: liveAttached,
		}
	}

	// Avoid racing with a backend currently executing a hot handover.
	if c.hasHandoverOfferFn != nil && c.hasHandoverOfferFn(c.dataPath) {
		return desktopBackendRecoveryResult{
			Status:   "failed",
			URL:      curURL,
			Attached: attached,
			Error:    dt("后台服务正在热切换中，请稍候重试", "Background server is hot-reloading; please retry shortly"),
		}
	}

	listenAddr := extractListenAddr(curURL, c.preferredAddr)
	next, err := c.resolveBackendFn(listenAddr, c.dataPath, c.version)
	if err != nil {
		applog.Error("desktop", "backend.recover_failed", "prevURL", curURL, "err", err)
		return desktopBackendRecoveryResult{
			Status:   "failed",
			URL:      curURL,
			Attached: attached,
			Error:    err.Error(),
		}
	}

	c.mu.Lock()
	c.target = next
	cb := c.onBackendChanged
	c.mu.Unlock()

	navigated := normalizeOriginOrURL(curURL) != normalizeOriginOrURL(next.URL)
	applog.Info("desktop", "backend.recovered",
		"prevURL", curURL,
		"url", next.URL,
		"attached", next.Attached,
		"navigated", navigated,
	)
	if cb != nil {
		cb(curURL, next)
	}

	return desktopBackendRecoveryResult{
		Status:    "recovered",
		URL:       next.URL,
		Attached:  next.Attached,
		Navigated: navigated,
	}
}

// StartAttachedWatchdog monitors the backend and triggers RecoverNow once consecutive
// health checks confirm the server is gone. Runs until stopCh closes or desktop quits.
func (c *desktopBackendController) StartAttachedWatchdog(stopCh <-chan struct{}) {
	interval := c.watchdogInterval
	if interval <= 0 {
		interval = defaultAttachedWatchdogInterval
	}
	threshold := c.failureThreshold
	if threshold <= 0 {
		threshold = defaultAttachedFailureThreshold
	}

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		failures := 0

		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
			}

			if c.quitting != nil && c.quitting.Load() {
				return
			}
			curURL, _ := c.Current()
			if _, ok := c.queryHealthFn(curURL); ok {
				failures = 0
				continue
			}

			failures++
			if failures < threshold {
				if c.recheckDelay > 0 {
					timer := time.NewTimer(c.recheckDelay)
					select {
					case <-stopCh:
						timer.Stop()
						return
					case <-timer.C:
					}
					if _, ok := c.queryHealthFn(curURL); ok {
						failures = 0
						continue
					}
					failures++
				}
				if failures < threshold {
					continue
				}
			}

			res := c.RecoverNow()
			if res.Status == "healthy" || res.Status == "recovered" {
				failures = 0
			}
		}
	}()
}

func extractListenAddr(rawURL, fallback string) string {
	if u, err := url.Parse(strings.TrimSpace(rawURL)); err == nil && strings.TrimSpace(u.Host) != "" {
		return u.Host
	}
	if strings.TrimSpace(fallback) != "" {
		return strings.TrimSpace(fallback)
	}
	return handoff.DefaultListenAddr
}

func normalizeOriginOrURL(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}
