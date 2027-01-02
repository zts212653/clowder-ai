package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	devinLiveSwapMarker = ".live-swap"
	devinLiveBackupFile = ".live-backup.toml"
)

type devinDriver struct{}

type devinStoredAuth struct {
	CredentialsTOML string `json:"credentialsToml"`
	Email           string `json:"email,omitempty"`
	Tier            string `json:"tier,omitempty"`
}

func (devinDriver) ID() string { return AdapterDevin }

func (devinDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	return platformAccountCapability(spec, installed)
}

func wrapDevinCredentialsTOML(raw []byte, hintEmail, hintTier string) (Account, bool) {
	txt := strings.TrimSpace(string(raw))
	if txt == "" {
		return Account{}, false
	}
	email := strings.TrimSpace(hintEmail)
	if email == "" {
		email = clowderruntime.ParseDevinCredentialsTOML(raw).Email
	}
	user := email
	if user == "" {
		user = "devin-" + shortHash([]byte(txt))
	}
	blob, _ := json.Marshal(devinStoredAuth{CredentialsTOML: txt + "\n", Email: email, Tier: hintTier})
	return Account{
		ID:       stableAccountID(AdapterDevin, user),
		Adapter:  AdapterDevin,
		User:     user,
		Email:    emailIfContainsAt(email),
		Plan:     strings.TrimSpace(hintTier),
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     blob,
	}, true
}

func (devinDriver) ReadLive(_ context.Context, m *Manager) ([]Account, string) {
	p := m.devinCredPathFn()
	if p == "" {
		return nil, ""
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	acc, ok := wrapDevinCredentialsTOML(raw, "", "")
	if !ok {
		return nil, ""
	}
	acc.Source = "live"
	return []Account{acc}, acc.ID
}

func (devinDriver) WriteLive(_ context.Context, m *Manager, acc Account) error {
	p := m.devinCredPathFn()
	if p == "" {
		return errors.New("未找到 Devin 凭证路径")
	}
	var stored devinStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.CredentialsTOML) == "" {
		return errors.New("无效的 Devin 凭证数据")
	}
	return writeFileAtomic(p, []byte(stored.CredentialsTOML), 0o600)
}

func cleanupDevinLiveSwap(m *Manager, dir string) error {
	marker := filepath.Join(dir, devinLiveSwapMarker)
	state, err := os.ReadFile(marker)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if m == nil || m.devinCredPathFn == nil {
		return errors.New("missing Devin credential path")
	}
	path := m.devinCredPathFn()
	switch strings.TrimSpace(string(state)) {
	case "existed":
		backup, err := os.ReadFile(filepath.Join(dir, devinLiveBackupFile))
		if err != nil {
			return fmt.Errorf("read Devin backup: %w", err)
		}
		if err := writeFileAtomic(path, backup, 0o600); err != nil {
			return fmt.Errorf("restore Devin credentials: %w", err)
		}
	case "absent":
		if err := procutil.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	default:
		return errors.New("invalid Devin backup marker")
	}
	return procutil.Remove(marker)
}

func (devinDriver) PrepareIsolatedLogin(m *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-devin-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	// Windows Devin CLI resolves credentials.toml via SHGetKnownFolderPath(FOLDERID_RoamingAppData),
	// ignoring APPDATA/XDG_DATA_HOME. Back up the live file so adding an account never overwrites it.
	if m != nil && m.usesDevinLiveSwap() && m.devinCredPathFn != nil {
		if credPath := m.devinCredPathFn(); credPath != "" {
			raw, readErr := os.ReadFile(credPath)
			switch {
			case readErr == nil:
				if err := writeFileAtomic(filepath.Join(dir, devinLiveBackupFile), raw, 0o600); err != nil {
					_ = procutil.RemoveAll(dir)
					return "", nil, nil, err
				}
				if err := writeFileAtomic(filepath.Join(dir, devinLiveSwapMarker), []byte("existed"), 0o600); err != nil {
					_ = procutil.RemoveAll(dir)
					return "", nil, nil, err
				}
			case os.IsNotExist(readErr):
				if err := writeFileAtomic(filepath.Join(dir, devinLiveSwapMarker), []byte("absent"), 0o600); err != nil {
					_ = procutil.RemoveAll(dir)
					return "", nil, nil, err
				}
			default:
				_ = procutil.RemoveAll(dir)
				return "", nil, nil, fmt.Errorf("备份现有 Devin 凭证失败: %w", readErr)
			}
		}
	}
	return dir, map[string]string{"XDG_DATA_HOME": dir, "APPDATA": dir}, nil, nil
}

