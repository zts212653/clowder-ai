package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// PluginDriverConfig configures a dynamic AccountDriver contributed by an external CLI plugin.
// Declarative fields cover standard file-backed credential stores & isolated runtime profiles
// with zero custom code; optional hooks override individual steps for proprietary formats.
type PluginDriverConfig struct {
	ID                  string
	AccountKind         string // "account" | "byok"
	AcceptsAPIProviders bool
	CanOAuthAdd         bool
	CanTokenAdd         bool
	TokenLabel          string
	TokenPlaceholder    string
	TokenHint           string
	SupportsQuota       bool
	SupportsAutoSwitch  bool
	ManualAddHint       string

	ResolveConfigDir   func() string
	ConfigDirEnv       string
	CredentialFile     string
	TokenEnv           string
	TokenJSONField     string
	StripEnv           []string
	SymlinkHostItems   []string
	IsolateDefaultHome bool

	// Optional language-agnostic plugin hook overrides.
	ReadLiveHook             func(ctx context.Context, configDir string) (live []Account, activeID string, handled bool)
	WriteLiveHook            func(ctx context.Context, configDir string, acc Account) (handled bool, err error)
	ParseAccountHook         func(ctx context.Context, raw []byte, alias string) (Account, bool, error)
	PrepareIsolatedLoginHook func(ctx context.Context, configDir, tempDir string) (extraEnv map[string]string, stripEnv []string, handled bool, err error)
	ImportIsolatedLoginHook  func(ctx context.Context, configDir, tempDir, alias string) (Account, bool, error)
	PrepareRuntimeHook       func(ctx context.Context, configDir string, acc Account, profileDir string, concurrent bool) (extraEnv map[string]string, stripEnv []string, watchFile string, handled bool, err error)
	ProbeQuotaHook           func(ctx context.Context, acc Account, isActive bool, now time.Time) (q AccountQuota, markLapsed bool, handled bool)
}

// PluginProviderSyncer bridges a BYOK external plugin into the shared API Providers sync pipeline.
type PluginProviderSyncer struct {
	ConfigHint                string
	Sync                      func(providers []APIProvider, prevOwned []string) (nextOwned []string, err error)
	PrepareProviderKeyRuntime func(prov APIProvider, key APIProviderKey, profileDir string) (extraEnv map[string]string, stripEnv []string, err error)
}

var (
	pluginDriversMu         sync.RWMutex
	pluginDrivers           = map[string]AccountDriver{}
	pluginProviderSyncersMu sync.RWMutex
	pluginProviderSyncers   = map[string]PluginProviderSyncer{}
)

// RegisterPluginDrivers replaces externally registered plugin AccountDrivers.
// Built-in drivers cannot be shadowed.
func RegisterPluginDrivers(drivers []AccountDriver) {
	builtins := map[string]bool{}
	for _, d := range BuiltinDrivers() {
		builtins[strings.ToLower(strings.TrimSpace(d.ID()))] = true
	}
	next := make(map[string]AccountDriver, len(drivers))
	for _, d := range drivers {
		if d == nil {
			continue
		}
		id := strings.ToLower(strings.TrimSpace(d.ID()))
		if id == "" || builtins[id] {
			continue
		}
		next[id] = d
	}
	pluginDriversMu.Lock()
	pluginDrivers = next
	pluginDriversMu.Unlock()
}

func lookupPluginDriver(adapter string) (AccountDriver, bool) {
	pluginDriversMu.RLock()
	defer pluginDriversMu.RUnlock()
	d, ok := pluginDrivers[strings.ToLower(strings.TrimSpace(adapter))]
	return d, ok
}

// RegisterPluginProviderSyncers replaces externally registered BYOK API provider syncers.
// Built-in syncers cannot be shadowed.
func RegisterPluginProviderSyncers(syncers map[string]PluginProviderSyncer) {
	builtins := builtinProviderTargetSyncers()
	next := make(map[string]PluginProviderSyncer, len(syncers))
	for rawID, s := range syncers {
		id := strings.ToLower(strings.TrimSpace(rawID))
		if id == "" || s.Sync == nil {
			continue
		}
		if _, isBuiltin := builtins[id]; isBuiltin {
			continue
		}
		next[id] = s
	}
	pluginProviderSyncersMu.Lock()
	pluginProviderSyncers = next
	pluginProviderSyncersMu.Unlock()
}

