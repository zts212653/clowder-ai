package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"os"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	TelemetryDefaultMinInterval        = 24 * time.Hour
	TelemetryDefaultCheckInterval      = time.Hour
	TelemetryDefaultHTTPTimeout        = 3 * time.Second
	telemetryJitterMin                 = 30 * time.Second
	telemetryJitterSpan                = 60 * time.Second
	telemetryFirstRunDelay             = 10 * time.Minute
	telemetryDefaultActivationDebounce = 2 * time.Minute
)

// TelemetryStoreAdapter bridges local SQLite settings and aggregated counters to TelemetryReporter.
type TelemetryStoreAdapter interface {
	GetSetting(ctx context.Context, key string) (string, error)
	SetSetting(ctx context.Context, key, value string) error
	CollectStats(ctx context.Context, since time.Time) (TelemetryStats, []string, error)
	CurrentLocale(ctx context.Context) string
}

// TelemetryOptions configures a background anonymous telemetry reporter.
type TelemetryOptions struct {
	Store              TelemetryStoreAdapter
	Endpoint           string // defaults to CLOWDER_TELEMETRY_URL or official relay endpoint
	Version            string
	Mode               string // "desktop" | "cli"
	PolicyDisabled     func() bool
	HTTPClient         *http.Client
	InitialDelay       time.Duration // <=0 uses random 30..90s jitter
	CheckInterval      time.Duration // <=0 defaults to 1h
	MinInterval        time.Duration // <=0 defaults to 24h
	ActivationDebounce time.Duration // <=0 defaults to 2m
	Now                func() time.Time
}

// TelemetryReporter periodically emits at most one lightweight anonymous heartbeat every 24h.
type TelemetryReporter struct {
	store              TelemetryStoreAdapter
	endpoint           string
	policyDisabled     func() bool
	httpClient         *http.Client
	initialDelay       time.Duration
	checkInterval      time.Duration
	minInterval        time.Duration
	activationDebounce time.Duration
	nowFn              func() time.Time

	metaMu  sync.RWMutex
	version string
	mode    string

	sendMu sync.Mutex

	awaitingActivation atomic.Bool
	activityCh         chan struct{}

	mu      sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

// NewTelemetryReporter creates a TelemetryReporter ready to be started on an active local server.
func NewTelemetryReporter(opts TelemetryOptions) *TelemetryReporter {
	ep := strings.TrimSpace(os.Getenv("CLOWDER_TELEMETRY_URL"))
	if ep == "" {
		ep = strings.TrimSpace(opts.Endpoint)
	}
	client := opts.HTTPClient
	if client == nil {
		client = NewDirectFirstHTTPClient(TelemetryDefaultHTTPTimeout)
	}
	checkEvery := opts.CheckInterval
	if checkEvery <= 0 {
		checkEvery = TelemetryDefaultCheckInterval
	}
	minInterval := opts.MinInterval
	if minInterval <= 0 {
		minInterval = TelemetryDefaultMinInterval
	}
	activationDebounce := opts.ActivationDebounce
	if activationDebounce <= 0 {
		activationDebounce = telemetryDefaultActivationDebounce
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode != "desktop" {
		mode = "cli"
	}
	return &TelemetryReporter{
		store:              opts.Store,
		endpoint:           ep,
		version:            strings.TrimSpace(opts.Version),
		mode:               mode,
		policyDisabled:     opts.PolicyDisabled,
		httpClient:         client,
		initialDelay:       opts.InitialDelay,
		checkInterval:      checkEvery,
		minInterval:        minInterval,
		activationDebounce: activationDebounce,
		nowFn:              nowFn,
		activityCh:         make(chan struct{}, 1),
	}
}

// SetVersion updates the reported app version.
func (r *TelemetryReporter) SetVersion(v string) {
	if r == nil {
		return
	}
	r.metaMu.Lock()
	r.version = strings.TrimSpace(v)
	r.metaMu.Unlock()
}

// SetDesktopEmbedded updates whether this server is embedded inside clowder-desktop.
func (r *TelemetryReporter) SetDesktopEmbedded(desktop bool) {
	if r == nil {
		return
	}
	mode := "cli"
	if desktop {
		mode = "desktop"
	}
	r.metaMu.Lock()
	r.mode = mode
	r.metaMu.Unlock()
}

func (r *TelemetryReporter) meta() (version, mode string) {
	r.metaMu.RLock()
	version, mode = r.version, r.mode
	r.metaMu.RUnlock()
	if version == "" {
		version = "dev"
	}
	if mode != "desktop" {
		mode = "cli"
	}
	return version, mode
}

// Start begins the background 24h heartbeat check loop. Safe to call multiple times.
func (r *TelemetryReporter) Start() {
	if r == nil || r.store == nil {
		return
	}
	r.mu.Lock()
	if r.started {
		r.mu.Unlock()
		return
	}
	r.started = true
	stopCh := make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	r.stopCh = stopCh
	r.cancel = cancel
	r.mu.Unlock()

	r.refreshAwaitingActivation(loopCtx)
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()

		initTimer := time.NewTimer(r.initialDelayForStart(loopCtx))
		select {
		case <-stopCh:
			initTimer.Stop()
			return
		case <-initTimer.C:
			r.SendIfDue(loopCtx)
		case <-r.activityCh:
			initTimer.Stop()
			if !r.waitActivationDebounce(stopCh) {
				return
			}
			r.SendIfDue(loopCtx)
		}

		ticker := time.NewTicker(r.checkInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				r.SendIfDue(loopCtx)
			case <-r.activityCh:
				if !r.awaitingActivation.Load() {
					continue
				}
				if !r.waitActivationDebounce(stopCh) {
					return
				}
				r.SendIfDue(loopCtx)
			}
		}
	}()
}