func (devinDriver) ImportFromIsolatedDir(_ context.Context, m *Manager, dir, alias string) (Account, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "devin", "credentials.toml"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		markerPath := filepath.Join(dir, devinLiveSwapMarker)
		stateBytes, markerErr := os.ReadFile(markerPath)
		if markerErr != nil || m == nil || m.devinCredPathFn == nil {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		credPath := m.devinCredPathFn()
		if credPath == "" {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		raw, err = os.ReadFile(credPath)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			return Account{}, errors.New("未检测到 Devin 登录凭证")
		}
		acc, ok := wrapDevinCredentialsTOML(raw, "", "")
		if !ok {
			return Account{}, errors.New("无法解析 Devin 凭证")
		}
		// Restore the previously active live file BEFORE returning to saveImportedAccount
		// (so syncLiveLocked still sees the original active account).
		if strings.TrimSpace(string(stateBytes)) == "absent" {
			// The first successful login becomes the active account.
			if err := procutil.Remove(markerPath); err != nil {
				return Account{}, err
			}
		} else if err := cleanupDevinLiveSwap(m, dir); err != nil {
			return Account{}, err
		}
		acc.Alias = strings.TrimSpace(alias)
		acc.Source = "oauth"
		return acc, nil
	}
	acc, ok := wrapDevinCredentialsTOML(raw, "", "")
	if !ok {
		return Account{}, errors.New("无法解析 Devin 凭证")
	}
	acc.Alias = strings.TrimSpace(alias)
	acc.Source = "oauth"
	return acc, nil
}

func (devinDriver) AddToken(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Devin 请使用浏览器登录添加账号")
}

func (devinDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterDevin && e.Agent != "plugin:devin" {
		return Account{}, false
	}
	var stored devinStoredAuth
	if json.Unmarshal(e.Auth, &stored) == nil && strings.TrimSpace(stored.CredentialsTOML) != "" {
		acc, ok := wrapDevinCredentialsTOML([]byte(stored.CredentialsTOML), firstNonEmptyStr(stored.Email, e.User), firstNonEmptyStr(stored.Tier, e.Plan))
		if ok {
			acc.Source = "magpie"
			return acc, true
		}
	}
	return Account{}, false
}

func (devinDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	var stored devinStoredAuth
	_ = json.Unmarshal(acc.Auth, &stored)
	credRaw := []byte(stored.CredentialsTOML)
	if isActive && m.devinCredPathFn != nil {
		if p := m.devinCredPathFn(); p != "" {
			if raw, err := os.ReadFile(p); err == nil && len(bytes.TrimSpace(raw)) > 0 {
				credRaw = raw
			}
		}
	}
	if len(bytes.TrimSpace(credRaw)) > 0 {
		cred := clowderruntime.ParseDevinCredentialsTOML(credRaw)
		if cred.HasWindsurfKey || m.devinServerURL != "" {
			st, status, fetchErr := clowderruntime.FetchDevinUserStatus(ctx, m.getHTTPClient(), cred, m.devinServerURL)
			if fetchErr == nil {
				ws := make([]QuotaWindow, 0, len(st.Windows))
				for _, w := range st.Windows {
					ws = append(ws, QuotaWindow{
						Name:        w.Name,
						UsedPercent: w.UsedPercent,
						SpanSeconds: w.SpanSeconds,
						ResetsAt:    w.ResetsAt,
						Display:     w.Display,
					})
				}
				return AccountQuota{
					Plan:    st.Plan,
					Email:   strings.TrimSpace(st.Account),
					Until:   st.Until,
					Held:    st.LimitReached,
					Windows: ws,
					ReadAt:  &now,
				}, false
			}
			if status == http.StatusUnauthorized || status == http.StatusForbidden {
				return AccountQuota{Error: "登录态已失效，请重新登录", ReadAt: &now}, true
			}
		}
	}
	return probeDevinStatusCLI(ctx, m, stored, isActive, now)
}

