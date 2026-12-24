package main

import (
	"context"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/handoff"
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

// ShutdownManaged gracefully stops a desktop-managed `clowder serve` backend when
// the user explicitly quits the desktop app, and waits until the backend stops
// serving and releases its server.json ownership (which happens after SQLite close).
// Independent external servers (Attached=true) are left untouched.
func (c *desktopBackendController) ShutdownManaged(ctx context.Context, reason string) error {
	c.mu.RLock()
	target := c.target
	c.mu.RUnlock()
	if target == nil || target.Attached || strings.TrimSpace(target.URL) == "" {
		return nil
	}
	fn := c.shutdownFn
	if fn == nil {
		fn = handoff.RequestShutdown
	}
	if err := fn(ctx, target.URL, reason); err != nil {
		return err
	}
	c.waitBackendStopped(ctx, target.URL, target.PID)
	return nil
}

func (c *desktopBackendController) waitBackendStopped(ctx context.Context, backendURL string, pid int) {
	healthFn := c.queryHealthFn
	if healthFn == nil {
		healthFn = handoff.QueryHealth
	}
	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
	}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		_, alive := healthFn(backendURL)
		stateGone := true
		if c.dataPath != "" && pid > 0 {
			if st, err := handoff.ReadState(c.dataPath); err == nil && st != nil && st.PID == pid {
				stateGone = false
			}
		}
		if !alive && stateGone {
			return
		}
		select {
		case <-ctx.Done():
			return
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
		return desktopBackendRecoveryResult{
			Status:   "healthy",
			URL:      curURL,
			Attached: attached,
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