func snapshotPluginProviderSyncers() map[string]PluginProviderSyncer {
	pluginProviderSyncersMu.RLock()
	defer pluginProviderSyncersMu.RUnlock()
	if len(pluginProviderSyncers) == 0 {
		return nil
	}
	out := make(map[string]PluginProviderSyncer, len(pluginProviderSyncers))
	for k, v := range pluginProviderSyncers {
		out[k] = v
	}
	return out
}

// StablePluginAccountID derives a deterministic vault account ID for a plugin adapter + user key.
func StablePluginAccountID(adapter, user string) string {
	return stableAccountID(adapter, user)
}

// ShortContentHash returns a compact stable hash string for anonymous credential identities.
func ShortContentHash(raw []byte) string {
	return shortHash(raw)
}

// NewPluginDriver constructs an AccountDriver backed by declarative manifest config + optional hooks.
func NewPluginDriver(cfg PluginDriverConfig) AccountDriver {
	cfg.ID = strings.ToLower(strings.TrimSpace(cfg.ID))
	if cfg.AccountKind == "" {
		cfg.AccountKind = "account"
	}
	return &pluginAccountDriver{cfg: cfg}
}

type pluginAccountDriver struct {
	cfg PluginDriverConfig
}

func (d *pluginAccountDriver) ID() string               { return d.cfg.ID }
func (d *pluginAccountDriver) IsolateDefaultHome() bool { return d.cfg.IsolateDefaultHome }

func (d *pluginAccountDriver) configDir() string {
	if d.cfg.ResolveConfigDir != nil {
		return strings.TrimSpace(d.cfg.ResolveConfigDir())
	}
	return ""
}

func (d *pluginAccountDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                  spec.ID,
		Source:              spec.Source,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         d.cfg.AccountKind,
		AcceptsAPIProviders: d.cfg.AcceptsAPIProviders,
		CanOAuthAdd:         d.cfg.CanOAuthAdd && len(methods) > 0,
		LoginMethods:        methods,
		CanTokenAdd:         d.cfg.CanTokenAdd,
		TokenLabel:          d.cfg.TokenLabel,
		TokenPlaceholder:    d.cfg.TokenPlaceholder,
		TokenHint:           d.cfg.TokenHint,
		SupportsQuota:       d.cfg.SupportsQuota,
		SupportsAutoSwitch:  d.cfg.SupportsAutoSwitch,
		ManualAddHint:       d.cfg.ManualAddHint,
	}
}

func (d *pluginAccountDriver) ReadLive(ctx context.Context, _ *Manager) ([]Account, string) {
	dir := d.configDir()
	if d.cfg.ReadLiveHook != nil {
		if live, activeID, handled := d.cfg.ReadLiveHook(ctx, dir); handled {
			for i := range live {
				live[i].Adapter = d.cfg.ID
				if live[i].ID == "" && live[i].User != "" {
					live[i].ID = stableAccountID(d.cfg.ID, live[i].User)
				}
			}
			return live, activeID
		}
	}
	if dir == "" || strings.TrimSpace(d.cfg.CredentialFile) == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(d.cfg.CredentialFile)))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	acc, err := d.parseRawCredential(ctx, bytes.TrimSpace(raw), "")
	if err != nil {
		return nil, ""
	}
	return []Account{acc}, acc.ID
}

