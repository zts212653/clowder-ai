package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

const DefaultGoogleAIUltraBaseURL = "https://generativelanguage.googleapis.com"

type GoogleAIUltraCredential struct {
	Access     string
	ExpiresAt  *time.Time
	HasRefresh bool
}

func ParsePiGoogleAIUltraAuthJSON(raw []byte) (GoogleAIUltraCredential, bool) {
	var obj map[string]json.RawMessage
	var a struct {
		Type    string  `json:"type"`
		Access  string  `json:"access"`
		Refresh string  `json:"refresh"`
		Expires float64 `json:"expires"`
	}
	if json.Unmarshal(raw, &obj) != nil || json.Unmarshal(obj["google-ai-ultra"], &a) != nil {
		return GoogleAIUltraCredential{}, false
	}
	typ := strings.ToLower(strings.TrimSpace(a.Type))
	access := strings.TrimSpace(a.Access)
	refresh := strings.TrimSpace(a.Refresh)
	if (typ != "" && typ != "oauth") || (access == "" && refresh == "") {
		return GoogleAIUltraCredential{}, false
	}
	c := GoogleAIUltraCredential{Access: access, HasRefresh: refresh != ""}
	if !math.IsNaN(a.Expires) && !math.IsInf(a.Expires, 0) && a.Expires > 0 {
		t := time.UnixMilli(int64(a.Expires)).UTC()
		c.ExpiresAt = &t
	}
	return c, true
}

type GoogleAIUltraModelUsage struct {
	ModelID        string
	UsedPercentage float64
}
type GoogleAIUltraQuota struct {
	RemainingPercent, UsedPercent float64
	ResetTime                     *time.Time
	ModelUsages                   []GoogleAIUltraModelUsage
}

func FetchGoogleAIUltraQuota(ctx context.Context, client *http.Client, baseURL, accessToken string) (GoogleAIUltraQuota, int, error) {
	var q GoogleAIUltraQuota
	if client == nil || strings.TrimSpace(accessToken) == "" || baseURL == "" {
		return q, 0, errors.New("missing Google AI Ultra client, URL or access token")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/v1alpha:getUsagePerUserQuota", nil)
	if err != nil {
		return q, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return q, 0, err
	}
	defer resp.Body.Close()
	status := resp.StatusCode
	if status != 200 {
		return q, status, fmt.Errorf("Google AI Ultra quota: HTTP %d", status)
	}
	var d struct {
		RemainingPercentage *float64
		ResetTime           *time.Time
		ModelUsages         []GoogleAIUltraModelUsage
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&d); err != nil {
		return q, status, err
	}
	p := d.RemainingPercentage
	if p == nil || math.IsNaN(*p) || math.IsInf(*p, 0) || *p < 0 || *p > 100 {
		return q, status, errors.New("missing or invalid remainingPercentage")
	}
	n := math.Round(*p * 10)
	q.RemainingPercent = n / 10
	q.UsedPercent = (1000 - n) / 10
	if d.ResetTime != nil {
		t := d.ResetTime.UTC()
		q.ResetTime = &t
	}
	if q.UsedPercent > 0 {
		for _, u := range d.ModelUsages {
			id := strings.TrimSpace(u.ModelID)
			if id == "" || math.IsNaN(u.UsedPercentage) || math.IsInf(u.UsedPercentage, 0) || u.UsedPercentage <= 0 {
				continue
			}
			q.ModelUsages = append(q.ModelUsages, GoogleAIUltraModelUsage{
				ModelID:        id,
				UsedPercentage: u.UsedPercentage,
			})
		}
		sort.Slice(q.ModelUsages, func(i, j int) bool {
			a, b := q.ModelUsages[i], q.ModelUsages[j]
			if a.UsedPercentage == b.UsedPercentage {
				return a.ModelID < b.ModelID
			}
			return a.UsedPercentage > b.UsedPercentage
		})
	}
	return q, status, nil
}
func FormatGoogleAIUltraModelUsages(usages []GoogleAIUltraModelUsage) string {
	var parts []string
	for _, u := range usages[:min(3, len(usages))] {
		parts = append(parts, fmt.Sprintf("%s %g%%", u.ModelID, math.Round(u.UsedPercentage*10)/10))
	}
	return strings.Join(parts, " · ")
}
