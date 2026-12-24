package websearch

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
)

type codexAuthFile struct {
	Tokens struct {
		IDToken      string `json:"id_token"`
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		AccountID    string `json:"account_id"`
	} `json:"tokens"`
}

// SetCodexAuthProvider registers a dynamic Codex credential lookup (e.g. from the multi-account vault)
// so built-in web search prefers the active Codex account and falls back to another valid account.
func (s *Service) SetCodexAuthProvider(fn func(ctx context.Context) (accessToken, accountID, email string, ok bool)) {
	s.mu.Lock()
	s.codexAuthFn = fn
	s.mu.Unlock()
}

func (s *Service) readCodexAuth() (accessToken, accountID, email string, ok bool) {
	s.mu.Lock()
	provider := s.codexAuthFn
	s.mu.Unlock()
	if provider != nil {
		if tok, aid, em, found := provider(context.Background()); found {
			return tok, aid, em, true
		}
	}
	home := ""
	if s.codexHomeFn != nil {
		home = s.codexHomeFn()
	}
	if home == "" {
		return "", "", "", false
	}
	raw, err := os.ReadFile(filepath.Join(home, "auth.json"))
	if err != nil {
		return "", "", "", false
	}
	var auth codexAuthFile
	if json.Unmarshal(raw, &auth) != nil || strings.TrimSpace(auth.Tokens.AccessToken) == "" {
		return "", "", "", false
	}
	email = extractJWTEmail(auth.Tokens.IDToken)
	return strings.TrimSpace(auth.Tokens.AccessToken), strings.TrimSpace(auth.Tokens.AccountID), email, true
}

func (s *Service) probeCodexAuth() (bool, string) {
	_, _, email, ok := s.readCodexAuth()
	return ok, email
}

func extractJWTEmail(jwt string) string {
	parts := strings.Split(jwt, ".")
	if len(parts) < 2 {
		return ""
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims map[string]any
	if json.Unmarshal(b, &claims) != nil {
		return ""
	}
	if email, ok := claims["email"].(string); ok {
		return email
	}
	return ""
}

type codexSearchReply struct {
	Output  *string `json:"output"`
	Results []struct {
		RefID   string `json:"ref_id"`
		Title   string `json:"title"`
		URL     string `json:"url"`
		Snippet string `json:"snippet"`
	} `json:"results"`
}

// searchCodex queries ChatGPT's Codex backend search endpoint (/alpha/search)
// using the local ~/.codex/auth.json OAuth token. It spends zero model tokens
// and does not consume Codex's 5-hour model usage window.
func (s *Service) searchCodex(ctx context.Context, req SearchRequest, count int) ([]SearchResult, error) {
	accessToken, accountID, _, ok := s.readCodexAuth()
	if !ok {
		return nil, errors.New("codex auth.json not found")
	}

	queryItem := map[string]any{"q": req.Query}
	if req.RecencyDays > 0 {
		queryItem["recency"] = req.RecencyDays
	}
	if len(req.AllowedDomains) > 0 {
		queryItem["domains"] = req.AllowedDomains
	}

	settingsBody := map[string]any{
		"allowed_callers":     []string{"direct"},
		"external_web_access": true,
	}
	filters := map[string]any{}
	if len(req.AllowedDomains) > 0 {
		filters["allowed_domains"] = req.AllowedDomains
	}
	if len(req.BlockedDomains) > 0 {
		filters["blocked_domains"] = req.BlockedDomains
	}
	if len(filters) > 0 {
		settingsBody["filters"] = filters
	}

	payload, _ := json.Marshal(map[string]any{
		"id":                uuid.NewString(),
		"model":             "gpt-5",
		"commands":          map[string]any{"search_query": []map[string]any{queryItem}},
		"settings":          settingsBody,
		"max_output_tokens": 10000,
	})

	endpoint := strings.TrimRight(s.codexBaseURL, "/") + "/alpha/search"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+accessToken)
	if accountID != "" {
		httpReq.Header.Set("ChatGPT-Account-Id", accountID)
	}
	httpReq.Header.Set("originator", "codex_cli_rs")
	httpReq.Header.Set("User-Agent", "codex_cli_rs/0.143.0 (Mac OS; arm64)")

	resp, err := s.doContext(ctx, httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("codex search HTTP %d: %s", resp.StatusCode, clipRunes(strings.TrimSpace(string(body)), 180))
	}

	var parsed codexSearchReply
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("codex search parse error: %w", err)
	}

	results := parseCodexSearchReply(parsed, count)
	if len(results) == 0 {
		return nil, errors.New("codex search returned no results")
	}
	return results, nil
}