// NotifyActivity signals that the user initiated a conversation so a fresh install
// whose first heartbeat was empty (or still pending its 10m first-run delay) can
// flush one accurate activated snapshot after a short debounce window.
// Once an activated heartbeat has been sent, this is a lock-free no-op.
func (r *TelemetryReporter) NotifyActivity() {
	if r == nil || !r.awaitingActivation.Load() {
		return
	}
	select {
	case r.activityCh <- struct{}{}:
	default:
	}
}

func (r *TelemetryReporter) refreshAwaitingActivation(ctx context.Context) {
	lastSent, err := r.store.GetSetting(ctx, TelemetrySettingLastSentAt)
	if err != nil {
		return
	}
	lastAct, _ := r.store.GetSetting(ctx, TelemetrySettingLastSentActivated)
	r.awaitingActivation.Store(strings.TrimSpace(lastSent) == "" || strings.TrimSpace(lastAct) == "0")
}

func (r *TelemetryReporter) waitActivationDebounce(stopCh <-chan struct{}) bool {
	t := time.NewTimer(r.activationDebounce)
	defer t.Stop()
	select {
	case <-stopCh:
		return false
	case <-t.C:
		select {
		case <-r.activityCh:
		default:
		}
		return true
	}
}

// Stop halts background telemetry checks immediately (called on handover drain or shutdown).
func (r *TelemetryReporter) Stop() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if !r.started {
		r.mu.Unlock()
		return
	}
	r.started = false
	cancel := r.cancel
	r.cancel = nil
	close(r.stopCh)
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.wg.Wait()
}

// IsEnabled returns the user's persisted preference (defaults to true).
func (r *TelemetryReporter) IsEnabled(ctx context.Context) (bool, error) {
	if r == nil || r.store == nil {
		return false, nil
	}
	raw, err := r.store.GetSetting(ctx, TelemetrySettingEnabled)
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(raw) == "" {
		return true, nil
	}
	v, err := strconv.ParseBool(strings.TrimSpace(raw))
	if err != nil {
		return true, nil
	}
	return v, nil
}

// SetEnabled persists the user's telemetry preference.
func (r *TelemetryReporter) SetEnabled(ctx context.Context, enabled bool) error {
	if r == nil || r.store == nil {
		return nil
	}
	return r.store.SetSetting(ctx, TelemetrySettingEnabled, strconv.FormatBool(enabled))
}

// Status returns the lightweight telemetry configuration snapshot (does not scan message usage).
func (r *TelemetryReporter) Status(ctx context.Context) (TelemetryStatus, error) {
	enabled, err := r.IsEnabled(ctx)
	if err != nil {
		return TelemetryStatus{}, err
	}
	envDisabled, envReason := TelemetryEnvDisabled()
	policyDisabled := r.policyDisabled != nil && r.policyDisabled()
	ver, _ := r.meta()
	devSuppressed := IsTestTelemetryVersion(ver) && !TelemetryAllowDevEnv()
	lastSent, _ := r.store.GetSetting(ctx, TelemetrySettingLastSentAt)

	effective := enabled && !envDisabled && !policyDisabled && !devSuppressed && r.endpoint != ""
	return TelemetryStatus{
		Enabled:           enabled,
		EffectiveEnabled:  effective,
		EnvDisabled:       envDisabled,
		EnvDisabledReason: envReason,
		PolicyDisabled:    policyDisabled,
		DevSuppressed:     devSuppressed,
		LastSentAt:        strings.TrimSpace(lastSent),
	}, nil
}

