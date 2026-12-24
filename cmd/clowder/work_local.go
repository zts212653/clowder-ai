package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

func isLoopbackAPIURL(apiURL string) bool {
	u, err := url.Parse(strings.TrimSpace(apiURL))
	if err != nil || u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return false
	}
	return netproxy.IsLoopbackTarget(u)
}

func isMissingFromLocalRoute(status int, contentType string, body []byte) bool {
	mediaType, _, _ := mime.ParseMediaType(contentType)
	trimmed := strings.TrimSpace(string(body))
	if status == http.StatusMethodNotAllowed {
		return mediaType == "text/plain"
	}
	if status != http.StatusNotFound {
		return false
	}
	if mediaType == "text/plain" && trimmed == "404 page not found" {
		return true
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	if _, hasCode := payload["code"]; hasCode {
		return false
	}
	errMsg, ok := payload["error"].(string)
	return ok && errMsg == "api route not found" && len(payload) == 1
}

func publishWorkFromLocal(apiURL, absPath string, fields map[string]string, silent bool) ([]byte, int, string, error) {
	reqBody := map[string]any{
		"topicId": strings.TrimSpace(fields["topicId"]),
		"path":    absPath,
		"slug":    strings.TrimSpace(fields["slug"]),
		"title":   strings.TrimSpace(fields["title"]),
		"note":    strings.TrimSpace(fields["note"]),
		"agentId": strings.TrimSpace(fields["agentId"]),
		"silent":  silent,
		"open":    fields["open"] == "1",
	}
	data, err := json.Marshal(reqBody)
	if err != nil {
		return nil, 0, "", err
	}
	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works/from-local", bytes.NewReader(data))
	if err != nil {
		return nil, 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, 0, "", fmt.Errorf("publish work: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	contentType := resp.Header.Get("Content-Type")
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return body, resp.StatusCode, contentType, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, resp.StatusCode, contentType, nil
}
