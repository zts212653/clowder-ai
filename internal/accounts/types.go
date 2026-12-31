package accounts

import (
	"encoding/json"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	AdapterCodex       = "codex"
	AdapterClaude      = "claude"
	AdapterAntigravity = "antigravity"
	AdapterPi          = "pi"
	AdapterKimi        = "kimi"
	AdapterOpenCode    = "opencode"
	AdapterDeepSeek    = "deepseek"
	AdapterGrok        = "grok"
	AdapterDevin       = "devin"
	AdapterGemini      = "gemini"
	AdapterCopilot     = "copilot"
	AdapterCursor      = "cursor"
	AdapterQwen        = "qwen"
	AdapterCodeBuddy   = "codebuddy"
	AdapterTrae        = "trae"
	AdapterCodeArts    = "codearts"

	AuthKindOAuth      = "oauth"
	AuthKindSetupToken = "setup_token"
	AuthKindAPIKey     = "api_key"
	AuthKindProfile    = "profile"

	AccountKindAccount = "account" // native subscription/account harness (Codex, Claude, Antigravity, etc.)
	AccountKindBYOK    = "byok"    // API-key / multi-provider container harness (Pi, DeepSeek DSH, OpenCode)

	ProviderProtocolOpenAI    = "openai-completions"
	ProviderProtocolAnthropic = "anthropic-messages"
	ProviderKeyBindingPrefix  = "provkey:"
)

// QuotaWindow represents one rate-limit or balance window for a single account.
type QuotaWindow struct {
	Name        string     `json:"name"`
	Group       string     `json:"group,omitempty"`
	UsedPercent float64    `json:"usedPercent"` // 0..100
	SpanSeconds int64      `json:"spanSeconds,omitempty"`
	ResetsAt    *time.Time `json:"resetsAt,omitempty"`
	Display     string     `json:"display,omitempty"` // optional text value (e.g. balance / tier)
}

// AccountQuota holds the latest cached quota reading for an account.
type AccountQuota struct {
	Plan        string          `json:"plan,omitempty"`
	Email       string          `json:"email,omitempty"`
	Balance     string          `json:"balance,omitempty"`
	Until       *time.Time      `json:"until,omitempty"`
	Held        bool            `json:"held,omitempty"`
	Windows     []QuotaWindow   `json:"windows"`
	ReadAt      *time.Time      `json:"readAt,omitempty"`
	Error       string          `json:"error,omitempty"`
	UpdatedAuth json.RawMessage `json:"-"` // internal: refreshed credential bytes to persist back to vault
	Renewable   bool            `json:"-"` // internal: access token expired but the CLI can renew it, so the sign-in is still valid
}

// AdapterCapability describes the account features of a built-in or plugin CLI.
type AdapterCapability struct {
	ID                  string                          `json:"id"`
	Source              string                          `json:"source,omitempty"` // runtime source, "plugin" for external CLI adapters
	Label               string                          `json:"label"`
	Installed           bool                            `json:"installed"`
	Supported           bool                            `json:"supported"`
	AccountKind         string                          `json:"accountKind"` // "account" | "byok"
	AcceptsAPIProviders bool                            `json:"acceptsApiProviders"`
	CanOAuthAdd         bool                            `json:"canOAuthAdd"`
	LoginMethods        []clowderruntime.AuthMethodSpec `json:"loginMethods,omitempty"`
	CanTokenAdd         bool                            `json:"canTokenAdd"`
	TokenLabel          string                          `json:"tokenLabel,omitempty"`
	TokenPlaceholder    string                          `json:"tokenPlaceholder,omitempty"`
	TokenHint           string                          `json:"tokenHint,omitempty"`
	SupportsQuota       bool                            `json:"supportsQuota"`
	SupportsAutoSwitch  bool                            `json:"supportsAutoSwitch"`
	ManualAddHint       string                          `json:"manualAddHint,omitempty"`
	UnsupportedReason   string                          `json:"unsupportedReason,omitempty"`
}

// Account is the persisted vault record inside <dataDir>/accounts.json (0600).
// Secret fields (Auth, Profile) are NEVER exposed in HTTP responses.
type Account struct {
	ID        string          `json:"id"`
	Adapter   string          `json:"adapter"`
	User      string          `json:"user"`               // canonical key (email or email · org/workspace)
	Email     string          `json:"email,omitempty"`    // extracted email when available
	Alias     string          `json:"alias,omitempty"`    // user custom nickname
	Plan      string          `json:"plan,omitempty"`     // Plus | Pro | Team | Max | API Key
	Until     *time.Time      `json:"until,omitempty"`    // subscription active until
	Source    string          `json:"source,omitempty"`   // live | oauth | magpie | setup-token | api-key
	AuthKind  string          `json:"authKind,omitempty"` // oauth | setup_token | api_key | profile
	InPool    bool            `json:"inPool"`             // participates in auto-switch pool
	Lapsed    string          `json:"lapsed,omitempty"`   // non-empty if auth expired/refused
	SeenAt    time.Time       `json:"seenAt"`
	UpdatedAt time.Time       `json:"updatedAt"`
	Auth      json.RawMessage `json:"auth,omitempty"`      // secret credential payload
	Profile   json.RawMessage `json:"profile,omitempty"`   // auxiliary profile JSON (e.g. Claude oauthAccount / Gemini google_accounts)
	LastQuota *AccountQuota   `json:"lastQuota,omitempty"` // last known quota snapshot persisted across restarts
}

