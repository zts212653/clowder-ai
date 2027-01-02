package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

const (
	defaultCodexBaseURL  = "https://chatgpt.com/backend-api"
	defaultClaudeBaseURL = "https://api.anthropic.com"
	defaultKimiBaseURL   = "https://api.kimi.com/coding/v1"
)

// Manager owns the single-holder multi-account credential vault (<dataDir>/accounts.json),
// live host synchronization, atomic switching, Magpie import, per-account quota probing,
// and optional auto-switch across every built-in CLI registered in runtime.BuiltinSpecs().
type Manager struct {
	vaultPath     string
	probeInFlight map[string]*quotaFlight
	quotaObserver func(context.Context, []AccountView)

	// vaultMu serializes read-modify-replace, quota jobs and Close. Read-only
	// routing takes an atomic file snapshot without waiting for a writer.
	// Updates to shared quotas, live IDs and closed hold both locks in that order.
	// Never wait for a profile, provider or vault lock while holding mu.
	vaultMu          sync.Mutex
	providers        providerManager
	mu               sync.Mutex // in-memory state only
	switchMu         sync.Mutex // serializes Switch live-credential handoffs without blocking m.mu
	lifeCtx          context.Context
	lifeCancel       context.CancelFunc
	closed           bool
	bgWG             sync.WaitGroup
	quotas           map[string]AccountQuota
	profileMu        sync.Mutex
	profileBatches   map[string]*profileBatch
	profileLocks     map[string]*sync.Mutex
	onSwitchFns      []func(SwitchEvent)
	liveSyncTTL      time.Duration
	capsCacheTTL     time.Duration
	live             liveSnapshot
	liveProbeFlight  chan struct{} // guarded by vaultMu, only List joins a flight
	capsCachedAt     time.Time
	capsCacheSpecSig string
	capsCache        []AdapterCapability

	drivers      map[string]AccountDriver
	adapterOrder map[string]int

	httpClient           *http.Client
	codexBaseURL         string
	codexTokenURL        string
	claudeBaseURL        string
	claudeTokenURL       string
	kimiBaseURL          string
	moonshotBaseURL      string
	deepseekBaseURL      string
	devinServerURL       string
	grokBaseURL          string
	geminiBaseURL        string
	googleAIUltraBaseURL string
	agyCodeAssistBaseURL string
	codeartsInferHubURL  string
	codeartsOpenGWURL    string
	codexHomeFn          func() string
	claudeDirFn          func() string
	claudeProfilePathFn  func() string
	agyTokenPathFn       func() string
	grokHomeFn           func() string
	devinCredPathFn      func() string
	kimiHomeFn           func() string
	geminiHomeFn         func() string
	dshHomeFn            func() string
	opencodeDBPathFn     func() string
	opencodeAuthPathFn   func() string
	piAgentDirFn         func() string
	copilotHomeFn        func() string
	cursorConfigDirFn    func() string
	qwenHomeFn           func() string
	codebuddyConfigDirFn func() string
	codebuddyAuthPathFn  func() string
	traeHomeFn           func() string
	traeCLIHomeFn        func() string
	codeartsConfigDirFn  func() string
	magpieLoginsPathFn   func() string
	allowKeychain        bool
	devinLiveSwapForTest bool
	keyringReadFn        func(ctx context.Context, service, account string) ([]byte, bool)
	keyringWriteFn       func(ctx context.Context, service, account string, raw []byte) error
	writeVaultFn         func(string, []byte, os.FileMode) error
	removeProfileFn      func(string) error
	runCmdFn             func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error)
}

// DefaultVaultPathForDB returns <dir-of-db>/accounts.json.
func DefaultVaultPathForDB(dbPath string) string {
	if strings.TrimSpace(dbPath) == "" || dbPath == ":memory:" {
		return filepath.Join(os.TempDir(), "clowder-accounts-memory.json")
	}
	abs, err := filepath.Abs(dbPath)
	if err != nil {
		abs = dbPath
	}
	return filepath.Join(filepath.Dir(abs), "accounts.json")
}

func defaultMagpieLoginsPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".config", "magpie", "logins.json")
}

