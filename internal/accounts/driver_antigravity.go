package accounts

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	agyKeyringService             = "gemini"
	agyUnifiedAccount             = "antigravity-unified"
	agyLegacyAccount              = "antigravity"
	agyForceFileTokenStorageEnv   = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
	agyUnifiedTokenFileName       = "antigravity-oauth-token-unified"
	agyUnifiedSessionFlagFileName = "antigravity-oauth-token-unified-session"
	agyLegacyTokenFileName        = "antigravity-oauth-token"
)

type antigravityDriver struct{}

func (antigravityDriver) ID() string { return AdapterAntigravity }

func (antigravityDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		CanTokenAdd:        false,
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

func decodeGoKeyringValue(raw string) []byte {
	return clowderruntime.DecodeGoKeyringValue(raw)
}

func parseAgyTokenJSON(raw []byte) (email string, ok bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return "", false
	}
	var doc struct {
		Email string `json:"id_token_email"`
		Token *struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
		} `json:"token"`
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return "", false
	}
	hasTok := (doc.Token != nil && (doc.Token.AccessToken != "" || doc.Token.RefreshToken != "")) ||
		doc.AccessToken != "" || doc.RefreshToken != ""
	if !hasTok {
		return "", false
	}
	email = strings.TrimSpace(doc.Email)
	if email == "" {
		email = "antigravity-" + shortHash(raw)
	}
	return email, true
}

// agyIsolatedHomeEnv returns an isolated HOME/USERPROFILE environment that forces agy CLI
// to use file-based token storage inside dir instead of touching the host OS keyring.
func agyIsolatedHomeEnv(dir string) map[string]string {
	return isolatedHomeEnv(dir, map[string]string{
		agyForceFileTokenStorageEnv: "1",
	})
}

// readAgyTokenFileInDir reads an Antigravity OAuth token file from cliDir, preferring
// the unified file name when present and falling back to the legacy file name.
func readAgyTokenFileInDir(cliDir string) ([]byte, bool) {
	if strings.TrimSpace(cliDir) == "" {
		return nil, false
	}
	for _, name := range []string{agyUnifiedTokenFileName, agyLegacyTokenFileName} {
		p := filepath.Join(cliDir, name)
		if b, err := os.ReadFile(p); err == nil && len(bytes.TrimSpace(b)) > 0 {
			return bytes.TrimSpace(b), true
		}
	}
	return nil, false
}

func agyTokenHasUnifiedFlag(raw []byte) bool {
	var doc struct {
		Unified bool `json:"unified"`
	}
	return json.Unmarshal(bytes.TrimSpace(raw), &doc) == nil && doc.Unified
}

// writeAgyTokenFilesInDir materializes file-based Antigravity credentials inside cliDir
// matching agy CLI's AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 storage contract:
//   - unified payloads ("unified": true): write antigravity-oauth-token-unified and ensure
//     antigravity-oauth-token-unified-session exists (in that order), removing legacy token if !concurrent.
//   - legacy payloads: write antigravity-oauth-token and remove unified-session BEFORE unified token
//     if !concurrent, so agy never observes an orphaned unified-session marker without its token file.
func writeAgyTokenFilesInDir(cliDir string, raw []byte, concurrent bool) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("缺少 Antigravity 凭证")
	}
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return err
	}
	data := append(cloneRaw(trimmed), '\n')
	unifiedPath := filepath.Join(cliDir, agyUnifiedTokenFileName)
	unifiedFlagPath := filepath.Join(cliDir, agyUnifiedSessionFlagFileName)
	legacyPath := filepath.Join(cliDir, agyLegacyTokenFileName)

	writeIfAllowed := func(path string) error {
		if concurrent {
			if existing, ok := readFileTrimmed(path); ok && len(existing) > 0 {
				return nil
			}
		}
		return writeFileAtomic(path, data, 0o600)
	}

	if agyTokenHasUnifiedFlag(trimmed) {
		if err := writeIfAllowed(unifiedPath); err != nil {
			return err
		}
		if _, err := os.Stat(unifiedFlagPath); err != nil {
			if err := writeFileAtomic(unifiedFlagPath, nil, 0o600); err != nil {
				return err
			}
		}
		if !concurrent {
			_ = procutil.Remove(legacyPath)
		}
		return nil
	}

	if err := writeIfAllowed(legacyPath); err != nil {
		return err
	}
	if !concurrent {
		_ = procutil.Remove(unifiedFlagPath)
		_ = procutil.Remove(unifiedPath)
	}
	return nil
}