func probeDevinStatusCLI(ctx context.Context, m *Manager, stored devinStoredAuth, isActive bool, now time.Time) (AccountQuota, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("devin")
	// Windows Devin ignores XDG_DATA_HOME and APPDATA. Only the per-account
	// API above is safe there for inactive accounts.
	if !ok || (!isActive && m.usesDevinLiveSwap()) {
		return AccountQuota{Windows: []QuotaWindow{{Name: "状态", Display: "凭证已保存"}}, ReadAt: &now}, false
	}
	var env []string
	if !isActive {
		if strings.TrimSpace(stored.CredentialsTOML) == "" {
			return AccountQuota{Error: "凭证无效", ReadAt: &now}, true
		}
		tmp, err := os.MkdirTemp("", "clowder-devin-probe-*")
		if err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		defer procutil.RemoveAll(tmp)
		if err := writeFileAtomic(filepath.Join(tmp, "devin", "credentials.toml"), []byte(stored.CredentialsTOML), 0600); err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		env = clowderruntime.ApplyExtraEnv(os.Environ(), map[string]string{"XDG_DATA_HOME": tmp, "APPDATA": tmp})
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stdout, stderr, _ := m.runCmdFn(tctx, "", procutil.WithNonInteractiveProbeEnv(env), bin, "auth", "status")
	txt := strings.TrimSpace(string(stdout) + "\n" + string(stderr))
	lower := strings.ToLower(txt)
	for _, bad := range []string{"not logged in", "invalid token", "authentication required"} {
		if strings.Contains(lower, bad) {
			return AccountQuota{Error: "登录态已失效，请重新登录", ReadAt: &now}, true
		}
	}
	var tier string
	for _, ln := range strings.Split(txt, "\n") {
		k, v, has := strings.Cut(strings.TrimSpace(ln), ":")
		if has && (strings.EqualFold(strings.TrimSpace(k), "tier") || strings.EqualFold(strings.TrimSpace(k), "plan")) {
			tier = strings.TrimSpace(v)
		}
	}
	disp := "订阅生效中"
	if tier != "" {
		disp = tier
	}
	return AccountQuota{
		Plan:    tier,
		Windows: []QuotaWindow{{Name: "账户状态", Display: disp}},
		ReadAt:  &now,
	}, false
}

func (devinDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	var stored devinStoredAuth
	if err := json.Unmarshal(acc.Auth, &stored); err != nil || strings.TrimSpace(stored.CredentialsTOML) == "" {
		return nil, nil, nil, errors.New("无效的 Devin 凭证数据")
	}
	devinDir := filepath.Join(profileDir, "devin")
	if err := os.MkdirAll(devinDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	credPath := filepath.Join(devinDir, "credentials.toml")
	if err := writeProfileAuth(m, profileDir, credPath, []byte(stored.CredentialsTOML)); err != nil {
		return nil, nil, nil, err
	}

	origTOML := strings.TrimSpace(stored.CredentialsTOML)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		raw, ok := readFileTrimmed(credPath)
		if !ok || string(raw) == origTOML {
			return nil, nil, false
		}
		updated, err := json.Marshal(devinStoredAuth{CredentialsTOML: string(raw) + "\n"})
		if err != nil {
			return nil, nil, false
		}
		return updated, nil, true
	}

	env := map[string]string{"XDG_DATA_HOME": profileDir}
	if runtime.GOOS == "windows" {
		env["APPDATA"] = profileDir
	}
	return env, nil, syncBack, nil
}