func runCmdDefault(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, []byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	procutil.HideWindow(cmd)
	if dir != "" {
		cmd.Dir = dir
	}
	if env != nil {
		cmd.Env = env
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

func NewManager(vaultPath string) *Manager {
	drivers := map[string]AccountDriver{}
	for _, d := range BuiltinDrivers() {
		drivers[d.ID()] = d
	}
	order := map[string]int{}
	for idx, sp := range clowderruntime.BuiltinSpecs() {
		order[sp.ID] = idx
	}

	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	m := &Manager{
		vaultPath:            vaultPath,
		lifeCtx:              lifeCtx,
		lifeCancel:           lifeCancel,
		quotas:               map[string]AccountQuota{},
		providers:            providerManager{probes: make(map[string]APIProviderKeyProbe)},
		liveSyncTTL:          8 * time.Second,
		capsCacheTTL:         15 * time.Second,
		drivers:              drivers,
		adapterOrder:         order,
		httpClient:           usage.NewQuotaHTTPClient(),
		codexBaseURL:         defaultCodexBaseURL,
		claudeBaseURL:        defaultClaudeBaseURL,
		kimiBaseURL:          defaultKimiBaseURL,
		deepseekBaseURL:      "https://api.deepseek.com",
		grokBaseURL:          clowderruntime.DefaultGrokBaseURL,
		geminiBaseURL:        "https://cloudcode-pa.googleapis.com",
		googleAIUltraBaseURL: clowderruntime.DefaultGoogleAIUltraBaseURL,
		codexHomeFn:          defaultCodexHome,
		claudeDirFn:          defaultClaudeDir,
		agyTokenPathFn:       defaultAgyTokenPath,
		grokHomeFn:           defaultGrokHome,
		devinCredPathFn:      defaultDevinCredPath,
		kimiHomeFn:           defaultKimiHome,
		geminiHomeFn:         defaultGeminiHome,
		dshHomeFn:            defaultDSHHome,
		opencodeAuthPathFn:   defaultOpenCodeAuthPath,
		piAgentDirFn:         defaultPiAgentDir,
		copilotHomeFn:        defaultCopilotHome,
		cursorConfigDirFn:    defaultCursorConfigDir,
		qwenHomeFn:           defaultQwenHome,
		codebuddyConfigDirFn: defaultCodeBuddyConfigDir,
		codebuddyAuthPathFn:  defaultCodeBuddyAuthPath,
		traeHomeFn:           defaultTraeHome,
		traeCLIHomeFn:        defaultTraeCLIHome,
		codeartsConfigDirFn:  defaultCodeArtsConfigDir,
		magpieLoginsPathFn:   defaultMagpieLoginsPath,
		allowKeychain:        !disableHostKeychain && flag.Lookup("test.v") == nil,
		writeVaultFn:         writeFileAtomic,
		removeProfileFn:      procutil.RemoveAll,
		runCmdFn:             runCmdDefault,
	}
	m.claudeProfilePathFn = func() string {
		return defaultClaudeProfilePath(m.claudeDirFn())
	}
	return m
}

func (m *Manager) isClosed() bool {
	m.mu.Lock()
	closed := m.closed
	m.mu.Unlock()
	return closed
}

// Close cancels in-flight background quota probes and waits for them to exit so
// vault files cannot be written after shutdown or handover.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.vaultMu.Lock()
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.vaultMu.Unlock()
	// Provider jobs check closed under their own lock before joining bgWG.
	// Close admission on both paths before waiting for either group.
	m.providers.close()
	if m.lifeCancel != nil {
		m.lifeCancel()
	}
	m.bgWG.Wait()
}

func (m *Manager) backgroundCtx() context.Context {
	if m != nil && m.lifeCtx != nil {
		return m.lifeCtx
	}
	return context.Background()
}

// Driver returns the registered AccountDriver for an adapter ID (built-in or plugin).
func (m *Manager) Driver(adapter string) (AccountDriver, bool) {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if d, ok := m.drivers[id]; ok {
		return d, true
	}
	return lookupPluginDriver(id)
}

func (m *Manager) adapterOrderIndex(adapter string) (int, bool) {
	id := strings.ToLower(strings.TrimSpace(adapter))
	if idx, ok := m.adapterOrder[id]; ok {
		return idx, true
	}
	for idx, sp := range clowderruntime.AllSpecs() {
		if sp.ID == id {
			return idx, true
		}
	}
	return 999, false
}

func specSignature(specs []clowderruntime.AdapterSpec) string {
	var b strings.Builder
	for i, sp := range specs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(sp.ID)
	}
	return b.String()
}

