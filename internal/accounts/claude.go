package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

var claudeSetupTokenRe = regexp.MustCompile(`^sk-ant-oat01-[A-Za-z0-9_-]{8,}$`)

func isValidClaudeSetupToken(tok string) bool {
	return len(tok) <= 4096 && claudeSetupTokenRe.MatchString(tok)
}

type claudeCredentialsPayload struct {
	ClaudeAiOauth *struct {
		AccessToken      string `json:"accessToken"`
		RefreshToken     string `json:"refreshToken"`
		ExpiresAt        int64  `json:"expiresAt"`
		SubscriptionType string `json:"subscriptionType,omitempty"`
		RateLimitTier    string `json:"rateLimitTier,omitempty"`
	} `json:"claudeAiOauth,omitempty"`
	SetupToken string `json:"setupToken,omitempty"`
}

type claudeProfilePayload struct {
	SeatTier         string `json:"seatTier,omitempty"`
	BillingType      string `json:"billingType,omitempty"`
	EmailAddress     string `json:"emailAddress,omitempty"`
	OrganizationUUID string `json:"organizationUuid,omitempty"`
	OrganizationName string `json:"organizationName,omitempty"`
}

func defaultClaudeDir() string {
	return clowderruntime.ClaudeConfigDir()
}

func defaultClaudeProfilePath(claudeDir string) string {
	if v := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); v != "" {
		return filepath.Join(v, ".claude.json")
	}
	home := procutil.HostHomeDir()
	if home == "" {
		return filepath.Join(claudeDir, ".claude.json")
	}
	return filepath.Join(home, ".claude.json")
}

// claudeKeychainServices returns the macOS Keychain service name(s) Claude Code uses
// for claudeDir. Default ~/.claude uses "Claude Code-credentials"; custom CLAUDE_CONFIG_DIR
// uses "Claude Code-credentials-<first 8 hex chars of sha256(dir)>".
func claudeKeychainServices(claudeDir string, customDir bool) []string {
	if !customDir && strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")) == "" {
		return []string{"Claude Code-credentials"}
	}
	dir := strings.TrimSpace(claudeDir)
	if dir == "" {
		return []string{"Claude Code-credentials"}
	}
	var out []string
	addForPath := func(p string) {
		p = filepath.Clean(strings.TrimSpace(p))
		if p == "" {
			return
		}
		sum := sha256.Sum256([]byte(p))
		svc := "Claude Code-credentials-" + hex.EncodeToString(sum[:])[:8]
		for _, ex := range out {
			if ex == svc {
				return
			}
		}
		out = append(out, svc)
	}
	if abs, err := filepath.Abs(dir); err == nil {
		addForPath(abs)
		if real, err := procutil.EvalPath(abs); err == nil && real != "" {
			addForPath(real)
		}
	} else {
		addForPath(dir)
	}
	return out
}

func claudeKeychainAccount() (string, bool) {
	if userName := strings.TrimSpace(os.Getenv("USER")); userName != "" {
		return userName, true
	}
	return "unknown", false
}

func (m *Manager) readClaudeKeychainRaw(ctx context.Context, claudeDir string, customDir bool) ([]byte, bool) {
	if runtime.GOOS != "darwin" || !m.allowKeychain {
		return nil, false
	}
	acct, hasUser := claudeKeychainAccount()
	for _, svc := range claudeKeychainServices(claudeDir, customDir) {
		raw, fromHex, ok := m.readDarwinKeychain(ctx, svc, acct)
		if !ok {
			continue
		}
		if fromHex && !customDir && hasUser {
			if _, valid := claudeOAuthExpiryMillis(raw); valid {
				_ = m.writeDarwinKeychain(ctx, svc, acct, raw)
			}
		}
		return raw, true
	}
	return nil, false
}

func (m *Manager) writeClaudeKeychainRaw(ctx context.Context, claudeDir string, customDir bool, authRaw []byte) error {
	acct, _ := claudeKeychainAccount()
	services := claudeKeychainServices(claudeDir, customDir)
	if len(services) == 0 {
		return errors.New("empty claude keychain service")
	}
	return m.writeDarwinKeychain(ctx, services[0], acct, authRaw)
}