func agyUnifiedSessionMarkerExists(m *Manager) bool {
	if p := m.agyTokenPathFn(); p != "" {
		// Default path: ~/.gemini/antigravity-cli/antigravity-oauth-token -> ~/.gemini/antigravity-unified-session
		geminiDir := filepath.Dir(filepath.Dir(p))
		_, err := os.Stat(filepath.Join(geminiDir, "antigravity-unified-session"))
		return err == nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		_, err := os.Stat(filepath.Join(home, ".gemini", "antigravity-unified-session"))
		return err == nil
	}
	return false
}

func (antigravityDriver) readLiveRaw(ctx context.Context, m *Manager) ([]byte, string, bool) {
	// Follow Antigravity's official ChainedAuth priority:
	// 1) OS Keyring unified entry (gemini / antigravity-unified)
	// 2) OS Keyring legacy entry  (gemini / antigravity)
	// 3) Plaintext fallback file  (~/.gemini/antigravity-cli/antigravity-oauth-token)
	tryCandidate := func(candidate []byte) ([]byte, string, bool) {
		decoded := decodeGoKeyringValue(string(candidate))
		if em, ok := parseAgyTokenJSON(decoded); ok {
			return decoded, em, true
		}
		return nil, "", false
	}

	if b, ok := m.readKeyring(ctx, agyKeyringService, agyUnifiedAccount); ok {
		if raw, em, hit := tryCandidate(b); hit {
			return raw, em, true
		}
	}
	if b, ok := m.readKeyring(ctx, agyKeyringService, agyLegacyAccount); ok {
		if raw, em, hit := tryCandidate(b); hit {
			return raw, em, true
		}
	}
	if p := m.agyTokenPathFn(); p != "" {
		candidates := []string{filepath.Join(filepath.Dir(p), agyUnifiedTokenFileName), p}
		for _, cand := range candidates {
			if b, err := os.ReadFile(cand); err == nil && len(bytes.TrimSpace(b)) > 0 {
				if raw, em, hit := tryCandidate(b); hit {
					return raw, em, true
				}
			}
		}
	}
	return nil, "", false
}

// ActiveAntigravityAuthRaw returns the decoded live Antigravity OAuth JSON payload
// following Antigravity's ChainedAuth priority (OS keyring unified -> legacy -> plaintext file).
func (m *Manager) ActiveAntigravityAuthRaw(ctx context.Context) []byte {
	if m == nil {
		return nil
	}
	raw, _, ok := (antigravityDriver{}).readLiveRaw(ctx, m)
	if !ok {
		return nil
	}
	return raw
}

func (antigravityDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	raw, email, found := (antigravityDriver{}).readLiveRaw(ctx, m)
	if !found {
		return nil, ""
	}
	accID := stableAccountID(AdapterAntigravity, email)
	acc := Account{
		ID:       accID,
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Source:   "live",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     json.RawMessage(raw),
	}
	return []Account{acc}, accID
}