// InvalidateCache clears the short-TTL live host sync and CLI capability caches
// so the next List() or Capabilities() call probes the host immediately.
func (m *Manager) InvalidateCache() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.live.invalidate()
	m.capsCachedAt = time.Time{}
	m.capsCacheSpecSig = ""
	m.capsCache = nil
	m.mu.Unlock()
}

// Capabilities returns the ordered capability catalog for EVERY CLI in runtime.AllSpecs() (built-in + plugin).
func (m *Manager) Capabilities() []AdapterCapability {
	specs := clowderruntime.AllSpecs()
	sig := specSignature(specs)

	m.mu.Lock()
	if m.capsCacheTTL > 0 && !m.capsCachedAt.IsZero() && time.Since(m.capsCachedAt) < m.capsCacheTTL && m.capsCacheSpecSig == sig && len(m.capsCache) == len(specs) {
		out := make([]AdapterCapability, len(m.capsCache))
		copy(out, m.capsCache)
		m.mu.Unlock()
		return out
	}
	m.mu.Unlock()

	installed := make([]bool, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		wg.Add(1)
		go func(idx int, spec clowderruntime.AdapterSpec) {
			defer wg.Done()
			installed[idx] = isHarnessInstalled(spec)
		}(i, sp)
	}
	wg.Wait()

	out := make([]AdapterCapability, 0, len(specs))
	for i, sp := range specs {
		inst := installed[i]
		if d, ok := m.Driver(sp.ID); ok {
			out = append(out, d.Capability(sp, inst))
		} else {
			out = append(out, AdapterCapability{
				ID:                sp.ID,
				Label:             sp.Label,
				Installed:         inst,
				Supported:         false,
				UnsupportedReason: "尚未注册该 CLI 的多账号驱动",
			})
		}
	}

	m.mu.Lock()
	if m.capsCacheTTL > 0 {
		cached := make([]AdapterCapability, len(out))
		copy(cached, out)
		m.capsCache = cached
		m.capsCacheSpecSig = sig
		m.capsCachedAt = time.Now()
	}
	m.mu.Unlock()
	return out
}

// SwitchReason distinguishes why an adapter notification was emitted so listeners
// can refresh auth/quota state without unnecessarily resetting agent sessions.
type SwitchReason string

const (
	SwitchReasonCredentialRefresh SwitchReason = "credential_refresh"
	SwitchReasonActiveSwitch      SwitchReason = "active_switch"
	SwitchReasonProviderChange    SwitchReason = "provider_change"
)

// SwitchEvent describes a credential, active-account, or provider change for one adapter.
// When AccountID is non-empty (only for isolated vault add/remove), listeners should scope
// per-account failure/cooldown clears to that account rather than clearing sibling accounts.
type SwitchEvent struct {
	Adapter   string
	AccountID string
	Reason    SwitchReason
}

func mergeSwitchReason(prev, next SwitchReason) SwitchReason {
	if next == SwitchReasonActiveSwitch || prev == SwitchReasonActiveSwitch {
		return SwitchReasonActiveSwitch
	}
	if next == SwitchReasonProviderChange || prev == SwitchReasonProviderChange {
		return SwitchReasonProviderChange
	}
	return SwitchReasonCredentialRefresh
}

func mergeSwitchEvent(events []SwitchEvent, adapter string, reason SwitchReason) []SwitchEvent {
	return mergeAccountSwitchEvent(events, adapter, "", reason)
}

func mergeAccountSwitchEvent(events []SwitchEvent, adapter, accountID string, reason SwitchReason) []SwitchEvent {
	if adapter == "" {
		return events
	}
	for i := range events {
		if events[i].Adapter == adapter {
			events[i].Reason = mergeSwitchReason(events[i].Reason, reason)
			if events[i].AccountID != accountID {
				events[i].AccountID = ""
			}
			return events
		}
	}
	return append(events, SwitchEvent{Adapter: adapter, AccountID: accountID, Reason: reason})
}

