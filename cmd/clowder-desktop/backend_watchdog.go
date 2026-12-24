package main

import (
	"context"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/localserver"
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

// desktopBackendController owns the active backend target for clowder-desktop
// and automatically recovers when an attached external backend stops listening.
type desktopBackendController struct {
	preferredAddr string
	dataPath      string
	version       string
	handoverHooks *localserver.HandoverHooks
	quitting      *atomic.Bool

	watchdogInterval time.Duration
	failureThreshold int
	recheckDelay     time.Duration

	queryHealthFn      func(addr string) (localserver.HealthSnapshot, bool)
	resolveBackendFn   func(addr, dataPath, ver string, handover *localserver.HandoverHooks) (*backendTarget, error)
	hasHandoverOfferFn func(dataPath string) bool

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
	handoverHooks *localserver.HandoverHooks,
	quitting *atomic.Bool,
) *desktopBackendController {
	return &desktopBackendController{
		preferredAddr:      preferredAddr,
		dataPath:           dataPath,
		version:            ver,
		handoverHooks:      handoverHooks,
		quitting:           quitting,
		watchdogInterval:   defaultAttachedWatchdogInterval,
		failureThreshold:   defaultAttachedFailureThreshold,
		recheckDelay:       defaultAttachedRecheckGraceWindow,
		queryHealthFn:      localserver.QueryHealth,
		resolveBackendFn:   resolveOrStartBackend,
		hasHandoverOfferFn: localserver.HasHandoverOffer,
		target:             initial,
	}
}

func (c *desktopBackendController) SetOnBackendChanged(fn func(prevURL string, next *backendTarget)) {
	c.mu.Lock()
	c.onBackendChanged = fn
	c.mu.Unlock()
}

func (c *desktopBackendController) Current() (string, bool, *localserver.Instance) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.target == nil {
		return "", false, nil
	}
	return c.target.URL, c.target.Attached, c.target.Instance
}

func (c *desktopBackendController) CloseEmbedded(ctx context.Context) error {
	c.mu.RLock()
	var inst *localserver.Instance
	if c.target != nil {
		inst = c.target.Instance
	}
	c.mu.RUnlock()
	if inst != nil && !inst.HandedOff() {
		return inst.Close(ctx)
	}
	return nil
}

// RecoverNow verifies the current backend health and, if an attached external
// backend has stopped listening, re-attaches to a live server or starts an
// embedded localserver on the same address (falling back to an ephemeral port).
func (c *desktopBackendController) RecoverNow() desktopBackendRecoveryResult {
	c.recoverMu.Lock()
	defer c.recoverMu.Unlock()

	if c.quitting != nil && c.quitting.Load() {
		return desktopBackendRecoveryResult{Status: "failed", Error: "desktop is shutting down"}
	}

	curURL, attached, inst := c.Current()
	if inst != nil {
		if _, ok := c.queryHealthFn(curURL); ok {
			return desktopBackendRecoveryResult{
				Status:   "healthy",
				URL:      curURL,
				Attached: false,
			}
		}
		return desktopBackendRecoveryResult{
			Status:   "failed",
			URL:      curURL,
			Attached: false,
			Error:    dt("内置服务暂不可达", "Embedded server is temporarily unreachable"),
		}
	}

	if _, ok := c.queryHealthFn(curURL); ok {
		return desktopBackendRecoveryResult{
			Status:   "healthy",
			URL:      curURL,
			Attached: attached,
		}
	}

	// Avoid racing with an external server currently executing a hot handover.
	if c.hasHandoverOfferFn != nil && c.hasHandoverOfferFn(c.dataPath) {
		return desktopBackendRecoveryResult{
			Status:   "failed",
			URL:      curURL,
			Attached: attached,
			Error:    dt("后台服务正在热切换中，请稍候重试", "Background server is hot-reloading; please retry shortly"),
		}
	}

	listenAddr := extractListenAddr(curURL, c.preferredAddr)
	next, err := c.resolveBackendFn(listenAddr, c.dataPath, c.version, c.handoverHooks)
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

// StartAttachedWatchdog monitors an attached external backend and triggers
// RecoverNow once consecutive health checks confirm the server is gone.
// It exits automatically once stopCh closes or desktop takes over an embedded server.
func (c *desktopBackendController) StartAttachedWatchdog(stopCh <-chan struct{}) {
	_, attached, inst := c.Current()
	if !attached || inst != nil {
		return
	}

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
			curURL, isAttached, curInst := c.Current()
			if !isAttached || curInst != nil {
				return
			}
			if _, ok := c.queryHealthFn(curURL); ok {
				failures = 0
				continue
			}

			failures++
			if failures < threshold {
				// Quick confirmation check so a genuine outage recovers in ~1-2s
				// without waiting an entire second polling interval.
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
			if res.Status == "healthy" {
				failures = 0
				continue
			}
			if res.Status == "recovered" {
				failures = 0
				if !res.Attached {
					// Desktop now owns the embedded localserver; no further attached polling needed.
					return
				}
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
	return localserver.DefaultListenAddr
}

func normalizeOriginOrURL(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}
