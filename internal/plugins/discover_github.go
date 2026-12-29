package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var discoverCatalogTimeout = 8 * time.Second

func fetchDiscoverCatalog(ctx context.Context, client *http.Client, now time.Time) ([]DiscoveredPlugin, string, error) {
	rawURLs := append([]string(nil), discoverCatalogURLs...)
	if envURL := strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_CATALOG")); envURL != "" && !strings.EqualFold(envURL, "off") {
		rawURLs = append([]string{envURL}, rawURLs...)
	}
	urls := make([]string, 0, len(rawURLs))
	seen := map[string]bool{}
	for _, raw := range rawURLs {
		u := strings.TrimSpace(raw)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		urls = append(urls, u)
	}
	if len(urls) == 0 {
		return nil, "", errors.New("no catalog url configured")
	}

	timeout := discoverCatalogTimeout
	if timeout <= 0 {
		timeout = 8 * time.Second
	}
	raceCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if len(urls) == 1 {
		body, err := httpGetJSONBytes(raceCtx, client, urls[0], false)
		if err != nil {
			return nil, "", err
		}
		return parseDiscoverCatalog(body, now)
	}

	type catalogRaceResult struct {
		plugins   []DiscoveredPlugin
		generated string
		err       error
	}
	resCh := make(chan catalogRaceResult, len(urls))
	for _, u := range urls {
		target := u
		go func() {
			body, err := httpGetJSONBytes(raceCtx, client, target, false)
			if err != nil {
				resCh <- catalogRaceResult{err: err}
				return
			}
			list, gen, err := parseDiscoverCatalog(body, now)
			resCh <- catalogRaceResult{plugins: list, generated: gen, err: err}
		}()
	}

	var lastErr error
	for range urls {
		res := <-resCh
		if res.err == nil {
			cancel()
			return res.plugins, res.generated, nil
		}
		lastErr = res.err
	}
	if lastErr == nil {
		lastErr = errors.New("all catalog urls failed")
	}
	return nil, "", lastErr
}

// parseDiscoverCatalog validates a pre-aggregated discover.json payload and enforces
// security invariants: every entry's install source MUST match its GitHub repository.
func parseDiscoverCatalog(raw []byte, now time.Time) ([]DiscoveredPlugin, string, error) {
	var doc discoverCatalogDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, "", err
	}
	if doc.Version != 1 {
		return nil, "", fmt.Errorf("unsupported discover catalog version %d", doc.Version)
	}
	genTime, err := time.Parse(time.RFC3339, strings.TrimSpace(doc.Generated))
	if err != nil {
		return nil, "", fmt.Errorf("invalid catalog generated timestamp: %w", err)
	}
	if now.Sub(genTime) > discoverCatalogAge {
		return nil, "", fmt.Errorf("catalog stale (%s)", doc.Generated)
	}
	builtins := builtinIDSet()
	out := make([]DiscoveredPlugin, 0, len(doc.Plugins))
	for _, it := range doc.Plugins {
		clean, ok := sanitizeDiscoveredEntry(it, builtins)
		if !ok {
			continue
		}
		out = append(out, clean)
	}
	sortDiscoveredPlugins(out)
	return out, doc.Generated, nil
}