// OnSwitch registers a callback fired whenever an adapter refreshes credentials,
// switches active account, or updates provider configuration.
func (m *Manager) OnSwitch(fn func(SwitchEvent)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if fn != nil {
		m.onSwitchFns = append(m.onSwitchFns, fn)
	}
}

func (m *Manager) notifySwitch(adapter string, reason SwitchReason) {
	m.notifyAccountSwitch(adapter, "", reason)
}

func (m *Manager) notifyAccountSwitch(adapter, accountID string, reason SwitchReason) {
	if adapter == "" {
		return
	}
	ev := SwitchEvent{Adapter: adapter, AccountID: accountID, Reason: reason}
	m.mu.Lock()
	fns := append([]func(SwitchEvent){}, m.onSwitchFns...)
	m.mu.Unlock()
	for _, fn := range fns {
		fn(ev)
	}
}

func (m *Manager) notifySwitchEvents(events []SwitchEvent) {
	for _, ev := range events {
		m.notifyAccountSwitch(ev.Adapter, ev.AccountID, ev.Reason)
	}
}

func (m *Manager) readVault() VaultFile {
	v, _ := m.loadVault()
	return v
}

func (m *Manager) loadVault() (VaultFile, error) {
	v := VaultFile{
		Version:    1,
		AutoSwitch: map[string]bool{},
		Accounts:   []Account{},
	}
	for _, sp := range clowderruntime.AllSpecs() {
		v.AutoSwitch[sp.ID] = false
	}
	raw, err := procutil.ReadFile(m.vaultPath)
	if os.IsNotExist(err) || (err == nil && len(bytes.TrimSpace(raw)) == 0) {
		return v, nil
	}
	if err != nil {
		return v, err
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return VaultFile{Version: 1, AutoSwitch: map[string]bool{}, Accounts: []Account{}}, err
	}
	if v.Version == 0 {
		v.Version = 1
	}
	if v.AutoSwitch == nil {
		v.AutoSwitch = map[string]bool{}
	}
	for _, sp := range clowderruntime.AllSpecs() {
		if _, ok := v.AutoSwitch[sp.ID]; !ok {
			v.AutoSwitch[sp.ID] = false
		}
	}
	return v, nil
}

// Only a serialized read can populate the cache. A stale reader must never
// restore the quota of an account that has since been removed.
func (m *Manager) readVaultLocked() VaultFile {
	v := m.readVault()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, a := range v.Accounts {
		if a.LastQuota != nil {
			if _, exists := m.quotas[a.ID]; !exists {
				qCopy := *a.LastQuota
				qCopy.UpdatedAuth = nil
				m.quotas[a.ID] = qCopy
			}
		}
	}
	return v
}

func marshalJSONIndent(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (m *Manager) writeVaultLocked(v VaultFile) error {
	if m.vaultPath == "" {
		return nil
	}
	out, err := marshalJSONIndent(v)
	if err != nil {
		return err
	}
	if err := m.writeVaultFn(m.vaultPath, out, 0o600); err != nil {
		return err
	}
	m.mu.Lock()
	m.live.invalidate()
	m.mu.Unlock()
	return nil
}

// persistRefreshedAccountAuth writes rotated OAuth credentials back to the vault
// only when the account still matches expectedAuth.
func (m *Manager) persistRefreshedAccountAuth(adp, accID string, expectedAuth, newAuth, newProf json.RawMessage) (latest Account, wrote, updated bool) {
	m.vaultMu.Lock()
	defer m.vaultMu.Unlock()
	v := m.readVaultLocked()
	j := findAccountIndex(v.Accounts, accID, adp)
	if j < 0 || !jsonRawEqual(v.Accounts[j].Auth, expectedAuth) {
		return Account{}, false, false
	}
	if jsonRawEqual(newAuth, v.Accounts[j].Auth) && (len(bytes.TrimSpace(newProf)) == 0 || jsonRawEqual(newProf, v.Accounts[j].Profile)) {
		return Account{}, false, false
	}
	v.Accounts[j].Auth = cloneRaw(newAuth)
	if len(bytes.TrimSpace(newProf)) > 0 {
		v.Accounts[j].Profile = cloneRaw(newProf)
	}
	v.Accounts[j].UpdatedAt = time.Now().UTC()
	wrote = m.writeVaultLocked(v) == nil
	return v.Accounts[j], wrote, true
}

// replaceVaultProviders merges only the provider-owned sections into the latest
// vault file so concurrent account updates are preserved.
func (m *Manager) replaceVaultProviders(providers []APIProvider, seeded bool, applied map[string][]string) error {
	m.vaultMu.Lock()
	defer m.vaultMu.Unlock()
	latest, err := m.loadVault()
	if err != nil {
		return err
	}
	latest.Providers = providers
	latest.ProvidersSeeded = seeded
	latest.ProviderApplied = applied
	return m.writeVaultLocked(latest)
}

func stableAccountID(adapter, user string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(adapter)) + ":" + strings.ToLower(strings.TrimSpace(user))))
	return adapter + "-" + hex.EncodeToString(sum[:6])
}