func parseCodexSearchReply(out codexSearchReply, limit int) []SearchResult {
	type refInfo struct{ title, url, snippet string }
	byRef := make(map[string]refInfo, len(out.Results))
	for _, r := range out.Results {
		if r.RefID != "" && r.URL != "" {
			byRef[r.RefID] = refInfo{r.Title, r.URL, r.Snippet}
		}
	}

	var results []SearchResult
	seenURL := map[string]bool{}

	if out.Output != nil && strings.TrimSpace(*out.Output) != "" {
		for _, block := range splitCodexBlocks(*out.Output) {
			head, rest, _ := strings.Cut(strings.TrimSpace(block), "\n")
			title, link := head, ""
			if i := strings.LastIndex(head, " ("); i >= 0 && strings.HasSuffix(head, ")") {
				title, link = head[:i], head[i+2:len(head)-1]
			}
			ref := ""
			if i := strings.Index(rest, "\ue202"); i >= 0 {
				if j := strings.Index(rest[i:], "\ue201"); j >= 0 {
					ref = rest[i+len("\ue202") : i+j]
					rest = rest[i+j+len("\ue201"):]
				}
			}
			rest = strings.TrimSpace(rest)
			if strings.HasPrefix(rest, "[wordlim:") {
				if _, after, ok := strings.Cut(rest, "]"); ok {
					rest = after
				}
			}
			snippet := cleanPlain(strings.Map(dropPrivateUse, rest))
			if info, ok := byRef[ref]; ok {
				title = cmp.Or(strings.TrimSpace(info.title), title)
				link = cmp.Or(strings.TrimSpace(info.url), link)
				if snippet == "" {
					snippet = cleanPlain(info.snippet)
				}
			}
			if !strings.HasPrefix(link, "http://") && !strings.HasPrefix(link, "https://") {
				continue
			}
			if seenURL[link] {
				continue
			}
			seenURL[link] = true
			title = cleanPlain(title)
			if title == "" {
				title = link
			}
			results = append(results, SearchResult{
				Title:   title,
				URL:     link,
				Snippet: clipRunes(snippet, maxSnippetRunes),
			})
			if len(results) >= limit {
				return results
			}
		}
	}

	// Fallback: use structured results array directly if output text was empty or lacked URLs
	for _, r := range out.Results {
		link := strings.TrimSpace(r.URL)
		if (!strings.HasPrefix(link, "http://") && !strings.HasPrefix(link, "https://")) || seenURL[link] {
			continue
		}
		seenURL[link] = true
		title := cmp.Or(cleanPlain(r.Title), link)
		results = append(results, SearchResult{
			Title:   title,
			URL:     link,
			Snippet: clipRunes(cleanPlain(r.Snippet), maxSnippetRunes),
		})
		if len(results) >= limit {
			break
		}
	}
	return results
}

func splitCodexBlocks(output string) []string {
	dashes := strings.Repeat("-", 80) + "\n"
	var blocks []string
	from, at := 0, 0
	for {
		i := strings.Index(output[at:], dashes)
		if i < 0 {
			break
		}
		i += at
		at = i + len(dashes)
		if i > 0 && output[i-1] == '-' {
			continue
		}
		blocks = append(blocks, output[from:i])
		from = at
	}
	return append(blocks, output[from:])
}

func dropPrivateUse(r rune) rune {
	if r >= 0xe000 && r <= 0xf8ff {
		return -1
	}
	return r
}
