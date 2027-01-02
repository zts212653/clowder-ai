package accounts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

// AccountDriver encapsulates one built-in CLI harness's multi-account discovery,
// single-holder atomic credential swap, isolated login, token import, Magpie import,
// and per-account quota probe. Every AdapterSpec in runtime.BuiltinSpecs() MUST have
// a registered driver (enforced by TestAllBuiltinHarnessesAccountParity).
type AccountDriver interface {
	ID() string
	Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability

	// ReadLive inspects the host CLI's live credential store and returns discovered
	// account(s) plus the canonical ID of the currently active account (if any).
	ReadLive(ctx context.Context, m *Manager) (live []Account, activeID string)

	// WriteLive atomically writes acc's credentials into the host CLI's native store.
	WriteLive(ctx context.Context, m *Manager, acc Account) error

	// PrepareIsolatedLogin creates an isolated temp directory + env overrides so the CLI
	// login flow can authorize an additional account without disturbing the host sign-in.
	PrepareIsolatedLogin(m *Manager) (dir string, extraEnv map[string]string, stripEnv []string, err error)

	// ImportFromIsolatedDir reads credentials produced inside the temp login directory.
	ImportFromIsolatedDir(ctx context.Context, m *Manager, dir, alias string) (Account, error)

	// AddToken validates and wraps a pasted setup-token / API key / credential JSON into an Account.
	AddToken(ctx context.Context, m *Manager, token, alias string) (Account, error)

	// ImportMagpieEntry converts a Magpie logins.json entry into an Account when applicable.
	ImportMagpieEntry(e magpieSavedLogin) (Account, bool)

	// ProbeQuota fetches live usage/balance windows for a single account.
	// markLapsed signals that the upstream explicitly rejected the credential (401/403).
	ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (q AccountQuota, markLapsed bool)

	// PrepareRuntime materializes an isolated persistent execution environment for acc
	// under profileDir so a member independently bound to acc can run concurrently with
	// other members of the same CLI without touching host credentials.
	// syncBack is invoked after the turn ends to persist any rotated credentials back to the vault.
	PrepareRuntime(ctx context.Context, m *Manager, acc Account, profileDir string) (
		extraEnv map[string]string,
		stripEnv []string,
		syncBack func(ctx context.Context) (updatedAuth, updatedProfile json.RawMessage, changed bool),
		err error,
	)
}

// DefaultHomeIsolator is optionally implemented by drivers whose default (unbound)
// turns should run inside an isolated config home so Clowder sessions never pollute
// the host CLI's own session list (e.g. Codex Desktop or external UI-backed CLIs).
type DefaultHomeIsolator interface {
	IsolateDefaultHome() bool
}

type defaultHomeRuntimePreparer interface {
	PrepareDefaultRuntime(ctx context.Context, m *Manager, profileDir string) (
		extraEnv map[string]string,
		stripEnv []string,
		err error,
	)
}

// BuiltinDrivers returns the exhaustive set of multi-account drivers aligned with
// runtime.BuiltinSpecs(). Adding a new CLI to runtime.BuiltinSpecs() without adding
// its driver here immediately fails TestAllBuiltinHarnessesAccountParity.
func BuiltinDrivers() []AccountDriver {
	return []AccountDriver{
		claudeDriver{},
		codexDriver{},
		antigravityDriver{},
		piDriver{},
		kimiDriver{},
		opencodeDriver{},
		deepseekDriver{},
		grokDriver{},
		devinDriver{},
		geminiDriver{},
		copilotDriver(),
		cursorDriver(),
		qwenDriver(),
		codebuddyDriver{},
		traeDriver(),
		codeartsDriver{},
	}
}

func isHarnessInstalled(spec clowderruntime.AdapterSpec) bool {
	p, ok := clowderruntime.ResolveSpecBinary(spec)
	return ok && p != ""
}

// --- Default path helpers for all non-Codex/Claude CLIs ---

