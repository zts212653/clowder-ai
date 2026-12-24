package usage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func IsOpenCodeGoURL(base string) bool {
	if strings.TrimSpace(base) == "" {
		return true
	}
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "opencode.ai" || strings.HasSuffix(host, ".opencode.ai")
}

var ErrGoInvalidKey = errors.New("OpenCode Go: HTTP 401")
var ErrGoForbidden = errors.New("OpenCode Go: HTTP 403")
var ErrGoEntitlement = errors.New("OpenCode Go: HTTP 403 (EntitlementError)")

func ProbeOpenCodeGoUsage(ctx context.Context, client *http.Client, baseURL, apiKey string, now time.Time) (QuotaCard, error) {
	card := QuotaCard{Provider: "opencode-go", Name: "OpenCode Go", ReadAt: &now}
	if !IsOpenCodeGoURL(baseURL) || strings.TrimSpace(apiKey) == "" {
		return card, errors.New("invalid OpenCode Go endpoint or missing key")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://opencode.ai/inference/go/v1/usage", nil)
	if err != nil {
		return card, err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	c := *client
	if _, ok := c.Transport.(*quotaRetryTransport); !ok {
		c.Transport = &quotaRetryTransport{base: c.Transport}
	}
	resp, err := c.Do(req)
	if err != nil {
		return card, fmt.Errorf("OpenCode Go: %w", err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusUnauthorized:
		return card, ErrGoInvalidKey
	case http.StatusForbidden:
		var denied struct {
			Type  string
			Error struct{ Type string }
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&denied) == nil && denied.Type == "error" && denied.Error.Type == "EntitlementError" {
			return card, ErrGoEntitlement
		}
		return card, ErrGoForbidden
	case http.StatusOK:
	default:
		return card, fmt.Errorf("OpenCode Go: HTTP %d", resp.StatusCode)
	}
	var body struct {
		Usage map[string]struct {
			Percent  *float64
			ResetsAt *time.Time
		}
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 128<<10)).Decode(&body); err != nil {
		return card, fmt.Errorf("decode OpenCode Go usage: %w", err)
	}
	for _, w := range []struct {
		id, name string
		span     int64
	}{{"rolling", "5 小时", 18000}, {"weekly", "7 天", 604800}, {"monthly", "本月", 2592000}} {
		meter := body.Usage[w.id]
		if meter.Percent == nil {
			return card, fmt.Errorf("missing OpenCode Go %s percent", w.id)
		}
		card.Windows = append(card.Windows, QuotaWindow{Name: w.name, SpanSeconds: w.span, UsedPercent: max(0, min(100, *meter.Percent)), ResetsAt: meter.ResetsAt})
	}
	return card, nil
}

func OpenCodeGoErrorMessage(err error) string {
	switch {
	case errors.Is(err, ErrGoInvalidKey):
		return "OpenCode Go API Key 无效或已失效"
	case errors.Is(err, ErrGoEntitlement), errors.Is(err, ErrGoForbidden):
		return "当前工作区未开通 OpenCode Go 订阅或 Key 无权限"
	default:
		return "OpenCode Go 额度查询失败，请稍后重试"
	}
}

func (qs *QuotaService) SetBoundOpenCodeGo(fn func(context.Context) (QuotaCard, bool)) {
	qs.mu.Lock()
	defer qs.mu.Unlock()
	qs.boundOpenCodeGo = fn
}

func (qs *QuotaService) probeOpenCodeGo(ctx context.Context, now time.Time) (QuotaCard, bool) {
	qs.mu.Lock()
	bound := qs.boundOpenCodeGo
	qs.mu.Unlock()
	if bound != nil {
		if card, handled := bound(ctx); handled {
			return card, card.Provider != ""
		}
	}
	var key string
	{
		paths := []string{}
		if dir := qs.piAgentDirFn(); dir != "" {
			paths = append(paths, filepath.Join(dir, "auth.json"))
		}
		if p := qs.openCodeAuthPathFn(); p != "" {
			if _, err := os.Stat(filepath.Join(filepath.Dir(p), "opencode.db")); os.IsNotExist(err) {
				paths = append(paths, p)
			}
		}
		for _, path := range paths {
			var doc struct {
				Go struct{ Type, Key string } `json:"opencode-go"`
			}
			raw, err := os.ReadFile(path)
			if err != nil || json.Unmarshal(raw, &doc) != nil {
				continue
			}
			if entry := doc.Go; entry.Type == "api" || entry.Type == "api_key" {
				key = strings.TrimSpace(entry.Key)
				if key != "" {
					break
				}
			}
		}
	}
	env := key == ""
	if env {
		key = strings.TrimSpace(qs.envLookupFn("OPENCODE_API_KEY"))
	}
	if key == "" {
		return QuotaCard{}, false
	}
	card, err := ProbeOpenCodeGoUsage(ctx, qs.httpClient, "", key, now)
	if env && (errors.Is(err, ErrGoEntitlement) || errors.Is(err, ErrGoForbidden)) {
		return QuotaCard{}, false
	}
	if err != nil {
		card.Error = OpenCodeGoErrorMessage(err)
		card.Windows = nil
	}
	return card, true
}