func sanitizeDiscoveredEntry(it DiscoveredPlugin, builtins map[string]bool) (DiscoveredPlugin, bool) {
	id := strings.ToLower(strings.TrimSpace(it.ID))
	if !validPluginIDRe.MatchString(id) || builtins[id] {
		return DiscoveredPlugin{}, false
	}
	repo := strings.TrimSpace(it.Repo)
	parts := strings.Split(repo, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" || strings.ContainsAny(repo, " \t\r\n?#\\") || strings.Contains(repo, "..") {
		return DiscoveredPlugin{}, false
	}
	sub := strings.TrimSpace(strings.ReplaceAll(it.Subpath, `\`, "/"))
	if sub != "" {
		if strings.HasPrefix(sub, "/") || strings.Contains(sub, ":") || strings.Contains(sub, "..") {
			return DiscoveredPlugin{}, false
		}
		sub = strings.TrimPrefix(path.Clean("/"+sub), "/")
		if sub == "." || strings.HasPrefix(sub, "..") {
			return DiscoveredPlugin{}, false
		}
	}
	icon := strings.TrimSpace(it.IconURL)
	if icon != "" && !strings.HasPrefix(strings.ToLower(icon), "https://") {
		icon = ""
	}
	it.ID = id
	it.Name = firstNonEmpty(strings.TrimSpace(it.Name), id)
	it.Version = firstNonEmpty(strings.TrimSpace(it.Version), "0.0.0")
	it.Kind = firstNonEmpty(strings.ToLower(strings.TrimSpace(it.Kind)), "cli-harness")
	it.Repo = repo
	// Security invariant: never trust catalog-supplied arbitrary install URLs.
	it.RepoURL = "https://github.com/" + repo
	it.Source = "https://github.com/" + repo + ".git"
	it.Subpath = sub
	it.IconURL = icon
	it.Official = strings.EqualFold(repo, OfficialPluginsRepo)
	it.SourceID = "github"
	it.SourceName = "GitHub"
	return it, true
}

type discoverGHRepo struct {
	FullName      string `json:"full_name"`
	HTMLURL       string `json:"html_url"`
	Description   string `json:"description"`
	Stars         int    `json:"stargazers_count"`
	DefaultBranch string `json:"default_branch"`
	PushedAt      string `json:"pushed_at"`
	Owner         struct {
		Login     string `json:"login"`
		AvatarURL string `json:"avatar_url"`
	} `json:"owner"`
	License *struct {
		SPDX string `json:"spdx_id"`
	} `json:"license"`
}

func searchGitHubPluginRepos(ctx context.Context, client *http.Client) ([]discoverGHRepo, error) {
	var repos []discoverGHRepo
	seen := map[string]bool{}
	for page := 1; page <= 3; page++ {
		q := url.Values{
			"q": {"topic:" + DiscoverTopic + " archived:false fork:false"}, "sort": {"stars"},
			"order": {"desc"}, "per_page": {"100"}, "page": {strconv.Itoa(page)},
		}
		searchURL := strings.TrimRight(discoverGitHubAPI, "/") + "/search/repositories?" + q.Encode()
		tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		raw, err := httpGetJSONBytes(tctx, client, searchURL, true)
		cancel()
		if err != nil {
			return nil, err
		}
		var pageDoc struct {
			Total int              `json:"total_count"`
			Items []discoverGHRepo `json:"items"`
		}
		if err := json.Unmarshal(raw, &pageDoc); err != nil {
			return nil, err
		}
		for _, it := range pageDoc.Items {
			k := strings.ToLower(strings.TrimSpace(it.FullName))
			if k == "" || seen[k] {
				continue
			}
			seen[k] = true
			repos = append(repos, it)
		}
		if len(pageDoc.Items) < 100 || len(repos) >= pageDoc.Total {
			break
		}
	}
	return repos, nil
}

func fetchDiscoverFromGitHub(ctx context.Context, client *http.Client, st *discoverState, now time.Time) ([]DiscoveredPlugin, error) {
	repos, err := searchGitHubPluginRepos(ctx, client)
	if err != nil {
		return nil, err
	}
	builtins := builtinIDSet()
	var (
		outMu sync.Mutex
		out   []DiscoveredPlugin
		wg    sync.WaitGroup
		sem   = make(chan struct{}, 8)
	)
	for _, r := range repos {
		repo := r
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			found := inspectOrCachedGHRepo(ctx, client, st, repo, builtins, now)
			outMu.Lock()
			out = append(out, found...)
			outMu.Unlock()
		}()
	}
	wg.Wait()
	sortDiscoveredPlugins(out)
	return out, nil
}

func inspectOrCachedGHRepo(ctx context.Context, client *http.Client, st *discoverState, repo discoverGHRepo, builtins map[string]bool, now time.Time) []DiscoveredPlugin {
	memoKey := strings.ToLower(repo.FullName) + "@" + repo.PushedAt
	st.mu.Lock()
	memo, hasMemo := st.repoMemo[memoKey]
	st.mu.Unlock()
	if hasMemo && !memo.soon {
		return memo.plugins
	}
	license := ""
	if repo.License != nil && repo.License.SPDX != "" && repo.License.SPDX != "NOASSERTION" {
		license = repo.License.SPDX
	}
	base := DiscoveredPlugin{
		Repo: repo.FullName, RepoURL: "https://github.com/" + repo.FullName,
		Source:        "https://github.com/" + repo.FullName + ".git",
		DefaultBranch: firstNonEmpty(repo.DefaultBranch, "main"),
		Owner:         firstNonEmpty(repo.Owner.Login, strings.Split(repo.FullName, "/")[0]),
		OwnerAvatar:   repo.Owner.AvatarURL, Stars: repo.Stars, License: license,
		PushedAt: repo.PushedAt, Official: strings.EqualFold(repo.FullName, OfficialPluginsRepo),
	}
	found := inspectGitHubRepoPlugins(ctx, client, base, repo.Description, builtins)
	isSoon := false
	if pushed, err := time.Parse(time.RFC3339, repo.PushedAt); err == nil {
		isSoon = now.Sub(pushed) < discoverRawFresh
	}
	st.mu.Lock()
	st.repoMemo[memoKey] = discoverRepoMemo{plugins: found, soon: isSoon}
	st.mu.Unlock()
	return found
}

func inspectGitHubRepoPlugins(ctx context.Context, client *http.Client, base DiscoveredPlugin, repoDesc string, builtins map[string]bool) []DiscoveredPlugin {
	rawBase := strings.TrimRight(discoverGitHubRaw, "/") + "/" + base.Repo + "/" + url.PathEscape(base.DefaultBranch)

	// 1. Single-plugin repo
	tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	rootRaw, err := httpGetJSONBytes(tctx, client, rawBase+"/"+ManifestFileName, false)
	cancel()
	if err == nil {
		if dp, ok := buildDiscoveredFromManifest(rootRaw, base, "", repoDesc, builtins); ok {
			return []DiscoveredPlugin{dp}
		}
	}

	// 2. Multi-plugin collection repo (`clowder-plugins.json`)
	tctx2, cancel2 := context.WithTimeout(ctx, 10*time.Second)
	colRaw, err := httpGetJSONBytes(tctx2, client, rawBase+"/"+CollectionFileName, false)
	cancel2()
	if err != nil {
		return nil
	}
	var col CollectionManifest
	if json.Unmarshal(colRaw, &col) != nil || len(col.Plugins) == 0 {
		return nil
	}
	var out []DiscoveredPlugin
	for i, item := range col.Plugins {
		if i >= 50 {
			break
		}
		sub := strings.TrimSpace(strings.ReplaceAll(item.Path, `\`, "/"))
		if sub == "" || strings.HasPrefix(sub, "/") || strings.Contains(sub, "..") {
			continue
		}
		sub = strings.TrimPrefix(path.Clean("/"+sub), "/")
		tctx3, cancel3 := context.WithTimeout(ctx, 10*time.Second)
		mfRaw, err := httpGetJSONBytes(tctx3, client, rawBase+"/"+sub+"/"+ManifestFileName, false)
		cancel3()
		if err != nil {
			continue
		}
		if dp, ok := buildDiscoveredFromManifest(mfRaw, base, sub, item.Description, builtins); ok {
			out = append(out, dp)
		}
	}
	return out
}

func buildDiscoveredFromManifest(raw []byte, base DiscoveredPlugin, subpath, fallbackDesc string, builtins map[string]bool) (DiscoveredPlugin, bool) {
	var mf Manifest
	if json.Unmarshal(raw, &mf) != nil {
		return DiscoveredPlugin{}, false
	}
	if err := mf.Validate(); err != nil {
		return DiscoveredPlugin{}, false
	}
	if builtins[mf.ID] {
		return DiscoveredPlugin{}, false
	}
	iconURL := ""
	if mf.Icon != "" {
		if cleanIcon, err := sanitizeAssetRelPath(mf.Icon); err == nil {
			rel := cleanIcon
			if subpath != "" {
				rel = path.Join(subpath, cleanIcon)
			}
			iconURL = strings.TrimRight(discoverGitHubRaw, "/") + "/" + base.Repo + "/" + url.PathEscape(base.DefaultBranch) + "/" + rel
		}
	}
	hasHook := mf.Hook != nil && len(mf.Hook.resolveCommand("")) > 0
	var hookActions []string
	if hasHook {
		hookActions = append([]string(nil), mf.Hook.Actions...)
	}
	var caps []string
	if mf.Kind == "extension" {
		if len(mf.UiSlots) > 0 {
			caps = append(caps, "ui-slot")
		}
		if len(mf.ContentProviders) > 0 {
			caps = append(caps, "content-provider")
		}
		caps = append(caps, hostCapabilities(mf.Host)...)
		caps = append(caps, lifecycleCapabilities(mf)...)
	} else {
		caps = append(caps, cliHarnessCapabilities(mf)...)
	}

	dp := base
	dp.ID = mf.ID
	dp.Name = mf.Name
	dp.Version = mf.Version
	dp.Description = firstNonEmpty(mf.Description, strings.TrimSpace(fallbackDesc))
	dp.Author = firstNonEmpty(mf.Author, base.Owner)
	dp.Kind = mf.Kind
	dp.Color = mf.Color
	dp.IconURL = iconURL
	dp.Subpath = subpath
	dp.HasHook = hasHook
	dp.HookActions = hookActions
	dp.Capabilities = caps
	return sanitizeDiscoveredEntry(dp, builtins)
}

func httpGetJSONBytes(ctx context.Context, client *http.Client, rawURL string, attachGitHubAuth bool) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "clowder-l/2.0")
	if attachGitHubAuth {
		req.Header.Set("Accept", "application/vnd.github+json")
		if tok := firstNonEmpty(os.Getenv("GITHUB_TOKEN"), os.Getenv("GH_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		host := rawURL
		if u, uerr := url.Parse(rawURL); uerr == nil && u.Host != "" {
			host = u.Host
		}
		return nil, fmt.Errorf("HTTP %d (%s)", resp.StatusCode, host)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
}

// formatDiscoverFetchError turns raw net/http errors (which include full query URLs
// and proxy details) into concise, user-actionable messages.
func formatDiscoverFetchError(err error) string {
	if err == nil {
		return ""
	}
	var raw string
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		raw = ue.Err.Error()
	} else {
		raw = err.Error()
	}
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "proxy authentication required") || strings.Contains(lower, "407"):
		return "代理服务器需要认证（HTTP 407），请检查系统或网络代理配置后重试"
	case strings.Contains(lower, "proxyconnect"):
		return "无法连接代理服务器，请检查系统或网络代理配置后重试"
	case errors.Is(err, context.DeadlineExceeded) || strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline exceeded"):
		return "连接超时，请检查网络或代理配置后重试"
	case strings.Contains(lower, "no such host"):
		return "无法解析远端域名，请检查网络或 DNS 配置后重试"
	case strings.Contains(lower, "connection refused") || strings.Contains(lower, "connection reset"):
		return "网络连接被拒绝或中断，请检查网络或代理配置后重试"
	case strings.Contains(lower, "x509:") || strings.Contains(lower, "tls:"):
		return "TLS 证书校验失败，请检查网络代理或系统证书配置后重试"
	default:
		return strings.TrimSpace(raw)
	}
}

func sortDiscoveredPlugins(list []DiscoveredPlugin) {
	sort.SliceStable(list, func(i, j int) bool {
		iCustom := list[i].SourceID != "" && list[i].SourceID != "github"
		jCustom := list[j].SourceID != "" && list[j].SourceID != "github"
		if iCustom != jCustom {
			return iCustom
		}
		if list[i].Official != list[j].Official {
			return list[i].Official
		}
		if list[i].Stars != list[j].Stars {
			return list[i].Stars > list[j].Stars
		}
		return list[i].ID < list[j].ID
	})
}

func cloneDiscoverSlice(in []DiscoveredPlugin) []DiscoveredPlugin {
	out := make([]DiscoveredPlugin, len(in))
	copy(out, in)
	return out
}