func (d *pluginAccountDriver) WriteLive(ctx context.Context, _ *Manager, acc Account) error {
	dir := d.configDir()
	if d.cfg.WriteLiveHook != nil {
		if handled, err := d.cfg.WriteLiveHook(ctx, dir, acc); handled {
			return err
		}
	}
	if dir == "" {
		return fmt.Errorf("未找到 %s 配置目录", d.cfg.ID)
	}
	if strings.TrimSpace(d.cfg.CredentialFile) == "" {
		return fmt.Errorf("%s 暂不支持写回本地凭证文件", d.cfg.ID)
	}
	raw := bytes.TrimSpace(acc.Auth)
	if len(raw) == 0 {
		return fmt.Errorf("缺少 %s 凭证", d.cfg.ID)
	}
	target := filepath.Join(dir, filepath.FromSlash(d.cfg.CredentialFile))
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(target, append(raw, '\n'), 0o600)
}

func (d *pluginAccountDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	if !d.cfg.CanOAuthAdd || (d.cfg.PrepareIsolatedLoginHook == nil && strings.TrimSpace(d.cfg.ConfigDirEnv) == "") {
		return "", nil, nil, fmt.Errorf("%s 暂不支持隔离登录", d.cfg.ID)
	}
	dir, err := os.MkdirTemp("", "clowder-plugin-login-"+d.cfg.ID+"-*")
	if err != nil {
		return "", nil, nil, err
	}
	if d.cfg.PrepareIsolatedLoginHook != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		extraEnv, stripEnv, handled, herr := d.cfg.PrepareIsolatedLoginHook(ctx, d.configDir(), dir)
		if handled {
			if herr != nil {
				_ = procutil.RemoveAll(dir)
				return "", nil, nil, herr
			}
			return dir, extraEnv, stripEnv, nil
		}
		if strings.TrimSpace(d.cfg.ConfigDirEnv) == "" {
			_ = procutil.RemoveAll(dir)
			return "", nil, nil, fmt.Errorf("%s 暂不支持隔离登录", d.cfg.ID)
		}
	}
	return dir, map[string]string{d.cfg.ConfigDirEnv: dir}, append([]string(nil), d.cfg.StripEnv...), nil
}

func (d *pluginAccountDriver) ImportFromIsolatedDir(ctx context.Context, _ *Manager, dir, alias string) (Account, error) {
	if d.cfg.ImportIsolatedLoginHook != nil {
		acc, handled, err := d.cfg.ImportIsolatedLoginHook(ctx, d.configDir(), dir, alias)
		if handled {
			if err != nil {
				return Account{}, err
			}
			return d.normalizeHookAccount(acc, nil, alias), nil
		}
	}
	if strings.TrimSpace(d.cfg.CredentialFile) == "" {
		return Account{}, fmt.Errorf("%s 未配置凭证文件，无法导入隔离登录结果", d.cfg.ID)
	}
	raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(d.cfg.CredentialFile)))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return Account{}, fmt.Errorf("未检测到 %s 登录凭证", d.cfg.ID)
	}
	return d.parseRawCredential(ctx, bytes.TrimSpace(raw), alias)
}

func (d *pluginAccountDriver) normalizeHookAccount(acc Account, fallbackRaw []byte, alias string) Account {
	acc.Adapter = d.cfg.ID
	if len(bytes.TrimSpace(acc.Auth)) == 0 && len(fallbackRaw) > 0 {
		acc.Auth = json.RawMessage(append([]byte(nil), fallbackRaw...))
	}
	if acc.User == "" {
		seed := acc.Auth
		if len(seed) == 0 {
			seed = fallbackRaw
		}
		acc.User = d.cfg.ID + "-" + shortHash(seed)
	}
	if acc.ID == "" {
		acc.ID = stableAccountID(d.cfg.ID, acc.User)
	}
	if strings.TrimSpace(alias) != "" {
		acc.Alias = strings.TrimSpace(alias)
	} else if acc.Alias == "" {
		acc.Alias = acc.User
	}
	acc.InPool = true
	acc.UpdatedAt = time.Now().UTC()
	return acc
}

func (d *pluginAccountDriver) AddToken(ctx context.Context, _ *Manager, token, alias string) (Account, error) {
	if !d.cfg.CanTokenAdd {
		return Account{}, fmt.Errorf("%s 暂不支持手动添加凭证", d.cfg.ID)
	}
	raw := bytes.TrimSpace([]byte(token))
	if len(raw) == 0 {
		return Account{}, errors.New("凭证内容不能为空")
	}
	return d.parseRawCredential(ctx, raw, alias)
}