// AccountView is the secret-free public view returned by REST APIs and CLI --json.
type AccountView struct {
	ID        string        `json:"id"`
	Adapter   string        `json:"adapter"`
	User      string        `json:"user"`
	Email     string        `json:"email,omitempty"`
	Alias     string        `json:"alias"`
	Plan      string        `json:"plan,omitempty"`
	Until     *time.Time    `json:"until,omitempty"`
	Source    string        `json:"source,omitempty"`
	AuthKind  string        `json:"authKind"`
	Active    bool          `json:"active"`
	InPool    bool          `json:"inPool"`
	Lapsed    string        `json:"lapsed,omitempty"`
	SeenAt    time.Time     `json:"seenAt"`
	UpdatedAt time.Time     `json:"updatedAt"`
	Quota     *AccountQuota `json:"quota,omitempty"`

	PreviousLogin bool `json:"previousLogin,omitempty"`
}

// APIProviderKey stores one secret API key under an APIProvider inside accounts.json (0600).
// APIKey is NEVER exposed in public views or HTTP responses.
type APIProviderKey struct {
	ID        string    `json:"id"`
	Alias     string    `json:"alias"`
	APIKey    string    `json:"apiKey"`
	Active    bool      `json:"active"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// APIProviderKeyProbe holds the latest cached balance or connectivity check for a provider key.
type APIProviderKeyProbe struct {
	Windows   []QuotaWindow `json:"windows,omitempty"`
	Status    string        `json:"status,omitempty"`  // e.g. "连通 · 120ms"
	Balance   string        `json:"balance,omitempty"` // e.g. "¥42.80" / "$18.50"
	Error     string        `json:"error,omitempty"`
	Invalid   bool          `json:"invalid,omitempty"` // true on 401/403
	LatencyMs int64         `json:"latencyMs,omitempty"`
	ReadAt    *time.Time    `json:"readAt,omitempty"`
}

// APIProvider represents a shared upstream API provider (e.g. DeepSeek, ZAI, OpenRouter, custom gateway)
// stored in accounts.json and selectively synced into BYOK CLIs (Pi, DeepSeek DSH, OpenCode).
type APIProvider struct {
	ID        string           `json:"id"`
	Preset    string           `json:"preset"` // deepseek | zai | openrouter | anthropic | openai | kimi | gemini | custom
	Name      string           `json:"name"`
	Protocol  string           `json:"protocol"` // openai-completions | anthropic-messages
	BaseURL   string           `json:"baseUrl"`
	NativeKey string           `json:"nativeKey,omitempty"` // optional host auth.json key name (e.g. "zai-coding-cn")
	Models    []string         `json:"models,omitempty"`
	Targets   map[string]bool  `json:"targets,omitempty"` // adapterID -> synced
	Keys      []APIProviderKey `json:"keys"`
	CreatedAt time.Time        `json:"createdAt"`
	UpdatedAt time.Time        `json:"updatedAt"`
}

// APIProviderKeyView is the secret-free public view of an APIProviderKey.
type APIProviderKeyView struct {
	ID        string               `json:"id"`
	BindingID string               `json:"bindingId"` // "provkey:<providerId>:<keyId>" for member binding
	Alias     string               `json:"alias"`
	MaskedKey string               `json:"maskedKey"`
	Active    bool                 `json:"active"`
	CreatedAt time.Time            `json:"createdAt"`
	UpdatedAt time.Time            `json:"updatedAt"`
	Probe     *APIProviderKeyProbe `json:"probe,omitempty"`
}

// APIProviderView is the secret-free public view of an APIProvider.
type APIProviderView struct {
	ID        string               `json:"id"`
	Preset    string               `json:"preset"`
	Name      string               `json:"name"`
	Protocol  string               `json:"protocol"`
	BaseURL   string               `json:"baseUrl"`
	Models    []string             `json:"models"`
	Targets   map[string]bool      `json:"targets"`
	Keys      []APIProviderKeyView `json:"keys"`
	CreatedAt time.Time            `json:"createdAt"`
	UpdatedAt time.Time            `json:"updatedAt"`
}

// APIProviderPreset describes a built-in provider template for quick setup in UI/CLI.
type APIProviderPreset struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Protocol       string   `json:"protocol"`
	DefaultBaseURL string   `json:"defaultBaseUrl"`
	KeyPlaceholder string   `json:"keyPlaceholder"`
	DefaultModels  []string `json:"defaultModels,omitempty"`
	SupportsQuota  bool     `json:"supportsQuota"`
}

// APIProviderTarget describes a built-in CLI harness that can receive synced API providers.
type APIProviderTarget struct {
	Unavailable        bool   `json:"unavailable,omitempty"`
	UnavailableReason  string `json:"unavailableReason,omitempty"`
	UnavailableCommand string `json:"unavailableCommand,omitempty"`
	ID                 string `json:"id"`
	Label              string `json:"label"`
	Installed          bool   `json:"installed"`
	ConfigHint         string `json:"configHint,omitempty"`
}

// CreateAPIProviderRequest creates a new shared API provider with its initial API key.
type CreateAPIProviderRequest struct {
	Preset   string          `json:"preset"`
	Name     string          `json:"name"`
	Protocol string          `json:"protocol"`
	BaseURL  string          `json:"baseUrl"`
	Models   []string        `json:"models,omitempty"`
	Targets  map[string]bool `json:"targets,omitempty"`
	KeyAlias string          `json:"keyAlias,omitempty"`
	APIKey   string          `json:"apiKey"`
}

// UpdateAPIProviderRequest updates metadata, endpoint, models, or sync targets of an APIProvider.
type UpdateAPIProviderRequest struct {
	Name     *string         `json:"name,omitempty"`
	Protocol *string         `json:"protocol,omitempty"`
	BaseURL  *string         `json:"baseUrl,omitempty"`
	Models   *[]string       `json:"models,omitempty"`
	Targets  map[string]bool `json:"targets,omitempty"`
}

// AddAPIProviderKeyRequest adds an additional API key to an existing APIProvider.
type AddAPIProviderKeyRequest struct {
	Alias  string `json:"alias"`
	APIKey string `json:"apiKey"`
	Active bool   `json:"active"`
}

// UpdateAPIProviderKeyRequest updates an API key's alias, secret, or default active status.
type UpdateAPIProviderKeyRequest struct {
	Alias  *string `json:"alias,omitempty"`
	APIKey *string `json:"apiKey,omitempty"`
	Active *bool   `json:"active,omitempty"`
}

// VaultFile is the root JSON persisted at <dataDir>/accounts.json.
type VaultFile struct {
	Version         int                 `json:"version"`
	AutoSwitch      map[string]bool     `json:"autoSwitch,omitempty"`
	Accounts        []Account           `json:"accounts"`
	DismissedLive   map[string]string   `json:"dismissedLive,omitempty"` // host-discovered account ID -> adapter explicitly removed from vault
	ProvidersSeeded bool                `json:"providersSeeded,omitempty"`
	Providers       []APIProvider       `json:"providers,omitempty"`
	ProviderApplied map[string][]string `json:"providerApplied,omitempty"` // targetAdapter -> owned native keys/slugs
}

// ListSnapshot is the full response payload for GET /api/v1/accounts.
type ListSnapshot struct {
	Adapters          []AdapterCapability `json:"adapters"`
	Accounts          []AccountView       `json:"accounts"`
	Providers         []APIProviderView   `json:"providers"`
	ProviderPresets   []APIProviderPreset `json:"providerPresets"`
	ProviderTargets   []APIProviderTarget `json:"providerTargets"`
	AutoSwitch        map[string]bool     `json:"autoSwitch"`
	DismissedLive     map[string]int      `json:"dismissedLive,omitempty"`
	MagpieAvailable   bool                `json:"magpieAvailable"`
	MagpieImportCount int                 `json:"magpieImportCount"`
}

// ImportResult reports the outcome of importing accounts from Magpie or a file.
type ImportResult struct {
	Imported int      `json:"imported"`
	Skipped  int      `json:"skipped"`
	Names    []string `json:"names,omitempty"`
}

// UpdatePatch holds optional editable metadata fields for PATCH /api/v1/accounts/{id}.
type UpdatePatch struct {
	Alias  *string `json:"alias,omitempty"`
	InPool *bool   `json:"inPool,omitempty"`
}

// DisplayAlias returns the user's custom alias, falling back to user/email.
func (a Account) DisplayAlias() string {
	if a.Alias != "" {
		return a.Alias
	}
	if a.User != "" {
		return a.User
	}
	if a.Email != "" {
		return a.Email
	}
	return a.ID
}