func timePtrEqual(a, b *time.Time) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return a.Equal(*b)
}

func decodeJSONCanonical(raw []byte) (any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, false
	}
	return v, true
}

func jsonRawEqual(a, b json.RawMessage) bool {
	ta := bytes.TrimSpace(a)
	tb := bytes.TrimSpace(b)
	if len(ta) == 0 && len(tb) == 0 {
		return true
	}
	if bytes.Equal(ta, tb) {
		return true
	}
	va, okA := decodeJSONCanonical(ta)
	vb, okB := decodeJSONCanonical(tb)
	if !okA || !okB {
		return false
	}
	return reflect.DeepEqual(va, vb)
}

func accountsSemanticallyEqual(a, b Account) bool {
	return a.ID == b.ID &&
		a.Adapter == b.Adapter &&
		a.User == b.User &&
		a.Email == b.Email &&
		a.Alias == b.Alias &&
		a.Plan == b.Plan &&
		a.Source == b.Source &&
		a.AuthKind == b.AuthKind &&
		a.InPool == b.InPool &&
		a.Lapsed == b.Lapsed &&
		timePtrEqual(a.Until, b.Until) &&
		jsonRawEqual(a.Auth, b.Auth) &&
		jsonRawEqual(a.Profile, b.Profile)
}

// upsertAccount merges incoming into list. It reports whether the entry mutated and whether
// valid credentials were newly added, rotated, or recovered from a lapsed state.
func upsertAccount(list []Account, incoming Account) ([]Account, Account, bool, bool) {
	now := time.Now().UTC()
	if incoming.ID == "" {
		incoming.ID = stableAccountID(incoming.Adapter, incoming.User)
	}
	if incoming.SeenAt.IsZero() {
		incoming.SeenAt = now
	}
	incoming.UpdatedAt = now
	if incoming.AuthKind == "" {
		incoming.AuthKind = AuthKindOAuth
	}

	for i := range list {
		if list[i].Adapter == incoming.Adapter &&
			(list[i].ID == incoming.ID || strings.EqualFold(list[i].User, incoming.User)) {
			existing := list[i]
			if existing.Alias != "" && (incoming.Alias == "" || incoming.Source == "live") {
				incoming.Alias = existing.Alias
			}
			incoming.ID = existing.ID
			incoming.InPool = existing.InPool
			if incoming.Plan == "" {
				incoming.Plan = existing.Plan
			}
			if incoming.Until == nil {
				incoming.Until = existing.Until
			}
			if incoming.Source == "live" && existing.Source != "" && existing.Source != "live" {
				incoming.Source = existing.Source
			}
			if len(incoming.Auth) == 0 {
				incoming.Auth = existing.Auth
			}
			if len(incoming.Profile) == 0 {
				incoming.Profile = existing.Profile
			}
			if incoming.Email == "" && existing.Email != "" {
				incoming.Email = existing.Email
			}
			if incoming.LastQuota == nil && existing.LastQuota != nil {
				incoming.LastQuota = existing.LastQuota
			}
			// Preserve existing Lapsed status when re-reading identical unchanged host credentials,
			// so expired live credentials are not silently wiped back to healthy on the next sync.
			authUnchanged := jsonRawEqual(existing.Auth, incoming.Auth)
			if authUnchanged && strings.TrimSpace(incoming.Lapsed) == "" && strings.TrimSpace(existing.Lapsed) != "" {
				incoming.Lapsed = existing.Lapsed
			}
			if accountsSemanticallyEqual(existing, incoming) {
				return list, existing, false, false
			}
			validAuth := len(bytes.TrimSpace(incoming.Auth)) > 0 && strings.TrimSpace(incoming.Lapsed) == ""
			credentialChanged := validAuth &&
				(!authUnchanged || strings.TrimSpace(existing.Lapsed) != "")
			list[i] = incoming
			return list, list[i], true, credentialChanged
		}
	}
	list = append(list, incoming)
	return list, incoming, true, len(bytes.TrimSpace(incoming.Auth)) > 0
}