func (m *Manager) deleteClaudeKeychainEntries(ctx context.Context, claudeDir string, customDir bool) {
	if runtime.GOOS != "darwin" || !m.allowKeychain || !customDir {
		return
	}
	for _, svc := range claudeKeychainServices(claudeDir, true) {
		_, _, _ = m.runDarwinSecurity(ctx, 3*time.Second, "delete-generic-password", "-s", svc)
	}
}

func parseClaudeAuthAndProfile(authRaw, profileRaw []byte) (user, email, plan, authKind, accessToken string, ok bool) {
	var cred claudeCredentialsPayload
	if err := json.Unmarshal(bytes.TrimSpace(authRaw), &cred); err != nil {
		return "", "", "", "", "", false
	}
	if tok := strings.TrimSpace(cred.SetupToken); tok != "" {
		if !isValidClaudeSetupToken(tok) {
			return "", "", "", "", "", false
		}
		sum := sha256.Sum256([]byte(tok))
		return "setup-token-" + hex.EncodeToString(sum[:5]), "", "Token", AuthKindSetupToken, tok, true
	}
	if cred.ClaudeAiOauth == nil || strings.TrimSpace(cred.ClaudeAiOauth.AccessToken) == "" {
		return "", "", "", "", "", false
	}
	accessToken = strings.TrimSpace(cred.ClaudeAiOauth.AccessToken)
	plan = normalizeClaudePlan(cred.ClaudeAiOauth.SubscriptionType, cred.ClaudeAiOauth.RateLimitTier)

	var prof claudeProfilePayload
	if len(bytes.TrimSpace(profileRaw)) > 0 {
		_ = json.Unmarshal(profileRaw, &prof)
	}
	email = strings.TrimSpace(prof.EmailAddress)
	user = email
	org := strings.TrimSpace(prof.OrganizationName)
	lowerPlan := strings.ToLower(plan)
	if user != "" && (strings.Contains(lowerPlan, "team") || strings.Contains(lowerPlan, "enterprise")) && org != "" && !strings.Contains(org, email) {
		user = email + " · " + org
	}
	if user == "" {
		sum := sha256.Sum256([]byte(accessToken))
		user = "claude-" + hex.EncodeToString(sum[:5])
	}
	return user, email, plan, AuthKindOAuth, accessToken, true
}

func normalizeClaudePlan(subType, tier string) string {
	combined := strings.ToLower(strings.TrimSpace(subType) + " " + strings.TrimSpace(tier))
	switch {
	case strings.Contains(combined, "20x"):
		return "Max 20x"
	case strings.Contains(combined, "5x"):
		return "Max 5x"
	case strings.Contains(combined, "max"):
		return "Max"
	case strings.Contains(combined, "enterprise"):
		return "Enterprise"
	case strings.Contains(combined, "team"):
		return "Team"
	case strings.Contains(combined, "pro"):
		return "Pro"
	default:
		return strings.TrimSpace(subType)
	}
}