func (r *TelemetryReporter) ensureInstallID(ctx context.Context) (string, error) {
	if raw, err := r.store.GetSetting(ctx, TelemetrySettingInstallID); err == nil {
		clean := strings.ToLower(strings.TrimSpace(raw))
		if reTelemetryUUID.MatchString(clean) {
			return clean, nil
		}
	}
	id, err := NewTelemetryInstallID()
	if err != nil {
		return "", err
	}
	_ = r.store.SetSetting(ctx, TelemetrySettingInstallID, id)
	return id, nil
}

// BuildPayload assembles the exact sanitized JSON payload that would be transmitted.
func (r *TelemetryReporter) BuildPayload(ctx context.Context) (TelemetryPayload, error) {
	installID, err := r.ensureInstallID(ctx)
	if err != nil {
		return TelemetryPayload{}, err
	}
	now := r.nowFn()
	since := now.Add(-24 * time.Hour)
	stats, clis, err := r.store.CollectStats(ctx, since)
	if err != nil {
		return TelemetryPayload{}, err
	}
	ver, mode := r.meta()
	locale := strings.TrimSpace(r.store.CurrentLocale(ctx))
	p := TelemetryPayload{
		SchemaVersion: TelemetrySchemaVersion,
		InstallID:     installID,
		Version:       ver,
		OS:            goruntime.GOOS,
		Arch:          goruntime.GOARCH,
		Mode:          mode,
		Locale:        locale,
		EnabledCLIs:   clis,
		Stats:         stats,
	}
	return NormalizeTelemetryPayload(p)
}

// SendIfDue emits one anonymous heartbeat if enabled and at least MinInterval has elapsed
// since the last successful transmission. Errors are swallowed silently to never disrupt usage.
func (r *TelemetryReporter) SendIfDue(ctx context.Context) bool {
	if r == nil || r.store == nil || r.endpoint == "" {
		return false
	}
	r.sendMu.Lock()
	defer r.sendMu.Unlock()

	st, err := r.Status(ctx)
	if err != nil || !st.EffectiveEnabled {
		return false
	}

	now := r.nowFn()
	withinCooldown := false
	if st.LastSentAt != "" {
		if last, parseErr := time.Parse(time.RFC3339, st.LastSentAt); parseErr == nil {
			withinCooldown = now.Sub(last) < r.minInterval
		}
	}
	activationRefresh := false
	if withinCooldown {
		lastAct, _ := r.store.GetSetting(ctx, TelemetrySettingLastSentActivated)
		if strings.TrimSpace(lastAct) != "0" {
			return false
		}
		activationRefresh = true
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	payload, err := r.BuildPayload(reqCtx)
	if err != nil {
		return false
	}
	if !TelemetryAllowDevEnv() && IsTestTelemetryRecord(payload.Version, payload.EnabledCLIs) {
		return false
	}
	activated := IsTelemetryActivated(payload.Stats)
	if activationRefresh && !activated {
		return false
	}
	body, err := json.Marshal(payload)
	if err != nil || len(body) > TelemetryMaxPayloadBytes {
		return false
	}

	httpCtx, httpCancel := context.WithTimeout(reqCtx, TelemetryDefaultHTTPTimeout)
	defer httpCancel()
	req, err := http.NewRequestWithContext(httpCtx, http.MethodPost, r.endpoint, bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "clowder/"+payload.Version)

	resp, err := r.httpClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return false
	}
	_ = r.store.SetSetting(ctx, TelemetrySettingLastSentAt, now.UTC().Format(time.RFC3339))
	actFlag := "0"
	if activated {
		actFlag = "1"
	}
	_ = r.store.SetSetting(ctx, TelemetrySettingLastSentActivated, actFlag)
	r.awaitingActivation.Store(!activated)
	return true
}

func (r *TelemetryReporter) initialDelayForStart(ctx context.Context) time.Duration {
	if r.initialDelay > 0 {
		return r.initialDelay
	}
	jitter := randomTelemetryInitialDelay()
	if r.store == nil {
		return jitter
	}
	if lastSent, err := r.store.GetSetting(ctx, TelemetrySettingLastSentAt); err == nil && strings.TrimSpace(lastSent) == "" {
		return telemetryFirstRunDelay + jitter
	}
	return jitter
}

func randomTelemetryInitialDelay() time.Duration {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return telemetryJitterMin
	}
	n := binary.LittleEndian.Uint32(buf[:])
	offset := time.Duration(n%uint32(telemetryJitterSpan/time.Second)) * time.Second
	return telemetryJitterMin + offset
}