func findAccountIndex(list []Account, query, adapterFilter string) int {
	q := strings.ToLower(strings.TrimSpace(query))
	for i, a := range list {
		if adapterFilter != "" && a.Adapter != adapterFilter {
			continue
		}
		if strings.ToLower(a.ID) == q {
			return i
		}
	}
	for i, a := range list {
		if adapterFilter != "" && a.Adapter != adapterFilter {
			continue
		}
		if strings.ToLower(a.User) == q || strings.ToLower(a.Email) == q || strings.ToLower(a.Alias) == q {
			return i
		}
	}
	return -1
}

// SetHTTPClient overrides the HTTP client used for upstream quota and token probes.
func (m *Manager) SetHTTPClient(client *http.Client) {
	if m != nil && client != nil {
		m.mu.Lock()
		m.httpClient = client
		m.mu.Unlock()
	}
}

func (m *Manager) getHTTPClient() *http.Client {
	m.mu.Lock()
	c := m.httpClient
	m.mu.Unlock()
	return c
}

func (m *Manager) SetQuotaObserver(fn func(context.Context, []AccountView)) {
	m.mu.Lock()
	m.quotaObserver = fn
	m.mu.Unlock()
}

func (m *Manager) getQuotaObserver() func(context.Context, []AccountView) {
	m.mu.Lock()
	fn := m.quotaObserver
	m.mu.Unlock()
	return fn
}

func (m *Manager) quotaFor(id string) AccountQuota {
	m.mu.Lock()
	q := m.quotas[id]
	m.mu.Unlock()
	return q
}

func (m *Manager) lookupQuota(id string) (AccountQuota, bool) {
	m.mu.Lock()
	q, ok := m.quotas[id]
	m.mu.Unlock()
	return q, ok
}

func (m *Manager) setQuota(id string, q AccountQuota) {
	m.mu.Lock()
	m.quotas[id] = q
	m.mu.Unlock()
}

func (m *Manager) setQuotas(updates map[string]AccountQuota) {
	m.mu.Lock()
	for id, q := range updates {
		m.quotas[id] = q
	}
	m.mu.Unlock()
}

func (m *Manager) snapshotAdapterQuotas(adp string, accounts []Account) (liveID string, quotas map[string]AccountQuota, closed bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	liveID = m.live.active[adp]
	quotas = make(map[string]AccountQuota, len(accounts))
	for _, acc := range accounts {
		if q, ok := m.quotas[acc.ID]; ok {
			quotas[acc.ID] = q
		} else if acc.LastQuota != nil {
			quotas[acc.ID] = *acc.LastQuota
		}
	}
	return liveID, quotas, m.closed
}

func (m *Manager) deleteQuota(id string) {
	m.mu.Lock()
	delete(m.quotas, id)
	m.mu.Unlock()
}

func (m *Manager) cloneQuotasLocked() map[string]AccountQuota {
	out := make(map[string]AccountQuota, len(m.quotas))
	for k, v := range m.quotas {
		out[k] = v
	}
	return out
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	return procutil.WriteFileAtomic(path, data, perm)
}