func defaultAgyTokenPath() string       { return clowderruntime.AgyTokenPath() }
func defaultGrokHome() string           { return clowderruntime.GrokHomeDir() }
func defaultDevinCredPath() string      { return clowderruntime.DevinCredPath() }
func defaultKimiHome() string           { return clowderruntime.KimiHomeDir() }
func defaultGeminiHome() string         { return clowderruntime.GeminiConfigDir() }
func defaultDSHHome() string            { return clowderruntime.DSHHomeDir() }
func defaultOpenCodeAuthPath() string   { return clowderruntime.OpenCodeAuthPath() }
func defaultPiAgentDir() string         { return clowderruntime.PiAgentDir() }
func defaultCopilotHome() string        { return clowderruntime.CopilotHomeDir() }
func defaultCursorConfigDir() string    { return clowderruntime.CursorConfigDir() }
func defaultQwenHome() string           { return clowderruntime.QwenHomeDir() }
func defaultCodeBuddyConfigDir() string { return clowderruntime.CodeBuddyConfigDir() }
func defaultCodeBuddyAuthPath() string  { return clowderruntime.CodeBuddyAuthPath() }
func defaultTraeHome() string           { return clowderruntime.TraeHomeDir() }
func defaultTraeCLIHome() string        { return clowderruntime.TraeCLIHomeDir() }
func defaultCodeArtsConfigDir() string  { return clowderruntime.CodeArtsConfigDir() }

func methodsOf(spec clowderruntime.AdapterSpec) []clowderruntime.AuthMethodSpec {
	return clowderruntime.ResolvedAuthMethods(spec)
}

func platformAccountCapability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability {
	methods := methodsOf(spec)
	return AdapterCapability{
		ID:                 spec.ID,
		Label:              spec.Label,
		Installed:          installed,
		Supported:          true,
		AccountKind:        AccountKindAccount,
		CanOAuthAdd:        len(methods) > 0,
		LoginMethods:       methods,
		SupportsQuota:      true,
		SupportsAutoSwitch: true,
	}
}

func byokAccountCapability(spec clowderruntime.AdapterSpec, installed bool, tokenLabel, tokenPlaceholder, tokenHint, manualAddHint string) AdapterCapability {
	return AdapterCapability{
		ID:                  spec.ID,
		Label:               spec.Label,
		Installed:           installed,
		Supported:           true,
		AccountKind:         AccountKindBYOK,
		AcceptsAPIProviders: true,
		CanOAuthAdd:         false,
		CanTokenAdd:         true,
		TokenLabel:          tokenLabel,
		TokenPlaceholder:    tokenPlaceholder,
		TokenHint:           tokenHint,
		SupportsQuota:       true,
		SupportsAutoSwitch:  false,
		ManualAddHint:       manualAddHint,
	}
}

func (m *Manager) postOAuthTokenRefresh(ctx context.Context, tokenURL string, payload []byte) (body []byte, permanentErr bool, err error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, tokenURL, bytes.NewReader(payload))
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := m.getHTTPClient().Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	body, _ = io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, true, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return body, false, nil
}

func shortHash(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:5])
}

func convertUsageWindows(in []usage.QuotaWindow) []QuotaWindow {
	out := make([]QuotaWindow, 0, len(in))
	for _, w := range in {
		out = append(out, QuotaWindow{
			Name:        w.Name,
			Group:       w.Group,
			UsedPercent: w.UsedPercent,
			SpanSeconds: w.SpanSeconds,
			ResetsAt:    w.ResetsAt,
			Display:     w.Display,
		})
	}
	return out
}

func summarizeProviderMap(raw []byte) (label string, ok bool) {
	var entries map[string]map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &entries) != nil || len(entries) == 0 {
		return "", false
	}
	var provs []string
	for k, v := range entries {
		if len(v) > 0 {
			provs = append(provs, k)
		}
	}
	if len(provs) == 0 {
		return "", false
	}
	sort.Strings(provs)
	if len(provs) > 2 {
		return fmt.Sprintf("%s, %s +%d", provs[0], provs[1], len(provs)-2), true
	}
	return strings.Join(provs, ", "), true
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func strField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func emailIfContainsAt(s string) string {
	s = strings.TrimSpace(s)
	if strings.Contains(s, "@") {
		return s
	}
	return ""
}