func (antigravityDriver) WriteLive(ctx context.Context, m *Manager, acc Account) error {
	raw := bytes.TrimSpace(acc.Auth)
	if len(raw) == 0 {
		return errors.New("缺少 Antigravity 凭证")
	}

	keyringWritten := false
	if m.allowKeychain {
		accountName := agyLegacyAccount
		if agyTokenHasUnifiedFlag(raw) || agyUnifiedSessionMarkerExists(m) {
			accountName = agyUnifiedAccount
		} else if _, hasUnified := m.readKeyring(ctx, agyKeyringService, agyUnifiedAccount); hasUnified {
			accountName = agyUnifiedAccount
		}
		payload := raw
		if runtime.GOOS == "darwin" {
			payload = []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString(raw))
		}
		if err := m.writeKeyring(ctx, agyKeyringService, accountName, payload); err == nil {
			keyringWritten = true
		} else if !errors.Is(err, errKeyringUnsupported) {
			if p := m.agyTokenPathFn(); p != "" {
				return writeAgyTokenFilesInDir(filepath.Dir(p), raw, false)
			}
			return fmt.Errorf("写入 Antigravity 系统凭据失败: %w", err)
		}
	}

	if p := m.agyTokenPathFn(); p != "" {
		cliDir := filepath.Dir(p)
		unifiedPath := filepath.Join(cliDir, agyUnifiedTokenFileName)
		unifiedFlagPath := filepath.Join(cliDir, agyUnifiedSessionFlagFileName)
		_, legacyExists := os.Stat(p)
		_, unifiedExists := os.Stat(unifiedPath)
		_, unifiedFlagExists := os.Stat(unifiedFlagPath)
		if unifiedExists == nil || unifiedFlagExists == nil || legacyExists == nil || !keyringWritten {
			if agyTokenHasUnifiedFlag(raw) {
				if err := writeFileAtomic(unifiedPath, append(cloneRaw(raw), '\n'), 0o600); err != nil {
					return err
				}
				if unifiedFlagExists != nil {
					if err := writeFileAtomic(unifiedFlagPath, nil, 0o600); err != nil {
						return err
					}
				}
				if legacyExists == nil {
					_ = writeFileAtomic(p, append(cloneRaw(raw), '\n'), 0o600)
				}
			} else {
				if err := writeFileAtomic(p, append(cloneRaw(raw), '\n'), 0o600); err != nil {
					return err
				}
				_ = procutil.Remove(unifiedFlagPath)
				_ = procutil.Remove(unifiedPath)
			}
		}
	}
	return nil
}

func (antigravityDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-agy-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	// Run agy login with isolated HOME/USERPROFILE + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
	// so agy writes the OAuth token file cleanly inside dir instead of hitting OS Keychain.
	return dir, agyIsolatedHomeEnv(dir), []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}, nil
}

func (antigravityDriver) ImportFromIsolatedDir(_ context.Context, _ *Manager, dir, alias string) (Account, error) {
	cliDir := filepath.Join(dir, ".gemini", "antigravity-cli")
	raw, ok := readAgyTokenFileInDir(cliDir)
	if !ok {
		return Account{}, errors.New("未检测到 Antigravity 登录凭证，请确认授权已完成")
	}
	decoded := decodeGoKeyringValue(string(raw))
	email, ok := parseAgyTokenJSON(decoded)
	if !ok {
		return Account{}, errors.New("无法解析 Antigravity 凭证")
	}
	return Account{
		ID:       stableAccountID(AdapterAntigravity, email),
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Alias:    strings.TrimSpace(alias),
		Source:   "oauth",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     decoded,
	}, nil
}

func (antigravityDriver) AddToken(_ context.Context, _ *Manager, _, _ string) (Account, error) {
	return Account{}, errors.New("Antigravity 请使用官方 OAuth 或手动授权码登录")
}

func (antigravityDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterAntigravity && e.Agent != "plugin:agy-cli" {
		return Account{}, false
	}
	email, ok := parseAgyTokenJSON(e.Auth)
	if !ok {
		return Account{}, false
	}
	if strings.TrimSpace(e.User) != "" && strings.Contains(e.User, "@") {
		email = strings.TrimSpace(e.User)
	}
	return Account{
		ID:       stableAccountID(AdapterAntigravity, email),
		Adapter:  AdapterAntigravity,
		User:     email,
		Email:    emailIfContainsAt(email),
		Plan:     strings.TrimSpace(e.Plan),
		Source:   "magpie",
		AuthKind: AuthKindOAuth,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
	}, true
}