func (d *pluginAccountDriver) parseRawCredential(ctx context.Context, raw []byte, alias string) (Account, error) {
	if d.cfg.ParseAccountHook != nil {
		acc, handled, err := d.cfg.ParseAccountHook(ctx, raw, alias)
		if handled {
			if err != nil {
				return Account{}, err
			}
			return d.normalizeHookAccount(acc, raw, alias), nil
		}
	}

	// Declarative fallback: accept JSON object or plain token (wrapped via TokenJSONField when configured).
	var authRaw json.RawMessage
	user := ""
	if json.Valid(raw) {
		authRaw = json.RawMessage(append([]byte(nil), raw...))
		var obj map[string]any
		if json.Unmarshal(raw, &obj) == nil {
			for _, k := range []string{"email", "username", "user", "account", "accountId", "w3Username", "id", "name"} {
				if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
					user = strings.TrimSpace(v)
					break
				}
			}
		}
	} else if d.cfg.TokenJSONField != "" {
		b, err := json.Marshal(map[string]string{d.cfg.TokenJSONField: string(raw)})
		if err != nil {
			return Account{}, err
		}
		authRaw = b
	} else {
		b, err := json.Marshal(map[string]string{"token": string(raw)})
		if err != nil {
			return Account{}, err
		}
		authRaw = b
	}
	if user == "" {
		user = d.cfg.ID + "-" + shortHash(authRaw)
	}
	displayAlias := strings.TrimSpace(alias)
	if displayAlias == "" {
		displayAlias = user
	}
	return Account{
		ID:        stableAccountID(d.cfg.ID, user),
		Adapter:   d.cfg.ID,
		User:      user,
		Alias:     displayAlias,
		InPool:    true,
		Auth:      authRaw,
		UpdatedAt: time.Now().UTC(),
	}, nil
}

func (d *pluginAccountDriver) ImportMagpieEntry(_ magpieSavedLogin) (Account, bool) {
	return Account{}, false
}

func (d *pluginAccountDriver) ProbeQuota(ctx context.Context, _ *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	readAt := now
	if d.cfg.ProbeQuotaHook != nil {
		if q, lapsed, handled := d.cfg.ProbeQuotaHook(ctx, acc, isActive, now); handled {
			if q.ReadAt == nil {
				q.ReadAt = &readAt
			}
			return q, lapsed
		}
	}
	return AccountQuota{
		Plan:   acc.Plan,
		ReadAt: &readAt,
	}, false
}

func (d *pluginAccountDriver) prepareProfileDir(profileDir string) error {
	if strings.TrimSpace(profileDir) == "" {
		return nil
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return err
	}
	if hostDir := d.configDir(); hostDir != "" && len(d.cfg.SymlinkHostItems) > 0 {
		symlinkHostItems(hostDir, profileDir, d.cfg.SymlinkHostItems...)
	}
	return nil
}

func (d *pluginAccountDriver) makeWatchSyncBack(watchFile string, origAuth json.RawMessage) func(context.Context) (json.RawMessage, json.RawMessage, bool) {
	watchFile = strings.TrimSpace(watchFile)
	if watchFile == "" {
		return nil
	}
	orig := cloneRaw(origAuth)
	return func(ctx context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readFileTrimmed(watchFile)
		if !ok {
			return nil, nil, false
		}
		if d.cfg.ParseAccountHook != nil {
			parsed, err := d.parseRawCredential(ctx, latest, "")
			if err != nil || len(bytes.TrimSpace(parsed.Auth)) == 0 {
				return nil, nil, false
			}
			latest = bytes.TrimSpace(parsed.Auth)
		}
		if jsonRawEqual(latest, orig) {
			return nil, nil, false
		}
		return latest, nil, true
	}
}

