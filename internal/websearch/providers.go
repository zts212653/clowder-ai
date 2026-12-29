package websearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
)

var (
	// ErrInvalidQuery indicates a search request with an empty or whitespace-only query.
	ErrInvalidQuery = errors.New("query is required")
	// ErrUnknownSource indicates a search request targeting an unknown/unconfigured sourceId.
	ErrUnknownSource = errors.New("unknown search source")
)

// Search executes a web search across enabled backends in user-configured priority order
// (defaulting to Codex subscription search -> custom APIs -> Context.dev -> You.com).
// When req.SourceID is set, only that single source is queried directly (used for per-source testing).
func (s *Service) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	req.Query = strings.TrimSpace(req.Query)
	if req.Query == "" {
		return SearchResponse{}, ErrInvalidQuery
	}
	cfg := s.Config()
	count := req.Count
	if count <= 0 {
		count = cfg.DefaultCount
	}
	if count > MaxCount {
		count = MaxCount
	}

	scopedQuery := applyDomainQuery(req.Query, req.AllowedDomains, req.BlockedDomains)
	apiByID := make(map[string]SearchAPI, len(cfg.APIs))
	for _, a := range cfg.APIs {
		apiByID[a.ID] = a
	}

	start := time.Now()

	// Targeted single-source connectivity test
	if targetID := strings.TrimSpace(req.SourceID); targetID != "" {
		return s.searchSingleSource(ctx, targetID, req, scopedQuery, count, apiByID, start)
	}

	var errs []string
	for _, id := range cfg.Order {
		resp, errMsg, ok := s.tryOrderedSource(ctx, id, cfg, apiByID, req, scopedQuery, count, start)
		if ok {
			return resp, nil
		}
		if errMsg != "" {
			errs = append(errs, errMsg)
		}
	}

	if len(errs) == 0 {
		return SearchResponse{}, errors.New("no web search backend is enabled")
	}
	combined := strings.Join(errs, "; ")
	applog.Warn("websearch", "search.failed", "query", applog.Clip(req.Query, 80), "dur", time.Since(start), "err", combined)
	return SearchResponse{}, fmt.Errorf("all web search backends failed: %s", combined)
}

func (s *Service) tryOrderedSource(
	ctx context.Context,
	id string,
	cfg Config,
	apiByID map[string]SearchAPI,
	req SearchRequest,
	scopedQuery string,
	count int,
	start time.Time,
) (SearchResponse, string, bool) {
	var (
		sourceLabel string
		errPrefix   string
		res         []SearchResult
		err         error
	)
	switch id {
	case SourceIDCodex:
		if !cfg.CodexEnabled {
			return SearchResponse{}, "", false
		}
		if ok, _ := s.probeCodexAuth(); !ok {
			return SearchResponse{}, "", false
		}
		sourceLabel, errPrefix = "Codex 订阅搜索", "Codex"
		res, err = s.searchCodex(ctx, req, count)
	case SourceIDContext:
		if !cfg.ContextDevEnabled {
			return SearchResponse{}, "", false
		}
		sourceLabel, errPrefix = "Context.dev (免 Key)", "Context.dev"
		res, err = s.searchContextDev(ctx, scopedQuery, count)
	case SourceIDYou:
		if !cfg.YouFreeEnabled {
			return SearchResponse{}, "", false
		}
		sourceLabel, errPrefix = "You.com (免 Key)", "You.com"
		res, err = s.searchYouFree(ctx, scopedQuery, count)
	default:
		apiCfg, ok := apiByID[id]
		if !ok || apiCfg.Off {
			return SearchResponse{}, "", false
		}
		if apiCfg.Vendor != "searxng" && apiCfg.Key == "" {
			return SearchResponse{}, "", false
		}
		if apiCfg.Vendor == "searxng" && apiCfg.URL == "" {
			return SearchResponse{}, "", false
		}
		sourceLabel = vendorLabel(apiCfg.Vendor)
		errPrefix = sourceLabel
		res, err = s.searchCustomAPI(ctx, apiCfg, scopedQuery, count)
	}
	if err == nil && len(res) > 0 {
		return SearchResponse{
			Query:     req.Query,
			Source:    sourceLabel,
			ElapsedMs: time.Since(start).Milliseconds(),
			Results:   res,
		}, "", true
	}
	if err != nil {
		return SearchResponse{}, errPrefix + ": " + err.Error(), false
	}
	return SearchResponse{}, "", false
}