func (m *Manager) readClaudeSettingsToken(claudeDir string) string {
	if claudeDir == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(claudeDir, "settings.json"))
	if err != nil {
		return ""
	}
	var doc struct {
		Env map[string]any `json:"env"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Env == nil {
		return ""
	}
	tok, _ := doc.Env["CLAUDE_CODE_OAUTH_TOKEN"].(string)
	tok = strings.TrimSpace(tok)
	if isValidClaudeSetupToken(tok) {
		return tok
	}
	return ""
}

func (m *Manager) writeClaudeSettingsToken(claudeDir, token string) error {
	if claudeDir == "" {
		return errors.New("claude config directory not found")
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(claudeDir, "settings.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&doc); err != nil {
			return fmt.Errorf("parse claude settings.json: %w", err)
		}
	}
	envMap, _ := doc["env"].(map[string]any)
	if strings.TrimSpace(token) == "" {
		if envMap != nil {
			delete(envMap, "CLAUDE_CODE_OAUTH_TOKEN")
			if len(envMap) == 0 {
				delete(doc, "env")
			} else {
				doc["env"] = envMap
			}
		}
	} else {
		if envMap == nil {
			envMap = map[string]any{}
		}
		envMap["CLAUDE_CODE_OAUTH_TOKEN"] = strings.TrimSpace(token)
		doc["env"] = envMap
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	out = append(out, '\n')
	return writeFileAtomic(path, out, 0o600)
}

func claudeOAuthExpiryMillis(raw []byte) (int64, bool) {
	var cred claudeCredentialsPayload
	if json.Unmarshal(bytes.TrimSpace(raw), &cred) != nil {
		return 0, false
	}
	if cred.ClaudeAiOauth == nil || strings.TrimSpace(cred.ClaudeAiOauth.AccessToken) == "" {
		return 0, false
	}
	exp := cred.ClaudeAiOauth.ExpiresAt
	if exp > 0 && exp < 1e12 {
		exp *= 1000
	}
	return exp, true
}

// selectPreferredClaudeOAuth picks the fresher valid OAuth payload between .credentials.json
// and macOS Keychain (preferring Keychain on equal expiresAt since macOS Claude auto-refreshes it).
func selectPreferredClaudeOAuth(fileRaw, kcRaw []byte) []byte {
	fileRaw, kcRaw = bytes.TrimSpace(fileRaw), bytes.TrimSpace(kcRaw)
	switch {
	case len(fileRaw) == 0:
		return kcRaw
	case len(kcRaw) == 0:
		return fileRaw
	}
	fileTS, fileOK := claudeOAuthExpiryMillis(fileRaw)
	kcTS, kcOK := claudeOAuthExpiryMillis(kcRaw)
	switch {
	case kcOK && !fileOK:
		return kcRaw
	case fileOK && !kcOK:
		return fileRaw
	case kcOK && fileOK:
		if fileTS > kcTS {
			return fileRaw
		}
		return kcRaw
	default:
		return fileRaw
	}
}

func readClaudeProfileRaw(path string) []byte {
	b, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return nil
	}
	var wrapper struct {
		OAuthAccount json.RawMessage `json:"oauthAccount"`
	}
	if json.Unmarshal(b, &wrapper) == nil && len(bytes.TrimSpace(wrapper.OAuthAccount)) > 0 {
		return bytes.TrimSpace(wrapper.OAuthAccount)
	}
	return nil
}

func (m *Manager) readClaudeOAuthLive(ctx context.Context, claudeDir string, customDir bool) (authRaw []byte, profileRaw []byte, ok bool) {
	if claudeDir == "" {
		return nil, nil, false
	}
	var fileRaw, kcRaw []byte
	if raw, err := os.ReadFile(filepath.Join(claudeDir, ".credentials.json")); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		fileRaw = bytes.TrimSpace(raw)
	}
	if raw, hasKC := m.readClaudeKeychainRaw(ctx, claudeDir, customDir); hasKC {
		kcRaw = raw
	}
	authRaw = selectPreferredClaudeOAuth(fileRaw, kcRaw)
	if len(authRaw) == 0 {
		return nil, nil, false
	}
	pPath := m.claudeProfilePathFn()
	if customDir {
		pPath = filepath.Join(claudeDir, ".claude.json")
	}
	profileRaw = readClaudeProfileRaw(pPath)
	return authRaw, profileRaw, true
}

func (m *Manager) writeClaudeOAuthLive(ctx context.Context, claudeDir string, authRaw, profileRaw []byte) error {
	if claudeDir == "" {
		return errors.New("claude config directory not found")
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		return err
	}
	// Clear any overriding setup-token from settings.json so OAuth sign-in takes effect.
	_ = m.writeClaudeSettingsToken(claudeDir, "")

	credPath := filepath.Join(claudeDir, ".credentials.json")
	if _, err := os.Stat(credPath); err == nil || runtime.GOOS != "darwin" || !m.allowKeychain {
		if err := writeFileAtomic(credPath, append(bytes.TrimSpace(authRaw), '\n'), 0o600); err != nil {
			return fmt.Errorf("write claude .credentials.json: %w", err)
		}
	}
	if runtime.GOOS == "darwin" && m.allowKeychain {
		if err := m.writeClaudeKeychainRaw(ctx, claudeDir, false, authRaw); err != nil {
			// Ensure file fallback is written if Keychain write fails.
			if werr := writeFileAtomic(credPath, append(bytes.TrimSpace(authRaw), '\n'), 0o600); werr != nil {
				return fmt.Errorf("save claude credentials: %w", werr)
			}
		}
	}

	if len(bytes.TrimSpace(profileRaw)) > 0 {
		pPath := m.claudeProfilePathFn()
		doc := map[string]any{}
		if raw, err := os.ReadFile(pPath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if err := dec.Decode(&doc); err != nil {
				return fmt.Errorf("parse .claude.json: %w", err)
			}
		}
		var acctObj any
		dec := json.NewDecoder(bytes.NewReader(profileRaw))
		dec.UseNumber()
		if err := dec.Decode(&acctObj); err == nil {
			doc["oauthAccount"] = acctObj
			out, err := json.MarshalIndent(doc, "", "  ")
			if err != nil {
				return err
			}
			out = append(out, '\n')
			if err := writeFileAtomic(pPath, out, 0o600); err != nil {
				return fmt.Errorf("write .claude.json: %w", err)
			}
		}
	}
	return nil
}

// --- Claude Code AccountDriver ---

type claudeDriver struct{}

func (claudeDriver) ID() string { return AdapterClaude }

func (claudeDriver) Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	cap := platformAccountCapability(spec, installed)
	cap.CanTokenAdd = true
	cap.TokenLabel = "setup-token"
	cap.TokenPlaceholder = "sk-ant-oat01-..."
	cap.TokenHint = "在终端运行 claude setup-token 获取长效令牌后粘贴到下方（以 sk-ant-oat01- 开头）。"
	return cap
}

func (claudeDriver) ReadLive(ctx context.Context, m *Manager) ([]Account, string) {
	now := time.Now().UTC()
	claudeDir := m.claudeDirFn()
	var out []Account
	var activeID string

	if tok := m.readClaudeSettingsToken(claudeDir); tok != "" {
		authBytes, _ := json.Marshal(map[string]string{"setupToken": tok})
		if user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authBytes, nil); parsed {
			acc := Account{
				ID:       stableAccountID(AdapterClaude, user),
				Adapter:  AdapterClaude,
				User:     user,
				Email:    email,
				Plan:     plan,
				Source:   "setup-token",
				AuthKind: kind,
				InPool:   true,
				SeenAt:   now,
				Auth:     authBytes,
			}
			out = append(out, acc)
			activeID = acc.ID
		}
	}
	if authRaw, profRaw, ok := m.readClaudeOAuthLive(ctx, claudeDir, false); ok {
		if user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authRaw, profRaw); parsed {
			acc := Account{
				ID:       stableAccountID(AdapterClaude, user),
				Adapter:  AdapterClaude,
				User:     user,
				Email:    email,
				Plan:     plan,
				Source:   "live",
				AuthKind: kind,
				InPool:   true,
				SeenAt:   now,
				Auth:     authRaw,
				Profile:  profRaw,
			}
			out = append(out, acc)
			if activeID == "" {
				activeID = acc.ID
			}
		}
	}
	return out, activeID
}

func (claudeDriver) WriteLive(ctx context.Context, m *Manager, acc Account) error {
	if acc.AuthKind == AuthKindSetupToken {
		_, _, _, _, tok, ok := parseClaudeAuthAndProfile(acc.Auth, nil)
		if !ok {
			return errors.New("无效的 Claude setup-token")
		}
		return m.writeClaudeSettingsToken(m.claudeDirFn(), tok)
	}
	return m.writeClaudeOAuthLive(ctx, m.claudeDirFn(), acc.Auth, acc.Profile)
}

func (claudeDriver) PrepareIsolatedLogin(_ *Manager) (string, map[string]string, []string, error) {
	dir, err := os.MkdirTemp("", "clowder-claude-login-*")
	if err != nil {
		return "", nil, nil, err
	}
	if real, err := procutil.EvalPath(dir); err == nil && real != "" {
		dir = real
	}
	return dir, map[string]string{"CLAUDE_CONFIG_DIR": dir}, []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"}, nil
}

func (claudeDriver) ImportFromIsolatedDir(ctx context.Context, m *Manager, dir, alias string) (Account, error) {
	defer m.deleteClaudeKeychainEntries(ctx, dir, true)
	authRaw, profRaw, ok := m.readClaudeOAuthLive(ctx, dir, true)
	if !ok {
		return Account{}, errors.New("未在登录目录检测到 Claude 凭证，请确认授权已完成")
	}
	user, email, plan, kind, _, parsed := parseClaudeAuthAndProfile(authRaw, profRaw)
	if !parsed {
		return Account{}, errors.New("无法解析 Claude 登录凭证")
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Alias:    strings.TrimSpace(alias),
		Plan:     plan,
		Source:   "oauth",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authRaw,
		Profile:  profRaw,
	}, nil
}

func (claudeDriver) AddToken(_ context.Context, _ *Manager, token, alias string) (Account, error) {
	tok := strings.TrimSpace(token)
	if !isValidClaudeSetupToken(tok) {
		return Account{}, errors.New("无效的 setup-token（应以 sk-ant-oat01- 开头）")
	}
	authBytes, _ := json.Marshal(map[string]string{"setupToken": tok})
	user, email, plan, kind, _, ok := parseClaudeAuthAndProfile(authBytes, nil)
	if !ok {
		return Account{}, errors.New("无效的 setup-token")
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Alias:    strings.TrimSpace(alias),
		Plan:     plan,
		Source:   "setup-token",
		AuthKind: kind,
		InPool:   true,
		SeenAt:   time.Now().UTC(),
		Auth:     authBytes,
	}, nil
}

func (claudeDriver) ImportMagpieEntry(e magpieSavedLogin) (Account, bool) {
	if e.Agent != AdapterClaude {
		return Account{}, false
	}
	user, email, plan, kind, _, ok := parseClaudeAuthAndProfile(e.Auth, e.Profile)
	if !ok {
		return Account{}, false
	}
	if user == "" {
		user = strings.TrimSpace(e.User)
	}
	if plan == "" {
		plan = e.Plan
	}
	return Account{
		ID:       stableAccountID(AdapterClaude, user),
		Adapter:  AdapterClaude,
		User:     user,
		Email:    email,
		Plan:     plan,
		Source:   "magpie",
		AuthKind: kind,
		InPool:   true,
		Lapsed:   strings.TrimSpace(e.Lapsed),
		SeenAt:   time.Now().UTC(),
		Auth:     e.Auth,
		Profile:  e.Profile,
	}, true
}

func (claudeDriver) ProbeQuota(ctx context.Context, m *Manager, acc Account, _ bool, now time.Time) (AccountQuota, bool) {
	return m.probeClaudeAccountQuota(ctx, acc, now)
}

func (claudeDriver) PrepareRuntime(_ context.Context, m *Manager, acc Account, profileDir string) (
	map[string]string, []string, func(context.Context) (json.RawMessage, json.RawMessage, bool), error,
) {
	// Setup-token accounts inject CLAUDE_CODE_OAUTH_TOKEN directly without touching CLAUDE_CONFIG_DIR.
	if acc.AuthKind == AuthKindSetupToken {
		_, _, _, _, tok, ok := parseClaudeAuthAndProfile(acc.Auth, nil)
		if !ok || tok == "" {
			return nil, nil, nil, errors.New("无效的 Claude setup-token")
		}
		return map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": tok},
			[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"},
			nil,
			nil
	}

	rawAuth := bytes.TrimSpace(acc.Auth)
	if len(rawAuth) == 0 {
		return nil, nil, nil, errors.New("缺少 Claude OAuth 凭证")
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, nil, nil, err
	}

	hostDir := m.claudeDirFn()
	symlinkHostItems(hostDir, profileDir, "CLAUDE.md", "skills", "commands", "agents", "plugins", "hooks")

	// Copy host settings.json with any overriding CLAUDE_CODE_OAUTH_TOKEN removed.
	copyClaudeSettingsWithoutToken(hostDir, profileDir)

	// Write account's .credentials.json inside profileDir (and sync macOS Keychain for custom CLAUDE_CONFIG_DIR).
	credPath := filepath.Join(profileDir, ".credentials.json")
	if err := writeProfileAuth(m, profileDir, credPath, append(rawAuth, '\n')); err != nil {
		return nil, nil, nil, err
	}
	if runtime.GOOS == "darwin" && m.allowKeychain && !m.isProfileTurnConcurrent(profileDir) {
		_ = m.writeClaudeKeychainRaw(context.Background(), profileDir, true, rawAuth)
	}

	// Build profileDir/.claude.json preserving host MCP servers & preferences with this account's oauthAccount.
	dstProfPath := filepath.Join(profileDir, ".claude.json")
	if err := mergeClaudeProfileJSON(m.claudeProfilePathFn(), dstProfPath, acc.Profile); err != nil {
		return nil, nil, nil, err
	}

	origAuth := cloneRaw(rawAuth)
	origProf := cloneRaw(acc.Profile)
	origTS, origOK := claudeOAuthExpiryMillis(origAuth)
	isValidForwardRotation := func(cand []byte) bool {
		if len(cand) == 0 || jsonRawEqual(cand, origAuth) {
			return false
		}
		candTS, candOK := claudeOAuthExpiryMillis(cand)
		if !candOK {
			return false
		}
		if origOK && candTS > 0 && origTS > 0 && candTS < origTS {
			return false
		}
		return true
	}
	syncBack := func(syncCtx context.Context) (json.RawMessage, json.RawMessage, bool) {
		fileRaw, _ := readFileTrimmed(credPath)
		kcRaw, _ := m.readClaudeKeychainRaw(syncCtx, profileDir, true)
		fileChanged := isValidForwardRotation(fileRaw)
		kcChanged := isValidForwardRotation(kcRaw)
		latestProf := readClaudeProfileRaw(dstProfPath)
		var latestAuth []byte
		switch {
		case fileChanged && kcChanged:
			latestAuth = selectPreferredClaudeOAuth(fileRaw, kcRaw)
		case fileChanged:
			latestAuth = fileRaw
		case kcChanged:
			latestAuth = kcRaw
		default:
			if len(latestProf) == 0 || jsonRawEqual(latestProf, origProf) {
				return nil, nil, false
			}
			return origAuth, latestProf, true
		}
		return latestAuth, latestProf, true
	}

	return map[string]string{"CLAUDE_CONFIG_DIR": profileDir},
		[]string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"},
		syncBack,
		nil
}

func copyClaudeSettingsWithoutToken(hostDir, profileDir string) {
	if hostDir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json"))
	if err != nil || len(bytes.TrimSpace(raw)) == 0 {
		return
	}
	doc := map[string]any{}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return
	}
	if envMap, ok := doc["env"].(map[string]any); ok {
		delete(envMap, "CLAUDE_CODE_OAUTH_TOKEN")
		if len(envMap) == 0 {
			delete(doc, "env")
		} else {
			doc["env"] = envMap
		}
	}
	if out, err := json.MarshalIndent(doc, "", "  "); err == nil {
		_ = writeFileAtomic(filepath.Join(profileDir, "settings.json"), append(out, '\n'), 0o600)
	}
}

func mergeClaudeProfileJSON(hostProfilePath, dstProfilePath string, accProfile []byte) error {
	doc := map[string]any{}
	hostDoc := map[string]any{}
	if hostProfilePath != "" {
		if raw, err := os.ReadFile(hostProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			_ = dec.Decode(&hostDoc)
		}
	}
	// Prefer existing dstProfilePath so per-account project trust/history stays intact;
	// seed from hostProfilePath on first run, and always refresh host mcpServers so
	// Library MCP additions/updates/removals propagate to bound Claude members.
	if raw, err := os.ReadFile(dstProfilePath); err == nil && len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		_ = dec.Decode(&doc)
		if hostMCP, ok := hostDoc["mcpServers"]; ok {
			doc["mcpServers"] = hostMCP
		} else if len(hostDoc) > 0 {
			delete(doc, "mcpServers")
		}
	} else {
		doc = hostDoc
	}
	if len(bytes.TrimSpace(accProfile)) > 0 {
		var acctObj any
		dec := json.NewDecoder(bytes.NewReader(accProfile))
		dec.UseNumber()
		if err := dec.Decode(&acctObj); err == nil {
			doc["oauthAccount"] = acctObj
		}
	} else {
		delete(doc, "oauthAccount")
	}
	if len(doc) == 0 {
		return nil
	}
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(dstProfilePath, append(out, '\n'), 0o600)
}
