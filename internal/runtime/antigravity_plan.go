package runtime

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
)

const (
	// DefaultAntigravityCodeAssistBaseURL is the primary Cloud Code Assist endpoint used by `agy`.
	DefaultAntigravityCodeAssistBaseURL = "https://daily-cloudcode-pa.googleapis.com"
	// FallbackAntigravityCodeAssistBaseURL is tried if the primary endpoint is unreachable or returns 5xx.
	FallbackAntigravityCodeAssistBaseURL = "https://cloudcode-pa.googleapis.com"
)

// DecodeGoKeyringValue decodes go-keyring prefixed payloads ("go-keyring-base64:" /
// "go-keyring-encoded:") into their raw bytes, returning trimmed bytes as-is otherwise.
func DecodeGoKeyringValue(raw string) []byte {
	v := strings.TrimSpace(raw)
	switch {
	case strings.HasPrefix(v, "go-keyring-base64:"):
		b, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(v, "go-keyring-base64:"))
		if err == nil {
			return bytes.TrimSpace(b)
		}
	case strings.HasPrefix(v, "go-keyring-encoded:"):
		b, err := hex.DecodeString(strings.TrimPrefix(v, "go-keyring-encoded:"))
		if err == nil {
			return bytes.TrimSpace(b)
		}
	}
	return []byte(v)
}

// ExtractAntigravityAccessToken extracts the OAuth access token from an Antigravity
// credential payload (keyring-encoded or raw JSON).
func ExtractAntigravityAccessToken(raw []byte) string {
	decoded := DecodeGoKeyringValue(string(raw))
	if len(decoded) == 0 {
		return ""
	}
	var doc struct {
		Token *struct {
			AccessToken string `json:"access_token"`
		} `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if json.Unmarshal(decoded, &doc) != nil {
		return ""
	}
	if doc.Token != nil && strings.TrimSpace(doc.Token.AccessToken) != "" {
		return strings.TrimSpace(doc.Token.AccessToken)
	}
	return strings.TrimSpace(doc.AccessToken)
}

type antigravityTierInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// NormalizeAntigravityPlan derives a concise user-facing plan label from a
// Cloud Code Assist loadCodeAssist response, prioritizing paidTier over currentTier.
func NormalizeAntigravityPlan(paidID, paidName, currentID, currentName string, isWorkspace bool) string {
	if p := formatAntigravityPaidTier(paidID, paidName); p != "" {
		return p
	}
	curID := strings.ToLower(strings.TrimSpace(currentID))
	curName := strings.TrimSpace(currentName)
	switch curID {
	case "free-tier", "legacy-tier":
		if isWorkspace {
			return "Workspace"
		}
		if curName != "" && !strings.EqualFold(curName, "Antigravity") && !strings.EqualFold(curName, "Gemini Code Assist") {
			return curName
		}
		return "Free"
	case "standard-tier":
		if curName != "" && !strings.EqualFold(curName, "Antigravity") {
			return curName
		}
		return "Standard"
	case "enterprise-tier":
		if curName != "" && !strings.EqualFold(curName, "Antigravity") {
			return curName
		}
		return "Enterprise"
	}
	if curName != "" && !strings.EqualFold(curName, "Antigravity") {
		return curName
	}
	if curID != "" {
		return curID
	}
	if isWorkspace {
		return "Workspace"
	}
	return ""
}

func formatAntigravityPaidTier(id, name string) string {
	if trimmed := strings.TrimSpace(name); trimmed != "" {
		return trimmed
	}
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "g1-ultra-tier":
		return "Google AI Ultra"
	case "g1-pro-tier":
		return "Google AI Pro"
	case "g1-plus-tier":
		return "Google AI Plus"
	default:
		return strings.TrimSpace(id)
	}
}

// FetchAntigravityPlan queries Google Cloud Code Assist loadCodeAssist with an Antigravity
// OAuth access token and returns the normalized subscription plan name (e.g. "Google AI Ultra",
// "Google AI Pro", "Free"). When baseURL is empty, it queries the official Antigravity primary
// endpoint and falls back to the standard endpoint on transport errors or 5xx responses.
func FetchAntigravityPlan(ctx context.Context, client *http.Client, baseURL, accessToken string) (string, error) {
	accessToken = strings.TrimSpace(accessToken)
	if client == nil || accessToken == "" {
		return "", errors.New("missing Antigravity HTTP client or access token")
	}

	endpoints := []string{strings.TrimRight(strings.TrimSpace(baseURL), "/")}
	if endpoints[0] == "" {
		endpoints = []string{DefaultAntigravityCodeAssistBaseURL, FallbackAntigravityCodeAssistBaseURL}
	}

	var lastErr error
	for idx, base := range endpoints {
		plan, status, err := fetchAntigravityPlanOnce(ctx, client, base, accessToken)
		if err == nil {
			return plan, nil
		}
		lastErr = err
		// Do not retry auth/client errors against a fallback host.
		if status >= 400 && status < 500 {
			return "", err
		}
		if idx == len(endpoints)-1 {
			break
		}
	}
	return "", lastErr
}

func fetchAntigravityPlanOnce(ctx context.Context, client *http.Client, baseURL, accessToken string) (string, int, error) {
	reqBody := map[string]any{
		"metadata": map[string]any{
			"ideType":    "ANTIGRAVITY",
			"platform":   "PLATFORM_UNSPECIFIED",
			"pluginType": "GEMINI",
		},
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1internal:loadCodeAssist", bytes.NewReader(rawBody))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("antigravity/1.6.1 (%s; %s)", runtime.GOOS, runtime.GOARCH))

	resp, err := client.Do(req)
	if err != nil {
		return "", 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", resp.StatusCode, fmt.Errorf("antigravity loadCodeAssist: HTTP %d", resp.StatusCode)
	}

	var out struct {
		PaidTier        *antigravityTierInfo `json:"paidTier"`
		CurrentTier     *antigravityTierInfo `json:"currentTier"`
		IsWorkspaceUser bool                 `json:"isWorkspaceUser"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", resp.StatusCode, err
	}
	var paidID, paidName, curID, curName string
	if out.PaidTier != nil {
		paidID = out.PaidTier.ID
		paidName = out.PaidTier.Name
	}
	if out.CurrentTier != nil {
		curID = out.CurrentTier.ID
		curName = out.CurrentTier.Name
	}
	return NormalizeAntigravityPlan(paidID, paidName, curID, curName, out.IsWorkspaceUser), resp.StatusCode, nil
}