func (s *Service) searchSingleSource(
	ctx context.Context,
	sourceID string,
	req SearchRequest,
	scopedQuery string,
	count int,
	apiByID map[string]SearchAPI,
	start time.Time,
) (SearchResponse, error) {
	var (
		label string
		res   []SearchResult
		err   error
	)
	switch sourceID {
	case SourceIDCodex:
		label = "Codex 订阅搜索"
		if ok, _ := s.probeCodexAuth(); !ok {
			return SearchResponse{}, errors.New("未检测到 ~/.codex/auth.json 登录态")
		}
		res, err = s.searchCodex(ctx, req, count)
	case SourceIDContext:
		label = "Context.dev (免 Key)"
		res, err = s.searchContextDev(ctx, scopedQuery, count)
	case SourceIDYou:
		label = "You.com (免 Key)"
		res, err = s.searchYouFree(ctx, scopedQuery, count)
	default:
		apiCfg, ok := apiByID[sourceID]
		if !ok {
			return SearchResponse{}, fmt.Errorf("%w: %s", ErrUnknownSource, sourceID)
		}
		label = vendorLabel(apiCfg.Vendor)
		if apiCfg.Vendor == "searxng" && apiCfg.URL == "" {
			return SearchResponse{}, errors.New("请先填写 SearXNG 实例 URL")
		}
		if apiCfg.Vendor != "searxng" && apiCfg.Key == "" {
			return SearchResponse{}, fmt.Errorf("请先填写 %s API Key", label)
		}
		res, err = s.searchCustomAPI(ctx, apiCfg, scopedQuery, count)
	}
	if err != nil {
		return SearchResponse{}, fmt.Errorf("%s: %w", label, err)
	}
	if len(res) == 0 {
		return SearchResponse{}, fmt.Errorf("%s 未返回结果", label)
	}
	return SearchResponse{
		Query:     req.Query,
		Source:    label,
		ElapsedMs: time.Since(start).Milliseconds(),
		Results:   res,
	}, nil
}

func applyDomainQuery(query string, allowed, blocked []string) string {
	var out strings.Builder
	out.WriteString(query)
	for _, d := range allowed {
		d = strings.TrimSpace(d)
		if d != "" {
			out.WriteString(" site:")
			out.WriteString(d)
		}
	}
	for _, d := range blocked {
		d = strings.TrimSpace(d)
		if d != "" {
			out.WriteString(" -site:")
			out.WriteString(d)
		}
	}
	return out.String()
}

