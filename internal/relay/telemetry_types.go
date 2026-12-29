package relay

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
)

const (
	TelemetrySchemaVersion       = 1
	TelemetryMaxPayloadBytes     = 4096
	TelemetryMaxEnabledCLIs      = 16
	TelemetryMaxCLITokensEntries = 16

	TelemetrySettingEnabled           = "telemetry_enabled"
	TelemetrySettingInstallID         = "telemetry_install_id"
	TelemetrySettingLastSentAt        = "telemetry_last_sent_at"
	TelemetrySettingLastSentActivated = "telemetry_last_sent_activated"
)

var (
	reTelemetryUUID       = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	reTelemetrySafeIdent  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	reTelemetrySafeVer    = regexp.MustCompile(`^[A-Za-z0-9.+_-]{1,48}$`)
	reTelemetrySafeLocale = regexp.MustCompile(`^[A-Za-z0-9_-]{1,16}$`)
	reTelemetryReleaseVer = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$`)
)

// TelemetryStats holds strictly aggregated, non-identifying local usage counters.
type TelemetryStats struct {
	TopicsTotal        int64            `json:"topicsTotal"`
	ActiveTopics24h    int64            `json:"activeTopics24h"`
	ProjectsTotal      int64            `json:"projectsTotal"`
	AgentsTotal        int64            `json:"agentsTotal"`
	MessagesTotal      int64            `json:"messagesTotal"`
	AgentTurns24h      int64            `json:"agentTurns24h"`
	TokensTotal        int64            `json:"tokensTotal"`
	Tokens24h          int64            `json:"tokens24h"`
	InputTokens24h     int64            `json:"inputTokens24h"`
	OutputTokens24h    int64            `json:"outputTokens24h"`
	CacheReadTokens24h int64            `json:"cacheReadTokens24h"`
	CLITokens24h       map[string]int64 `json:"cliTokens24h,omitempty"`
}

// TelemetryPayload is the exact, inspectable JSON document sent at most once every 24h.
// It contains no IP, hostname, username, file path, prompt text, model name, or credential.
type TelemetryPayload struct {
	SchemaVersion int            `json:"schemaVersion"`
	InstallID     string         `json:"installId"`
	Version       string         `json:"version"`
	OS            string         `json:"os"`
	Arch          string         `json:"arch"`
	Mode          string         `json:"mode"`
	Locale        string         `json:"locale"`
	EnabledCLIs   []string       `json:"enabledClis"`
	Stats         TelemetryStats `json:"stats"`
}

// TelemetryStatus describes the current local telemetry preference and effective runtime state.
type TelemetryStatus struct {
	Enabled           bool   `json:"enabled"`
	EffectiveEnabled  bool   `json:"effectiveEnabled"`
	EnvDisabled       bool   `json:"envDisabled,omitempty"`
	EnvDisabledReason string `json:"envDisabledReason,omitempty"`
	PolicyDisabled    bool   `json:"policyDisabled,omitempty"`
	DevSuppressed     bool   `json:"devSuppressed,omitempty"`
	LastSentAt        string `json:"lastSentAt,omitempty"`
}

// NewTelemetryInstallID generates a random UUID v4 unrelated to hardware, account, or relay identity.
func NewTelemetryInstallID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("generate telemetry install id: %w", err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	hx := hex.EncodeToString(b[:])
	return fmt.Sprintf("%s-%s-%s-%s-%s", hx[0:8], hx[8:12], hx[12:16], hx[16:20], hx[20:32]), nil
}

// TelemetryEnvDisabled reports whether environment variables force telemetry off.
func TelemetryEnvDisabled() (bool, string) {
	if raw, ok := os.LookupEnv("DO_NOT_TRACK"); ok {
		v := strings.ToLower(strings.TrimSpace(raw))
		if v != "" && v != "0" && v != "false" {
			return true, "DO_NOT_TRACK"
		}
	}
	if raw, ok := os.LookupEnv("CLOWDER_TELEMETRY"); ok {
		v := strings.ToLower(strings.TrimSpace(raw))
		if v == "0" || v == "false" || v == "off" || v == "no" {
			return true, "CLOWDER_TELEMETRY"
		}
	}
	return false, ""
}

// TelemetryAllowDevEnv reports whether dev builds are explicitly opted into reporting (for local testing).
func TelemetryAllowDevEnv() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("CLOWDER_TELEMETRY_ALLOW_DEV")))
	return v == "1" || v == "true" || v == "yes"
}

// IsDevTelemetryVersion reports whether version looks like a local dev/dirty build
// rather than a tagged release or prerelease (e.g. v2.1.0, v2.1.0-beta.1).
func IsDevTelemetryVersion(version string) bool {
	v := strings.TrimSpace(version)
	if v == "" {
		return true
	}
	low := strings.ToLower(v)
	if low == "dev" || strings.HasPrefix(low, "dev-") || strings.HasPrefix(low, "dev.") || strings.Contains(low, "dirty") {
		return true
	}
	if strings.Contains(low, "-g") && len(strings.Split(low, "-")) >= 3 {
		return true
	}
	return !reTelemetryReleaseVer.MatchString(v)
}

// IsTestTelemetryVersion reports whether version is a local dev build or synthetic test tag
// (e.g. "dev", "v2.9.9-test", "v0.0.0-test.1").
func IsTestTelemetryVersion(version string) bool {
	if IsDevTelemetryVersion(version) {
		return true
	}
	low := strings.ToLower(strings.TrimSpace(version))
	idx := strings.IndexByte(low, '-')
	if idx < 0 {
		return false
	}
	pre := low[idx+1:]
	for _, part := range strings.FieldsFunc(pre, func(r rune) bool { return r == '.' || r == '-' || r == '_' }) {
		if part == "test" || strings.HasPrefix(part, "test") {
			return true
		}
	}
	return false
}

// IsTestTelemetryRecord reports whether a telemetry payload or persisted row belongs to
// a dev/test build or synthetic test harness (such as an instance with the mock adapter).
func IsTestTelemetryRecord(version string, enabledCLIs []string) bool {
	if IsTestTelemetryVersion(version) {
		return true
	}
	for _, raw := range enabledCLIs {
		if strings.EqualFold(strings.TrimSpace(raw), "mock") {
			return true
		}
	}
	return false
}

// IsTelemetryActivated reports whether aggregated usage stats reflect real conversation activity.
func IsTelemetryActivated(s TelemetryStats) bool {
	return s.MessagesTotal > 0 || s.TokensTotal > 0
}

// NormalizeTelemetryPayload validates and canonicalizes an inbound or outbound payload.
func NormalizeTelemetryPayload(p TelemetryPayload) (TelemetryPayload, error) {
	if p.SchemaVersion == 0 {
		p.SchemaVersion = TelemetrySchemaVersion
	}
	if p.SchemaVersion != TelemetrySchemaVersion {
		return TelemetryPayload{}, errors.New("unsupported telemetry schemaVersion")
	}

	p.InstallID = strings.ToLower(strings.TrimSpace(p.InstallID))
	if !reTelemetryUUID.MatchString(p.InstallID) {
		return TelemetryPayload{}, errors.New("invalid installId: must be UUID")
	}

	p.Version = strings.TrimSpace(p.Version)
	if !reTelemetrySafeVer.MatchString(p.Version) {
		return TelemetryPayload{}, errors.New("invalid version")
	}

	p.OS = strings.ToLower(strings.TrimSpace(p.OS))
	if !reTelemetrySafeIdent.MatchString(p.OS) {
		return TelemetryPayload{}, errors.New("invalid os")
	}

	p.Arch = strings.ToLower(strings.TrimSpace(p.Arch))
	if !reTelemetrySafeIdent.MatchString(p.Arch) {
		return TelemetryPayload{}, errors.New("invalid arch")
	}

	p.Mode = strings.ToLower(strings.TrimSpace(p.Mode))
	if p.Mode != "desktop" && p.Mode != "cli" {
		p.Mode = "cli"
	}

	p.Locale = strings.TrimSpace(p.Locale)
	if p.Locale != "" && !reTelemetrySafeLocale.MatchString(p.Locale) {
		p.Locale = ""
	}

	p.EnabledCLIs = sanitizeTelemetryIdentList(p.EnabledCLIs, TelemetryMaxEnabledCLIs)
	p.Stats = sanitizeTelemetryStats(p.Stats)
	return p, nil
}

func sanitizeTelemetryIdentList(in []string, max int) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		id := strings.ToLower(strings.TrimSpace(raw))
		if !reTelemetrySafeIdent.MatchString(id) {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	sort.Strings(out)
	if len(out) > max {
		out = out[:max]
	}
	return out
}

func clampTelemetryNonNeg(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func sanitizeTelemetryStats(s TelemetryStats) TelemetryStats {
	s.TopicsTotal = clampTelemetryNonNeg(s.TopicsTotal)
	s.ActiveTopics24h = clampTelemetryNonNeg(s.ActiveTopics24h)
	s.ProjectsTotal = clampTelemetryNonNeg(s.ProjectsTotal)
	s.AgentsTotal = clampTelemetryNonNeg(s.AgentsTotal)
	s.MessagesTotal = clampTelemetryNonNeg(s.MessagesTotal)
	s.AgentTurns24h = clampTelemetryNonNeg(s.AgentTurns24h)
	s.TokensTotal = clampTelemetryNonNeg(s.TokensTotal)
	s.Tokens24h = clampTelemetryNonNeg(s.Tokens24h)
	s.InputTokens24h = clampTelemetryNonNeg(s.InputTokens24h)
	s.OutputTokens24h = clampTelemetryNonNeg(s.OutputTokens24h)
	s.CacheReadTokens24h = clampTelemetryNonNeg(s.CacheReadTokens24h)

	if len(s.CLITokens24h) == 0 {
		s.CLITokens24h = nil
		return s
	}
	keys := make([]string, 0, len(s.CLITokens24h))
	cleaned := make(map[string]int64, len(s.CLITokens24h))
	for rawKey, val := range s.CLITokens24h {
		if val <= 0 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(rawKey))
		if !reTelemetrySafeIdent.MatchString(k) {
			continue
		}
		cleaned[k] += val
	}
	for k := range cleaned {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if len(keys) > TelemetryMaxCLITokensEntries {
		keys = keys[:TelemetryMaxCLITokensEntries]
	}
	if len(keys) == 0 {
		s.CLITokens24h = nil
		return s
	}
	out := make(map[string]int64, len(keys))
	for _, k := range keys {
		out[k] = cleaned[k]
	}
	s.CLITokens24h = out
	return s
}