func (antigravityDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (AccountQuota, bool) {
	bin, ok := clowderruntime.ResolveCLIBinary("agy")
	if !ok {
		return AccountQuota{Error: "本机未安装 agy CLI", ReadAt: &now}, false
	}
	strip := append([]string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}, procutil.AntigravityParentEnvVars()...)
	var env []string
	var probeCLIDir string
	if !isActive {
		// Isolate non-active Antigravity probe into a temporary HOME with file-based token storage.
		tmpDir, err := os.MkdirTemp("", "clowder-agy-probe-*")
		if err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		defer procutil.RemoveAll(tmpDir)
		probeCLIDir = filepath.Join(tmpDir, ".gemini", "antigravity-cli")
		if err := writeAgyTokenFilesInDir(probeCLIDir, acc.Auth, false); err != nil {
			return AccountQuota{Error: err.Error(), ReadAt: &now}, false
		}
		env = clowderruntime.ApplyExtraEnv(os.Environ(), agyIsolatedHomeEnv(tmpDir), strip...)
	} else {
		// When the active host token lives in OS Keyring (no plaintext token file on disk),
		// prevent an inherited AGY_CLI_FORCE_FILE_TOKEN_STORAGE from skipping Keychain.
		p := strings.TrimSpace(m.agyTokenPathFn())
		hasPlaintext := p != "" && func() bool { _, ok := readAgyTokenFileInDir(filepath.Dir(p)); return ok }()
		if m.allowKeychain && !hasPlaintext {
			strip = append(strip, agyForceFileTokenStorageEnv)
		}
		env = clowderruntime.ApplyExtraEnv(os.Environ(), nil, strip...)
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	env = clowderruntime.WithAgyAutoUpdateDisabled(env)
	stdout, stderr, runErr := m.runCmdFn(tctx, "", procutil.WithNonInteractiveProbeEnv(env), bin, "usage", "--json")

	q, markLapsed, parsed := parseAntigravityUsageJSON(stdout, stderr, runErr, acc.Plan, now)
	if !parsed {
		return q, markLapsed
	}
	enrichAntigravityQuotaPlan(ctx, m, acc, isActive, probeCLIDir, &q)
	return q, false
}

func parseAntigravityUsageJSON(stdout, stderr []byte, runErr error, fallbackPlan string, now time.Time) (AccountQuota, bool, bool) {
	var payload struct {
		Command *struct {
			Data *struct {
				Groups []struct {
					Name    string `json:"name"`
					Buckets []struct {
						Name              string  `json:"name"`
						Window            string  `json:"window"`
						RemainingFraction float64 `json:"remaining_fraction"`
						ResetTime         string  `json:"reset_time"`
					} `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if json.Unmarshal(bytes.TrimSpace(stdout), &payload) != nil || payload.Command == nil || payload.Command.Data == nil {
		msg := strings.TrimSpace(string(stderr))
		if msg == "" && runErr != nil {
			msg = runErr.Error()
		}
		if msg == "" {
			msg = "当前账号暂无法读取 Antigravity 额度"
		}
		lower := strings.ToLower(msg)
		markLapsed := false
		for _, bad := range []string{"not logged in", "please sign in", "unauthenticated", "invalid_grant", "token expired", "login required", "authentication required"} {
			if strings.Contains(lower, bad) {
				markLapsed = true
				break
			}
		}
		return AccountQuota{Error: msg, ReadAt: &now}, markLapsed, false
	}

	q := AccountQuota{Plan: strings.TrimSpace(fallbackPlan), Windows: []QuotaWindow{}, ReadAt: &now}
	for _, g := range payload.Command.Data.Groups {
		for _, b := range g.Buckets {
			used := math.Min(100, math.Max(0, math.Round((1-b.RemainingFraction)*1000)/10))
			winLabel := strings.TrimSpace(b.Window)
			var span int64
			switch strings.ToLower(winLabel) {
			case "5h":
				winLabel = "5 小时"
				span = 5 * 3600
			case "weekly":
				winLabel = "7 天"
				span = 7 * 86400
			default:
				if winLabel == "" {
					winLabel = strings.TrimSpace(b.Name)
				}
			}
			w := QuotaWindow{
				Name:        winLabel,
				Group:       strings.TrimSpace(g.Name),
				UsedPercent: used,
				SpanSeconds: span,
			}
			if t, err := time.Parse(time.RFC3339, strings.TrimSpace(b.ResetTime)); err == nil {
				utc := t.UTC()
				w.ResetsAt = &utc
			}
			q.Windows = append(q.Windows, w)
		}
	}
	// Order shorter windows (5h) before longer windows (7d) within each group, matching internal/usage.
	sort.SliceStable(q.Windows, func(i, j int) bool {
		if q.Windows[i].Group != q.Windows[j].Group {
			return false
		}
		return q.Windows[i].SpanSeconds < q.Windows[j].SpanSeconds
	})
	return q, false, true
}

func enrichAntigravityQuotaPlan(ctx context.Context, m *Manager, acc Account, isActive bool, probeCLIDir string, q *AccountQuota) {
	// Resolve live subscription plan via loadCodeAssist after `agy usage` finishes
	// (re-reading the active store or isolated file so any refreshed access token is used).
	var authRaw []byte
	if isActive {
		authRaw = m.ActiveAntigravityAuthRaw(ctx)
	} else if probeCLIDir != "" {
		if refreshed, ok := readAgyTokenFileInDir(probeCLIDir); ok {
			authRaw = refreshed
			if !jsonRawEqual(refreshed, acc.Auth) {
				q.UpdatedAuth = cloneRaw(refreshed)
			}
		}
	}
	if len(authRaw) == 0 {
		authRaw = acc.Auth
	}
	if accessTok := clowderruntime.ExtractAntigravityAccessToken(authRaw); accessTok != "" {
		planCtx, planCancel := context.WithTimeout(ctx, 4*time.Second)
		plan, err := clowderruntime.FetchAntigravityPlan(planCtx, m.getHTTPClient(), m.agyCodeAssistBaseURL, accessTok)
		planCancel()
		if err == nil && plan != "" {
			q.Plan = plan
		}
	}
}

func (antigravityDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Antigravity 凭证")
	}
	geminiDir := filepath.Join(profileDir, ".gemini")
	cliDir := filepath.Join(geminiDir, "antigravity-cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	// Share host Antigravity config/settings/skills/rules via symlink while keeping
	// auth token, conversations, and brain isolated under profileDir/.gemini.
	// HOME is intentionally untouched because `agy acp` honors `--gemini-dir` directly.
	if realHome := procutil.HostHomeDir(); realHome != "" {
		symlinkHostItems(filepath.Join(realHome, ".gemini"), geminiDir, "config")
		symlinkHostItems(
			filepath.Join(realHome, ".gemini", "antigravity-cli"),
			cliDir,
			"settings.json", "mcp_config.json", "skills", "rules",
		)
	}

	// Under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, agy CLI uses
	// antigravity-oauth-token-unified-session as a selector: when present it reads
	// antigravity-oauth-token-unified, and when absent it reads antigravity-oauth-token.
	// Materialize the matching layout atomically so orphaned markers never break sign-in.
	if err := writeAgyTokenFilesInDir(cliDir, rawAuth, m.isProfileTurnConcurrent(profileDir)); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	syncBack := func(_ context.Context) (json.RawMessage, json.RawMessage, bool) {
		latest, ok := readAgyTokenFileInDir(cliDir)
		if !ok || jsonRawEqual(latest, origAuth) {
			return nil, nil, false
		}
		return latest, nil, true
	}

	env := map[string]string{
		clowderruntime.AntigravityGeminiDirEnv: geminiDir,
		agyForceFileTokenStorageEnv:            "1",
	}
	return env,
		[]string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
		syncBack,
		nil
}