func (s *Service) searchContextDev(ctx context.Context, query string, count int) ([]SearchResult, error) {
	payload, _ := json.Marshal(map[string]any{
		"query":      clipRunes(query, 480),
		"numResults": count,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.contextURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Clowder-AI/2.0")

	resp, err := s.doContext(ctx, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, clipRunes(strings.TrimSpace(string(body)), 160))
	}
	var out struct {
		Results []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Description string `json:"description"`
			Snippet     string `json:"snippet"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var results []SearchResult
	for _, item := range out.Results {
		if item.URL == "" {
			continue
		}
		snip := item.Description
		if snip == "" {
			snip = item.Snippet
		}
		results = append(results, SearchResult{
			Title:   cleanPlain(item.Title),
			URL:     item.URL,
			Snippet: clipRunes(cleanPlain(snip), maxSnippetRunes),
		})
		if len(results) >= count {
			break
		}
	}
	return results, nil
}

func (s *Service) searchYouFree(ctx context.Context, query string, count int) ([]SearchResult, error) {
	u, err := url.Parse(s.youFreeURL)
	if err != nil {
		return nil, err
	}
	q := u.Query()
	q.Set("query", query)
	q.Set("count", fmt.Sprint(count))
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Clowder-AI/2.0")

	resp, err := s.doContext(ctx, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, clipRunes(strings.TrimSpace(string(body)), 160))
	}
	var out struct {
		Results struct {
			Web []struct {
				Title       string   `json:"title"`
				URL         string   `json:"url"`
				Description string   `json:"description"`
				Snippets    []string `json:"snippets"`
			} `json:"web"`
		} `json:"results"`
		Hits []struct {
			Title       string   `json:"title"`
			URL         string   `json:"url"`
			Description string   `json:"description"`
			Snippets    []string `json:"snippets"`
		} `json:"hits"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var results []SearchResult
	for _, h := range out.Results.Web {
		if h.URL == "" {
			continue
		}
		snip := h.Description
		if len(h.Snippets) > 0 {
			snip = strings.Join(h.Snippets, " ")
		}
		results = append(results, SearchResult{
			Title:   cleanPlain(h.Title),
			URL:     h.URL,
			Snippet: clipRunes(cleanPlain(snip), maxSnippetRunes),
		})
		if len(results) >= count {
			return results, nil
		}
	}
	for _, h := range out.Hits {
		if h.URL == "" {
			continue
		}
		snip := h.Description
		if len(h.Snippets) > 0 {
			snip = strings.Join(h.Snippets, " ")
		}
		results = append(results, SearchResult{
			Title:   cleanPlain(h.Title),
			URL:     h.URL,
			Snippet: clipRunes(cleanPlain(snip), maxSnippetRunes),
		})
		if len(results) >= count {
			break
		}
	}
	return results, nil
}

func (s *Service) searchCustomAPI(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	switch a.Vendor {
	case "searxng":
		return s.searchSearXNG(ctx, a, query, count)
	case "tavily":
		return s.searchTavily(ctx, a, query, count)
	case "brave":
		return s.searchBrave(ctx, a, query, count)
	case "exa":
		return s.searchExa(ctx, a, query, count)
	case "jina":
		return s.searchJina(ctx, a, query, count)
	default:
		return nil, fmt.Errorf("unsupported search vendor %q", a.Vendor)
	}
}

func (s *Service) searchSearXNG(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	endpoint := strings.TrimRight(a.URL, "/")
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint += "/search"
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	q := u.Query()
	q.Set("q", query)
	q.Set("format", "json")
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if a.Key != "" {
		req.Header.Set("Authorization", "Bearer "+a.Key)
	}
	body, err := s.execJSON(ctx, req)
	if err != nil {
		return nil, err
	}
	var out struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var res []SearchResult
	for _, item := range out.Results {
		if item.URL == "" {
			continue
		}
		res = append(res, SearchResult{Title: cleanPlain(item.Title), URL: item.URL, Snippet: clipRunes(cleanPlain(item.Content), maxSnippetRunes)})
		if len(res) >= count {
			break
		}
	}
	return res, nil
}

func (s *Service) searchTavily(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	endpoint := strings.TrimRight(a.URL, "/")
	if endpoint == "" {
		endpoint = "https://api.tavily.com/search"
	} else if !strings.HasSuffix(endpoint, "/search") {
		endpoint += "/search"
	}
	payload, _ := json.Marshal(map[string]any{"query": query, "max_results": count})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.Key)
	body, err := s.execJSON(ctx, req)
	if err != nil {
		return nil, err
	}
	var out struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var res []SearchResult
	for _, item := range out.Results {
		if item.URL == "" {
			continue
		}
		res = append(res, SearchResult{Title: cleanPlain(item.Title), URL: item.URL, Snippet: clipRunes(cleanPlain(item.Content), maxSnippetRunes)})
		if len(res) >= count {
			break
		}
	}
	return res, nil
}

func (s *Service) searchBrave(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	endpoint := strings.TrimRight(a.URL, "/")
	if endpoint == "" {
		endpoint = "https://api.search.brave.com/res/v1/web/search"
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	q := u.Query()
	q.Set("q", query)
	q.Set("count", fmt.Sprint(count))
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Subscription-Token", a.Key)
	body, err := s.execJSON(ctx, req)
	if err != nil {
		return nil, err
	}
	var out struct {
		Web struct {
			Results []struct {
				Title       string `json:"title"`
				URL         string `json:"url"`
				Description string `json:"description"`
			} `json:"results"`
		} `json:"web"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var res []SearchResult
	for _, item := range out.Web.Results {
		if item.URL == "" {
			continue
		}
		res = append(res, SearchResult{Title: cleanPlain(item.Title), URL: item.URL, Snippet: clipRunes(cleanPlain(item.Description), maxSnippetRunes)})
		if len(res) >= count {
			break
		}
	}
	return res, nil
}

func (s *Service) searchExa(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	endpoint := strings.TrimRight(a.URL, "/")
	if endpoint == "" {
		endpoint = "https://api.exa.ai/search"
	}
	payload, _ := json.Marshal(map[string]any{"query": query, "numResults": count, "contents": map[string]any{"text": map[string]any{"maxCharacters": 800}}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", a.Key)
	body, err := s.execJSON(ctx, req)
	if err != nil {
		return nil, err
	}
	var out struct {
		Results []struct {
			Title string `json:"title"`
			URL   string `json:"url"`
			Text  string `json:"text"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var res []SearchResult
	for _, item := range out.Results {
		if item.URL == "" {
			continue
		}
		res = append(res, SearchResult{Title: cleanPlain(item.Title), URL: item.URL, Snippet: clipRunes(cleanPlain(item.Text), maxSnippetRunes)})
		if len(res) >= count {
			break
		}
	}
	return res, nil
}

func (s *Service) searchJina(ctx context.Context, a SearchAPI, query string, count int) ([]SearchResult, error) {
	endpoint := strings.TrimRight(a.URL, "/")
	if endpoint == "" {
		endpoint = "https://s.jina.ai/"
	}
	payload, _ := json.Marshal(map[string]any{"q": query, "num": count})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Respond-With", "no-content")
	req.Header.Set("Authorization", "Bearer "+a.Key)
	body, err := s.execJSON(ctx, req)
	if err != nil {
		return nil, err
	}
	var out struct {
		Data []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Description string `json:"description"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	var res []SearchResult
	for _, item := range out.Data {
		if item.URL == "" {
			continue
		}
		res = append(res, SearchResult{Title: cleanPlain(item.Title), URL: item.URL, Snippet: clipRunes(cleanPlain(item.Description), maxSnippetRunes)})
		if len(res) >= count {
			break
		}
	}
	return res, nil
}

func (s *Service) execJSON(ctx context.Context, req *http.Request) ([]byte, error) {
	req.Header.Set("User-Agent", "Clowder-AI/2.0")
	resp, err := s.doContext(ctx, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, clipRunes(strings.TrimSpace(string(body)), 160))
	}
	return body, nil
}

func cleanPlain(s string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(s)), " ")
}

func clipRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}