func (d *pluginAccountDriver) PrepareDefaultRuntime(ctx context.Context, m *Manager, profileDir string) (
	map[string]string, []string, error,
) {
	if err := d.prepareProfileDir(profileDir); err != nil {
		return nil, nil, err
	}
	concurrent := m != nil && m.isProfileTurnConcurrent(profileDir)
	if d.cfg.PrepareRuntimeHook != nil {
		env, strip, _, handled, err := d.cfg.PrepareRuntimeHook(ctx, d.configDir(), Account{Adapter: d.cfg.ID}, profileDir, concurrent)
		if handled {
			return env, strip, err
		}
	}
	if strings.TrimSpace(d.cfg.ConfigDirEnv) == "" {
		return nil, nil, fmt.Errorf("%s 暂不支持默认隔离环境", d.cfg.ID)
	}
	if hostDir := d.configDir(); hostDir != "" && strings.TrimSpace(d.cfg.CredentialFile) != "" {
		src := filepath.Join(hostDir, filepath.FromSlash(d.cfg.CredentialFile))
		if raw, err := os.ReadFile(src); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			credPath := filepath.Join(profileDir, filepath.FromSlash(d.cfg.CredentialFile))
			if mkErr := os.MkdirAll(filepath.Dir(credPath), 0o700); mkErr != nil {
				return nil, nil, mkErr
			}
			if wErr := writeProfileAuth(m, profileDir, credPath, raw); wErr != nil {
				return nil, nil, wErr
			}
		}
	}
	return map[string]string{d.cfg.ConfigDirEnv: profileDir}, nil, nil
}

func (d *pluginAccountDriver) PrepareRuntime(ctx context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, fmt.Errorf("缺少 %s 凭证", d.cfg.ID)
	}
	concurrent := m != nil && m.isProfileTurnConcurrent(profileDir)
	if d.cfg.PrepareRuntimeHook != nil {
		if err := d.prepareProfileDir(profileDir); err != nil {
			return nil, nil, nil, err
		}
		env, strip, watchFile, handled, err := d.cfg.PrepareRuntimeHook(ctx, d.configDir(), acc, profileDir, concurrent)
		if handled {
			if err != nil {
				return nil, nil, nil, err
			}
			return env, strip, d.makeWatchSyncBack(watchFile, rawAuth), nil
		}
	}

	// Token-only JSON payload shortcut (e.g. {"xAuthToken": "..."} -> X_AUTH_TOKEN env).
	if d.cfg.TokenEnv != "" && d.cfg.TokenJSONField != "" {
		var obj map[string]any
		if json.Unmarshal(rawAuth, &obj) == nil {
			if tok, ok := obj[d.cfg.TokenJSONField].(string); ok && strings.TrimSpace(tok) != "" && len(obj) == 1 {
				env := map[string]string{d.cfg.TokenEnv: strings.TrimSpace(tok)}
				if d.cfg.IsolateDefaultHome && strings.TrimSpace(d.cfg.ConfigDirEnv) != "" && strings.TrimSpace(profileDir) != "" {
					if err := d.prepareProfileDir(profileDir); err != nil {
						return nil, nil, nil, err
					}
					env[d.cfg.ConfigDirEnv] = profileDir
				}
				return env, nil, nil, nil
			}
		}
	}

	if strings.TrimSpace(d.cfg.ConfigDirEnv) == "" || strings.TrimSpace(d.cfg.CredentialFile) == "" {
		return nil, nil, nil, fmt.Errorf("%s 暂不支持成员独立隔离凭证", d.cfg.ID)
	}
	if err := d.prepareProfileDir(profileDir); err != nil {
		return nil, nil, nil, err
	}
	credPath := filepath.Join(profileDir, filepath.FromSlash(d.cfg.CredentialFile))
	if err := os.MkdirAll(filepath.Dir(credPath), 0o700); err != nil {
		return nil, nil, nil, err
	}
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	return map[string]string{d.cfg.ConfigDirEnv: profileDir},
		append([]string(nil), d.cfg.StripEnv...),
		d.makeWatchSyncBack(credPath, rawAuth),
		nil
}
