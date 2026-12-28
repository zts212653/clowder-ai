package updater

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	githubWebBase = defaultWebBase
	ghTokenFn     = readGHCLIToken

	ghTokenMu    sync.Mutex
	ghTokenCache string
	ghTokenUntil time.Time

	expandedAssetHrefRe = regexp.MustCompile(`href="([^"]+/releases/download/[^"]+)"`)
	releaseTagHrefRe    = regexp.MustCompile(`href="([^"]+/releases/tag/[^"]+)"`)
)

func shouldUseGitHubWebFallback(apiBase string) bool {
	return strings.EqualFold(strings.TrimRight(apiBase, "/"), DefaultAPIBase) ||
		strings.TrimRight(githubWebBase, "/") != defaultWebBase
}

// fetchLatestBetaReleaseViaWeb resolves the highest SemVer release (including prereleases)
// from github.com/<repo>/releases HTML when the REST API is rate-limited.
func fetchLatestBetaReleaseViaWeb(webBase, repo, currentVersion string) (*Release, error) {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = defaultWebBase
	}
	endpoint := fmt.Sprintf("%s/%s/releases", base, repo)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	req.Header.Set("Accept", "text/html")

	client := netproxy.NewHTTPClient(20 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("releases web HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}

	prefix := strings.ToLower(fmt.Sprintf("/%s/releases/tag/", repo))
	matches := releaseTagHrefRe.FindAllStringSubmatch(string(body), -1)
	var bestTag string
	for _, m := range matches {
		href := strings.TrimSpace(m[1])
		pathPart := href
		if strings.HasPrefix(href, "http://") || strings.HasPrefix(href, "https://") {
			if u, uErr := url.Parse(href); uErr == nil {
				pathPart = u.Path
			}
		}
		if !strings.HasPrefix(strings.ToLower(pathPart), prefix) {
			continue
		}
		tag := extractTagFromReleaseLocation(pathPart)
		if tag == "" || !IsReleaseSemver(tag) {
			continue
		}
		if bestTag == "" || IsNewerVersion(bestTag, tag) {
			bestTag = tag
		}
	}
	if bestTag == "" {
		return nil, errors.New("GitHub Web 发布页未包含有效版本标签")
	}

	assets, err := fetchExpandedReleaseAssets(base, repo, bestTag, currentVersion)
	if err != nil {
		return nil, err
	}
	return &Release{
		TagName:    bestTag,
		Name:       bestTag,
		HTMLURL:    fmt.Sprintf("%s/%s/releases/tag/%s", base, repo, url.PathEscape(bestTag)),
		Prerelease: IsPrereleaseVersion(bestTag),
		Assets:     assets,
	}, nil
}

// fetchReleaseViaWeb resolves the latest (or given) release tag and its downloadable
// assets via github.com web endpoints, which are not subject to GitHub's 60 req/hr
// unauthenticated REST API rate limit on shared proxy IPs.
func fetchReleaseViaWeb(webBase, repo, tag, currentVersion string) (*Release, error) {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = defaultWebBase
	}
	resolvedTag := strings.TrimSpace(tag)
	if resolvedTag == "" {
		client := netproxy.NewHTTPClient(20 * time.Second)
		client.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
		latestURL := fmt.Sprintf("%s/%s/releases/latest", base, repo)
		req, err := http.NewRequest(http.MethodGet, latestURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", userAgentFor(currentVersion))
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()

		loc := strings.TrimSpace(resp.Header.Get("Location"))
		resolvedTag = extractTagFromReleaseLocation(loc)
		if resolvedTag == "" && resp.Request != nil && resp.Request.URL != nil {
			resolvedTag = extractTagFromReleaseLocation(resp.Request.URL.Path)
		}
		if resolvedTag == "" {
			return nil, fmt.Errorf("GitHub Web 重定向未包含版本标签（HTTP %d）", resp.StatusCode)
		}
	}

	assets, err := fetchExpandedReleaseAssets(base, repo, resolvedTag, currentVersion)
	if err != nil {
		return nil, err
	}
	return &Release{
		TagName:    resolvedTag,
		Name:       resolvedTag,
		HTMLURL:    fmt.Sprintf("%s/%s/releases/tag/%s", base, repo, url.PathEscape(resolvedTag)),
		Prerelease: IsPrereleaseVersion(resolvedTag),
		Assets:     assets,
	}, nil
}

func extractTagFromReleaseLocation(loc string) string {
	if loc == "" {
		return ""
	}
	const marker = "/releases/tag/"
	idx := strings.Index(loc, marker)
	if idx < 0 {
		return ""
	}
	raw := loc[idx+len(marker):]
	if q := strings.IndexAny(raw, "?#/"); q >= 0 {
		raw = raw[:q]
	}
	if decoded, err := url.PathUnescape(raw); err == nil {
		raw = decoded
	}
	return strings.TrimSpace(raw)
}

func fetchExpandedReleaseAssets(webBase, repo, tag, currentVersion string) ([]Asset, error) {
	endpoint := fmt.Sprintf("%s/%s/releases/expanded_assets/%s", webBase, repo, url.PathEscape(tag))
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	req.Header.Set("Accept", "text/html")

	client := netproxy.NewHTTPClient(20 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("expanded_assets HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}

	prefix := strings.ToLower(fmt.Sprintf("/%s/releases/download/%s/", repo, tag))
	matches := expandedAssetHrefRe.FindAllStringSubmatch(string(body), -1)
	seen := make(map[string]bool, len(matches))
	assets := make([]Asset, 0, len(matches))
	for _, m := range matches {
		href := strings.TrimSpace(m[1])
		if href == "" {
			continue
		}
		pathPart := href
		if strings.HasPrefix(href, "http://") || strings.HasPrefix(href, "https://") {
			if u, uErr := url.Parse(href); uErr == nil {
				pathPart = u.Path
			}
		}
		if !strings.HasPrefix(strings.ToLower(pathPart), prefix) {
			continue
		}
		rawName := pathPart[len(prefix):]
		if q := strings.IndexAny(rawName, "?#"); q >= 0 {
			rawName = rawName[:q]
		}
		if rawName == "" || strings.Contains(rawName, "/") {
			continue
		}
		name := rawName
		if unescaped, uErr := url.PathUnescape(rawName); uErr == nil {
			name = unescaped
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		dlURL := href
		if strings.HasPrefix(href, "/") {
			dlURL = webBase + href
		}
		assets = append(assets, Asset{
			Name:               name,
			BrowserDownloadURL: dlURL,
		})
	}
	return assets, nil
}

func applyGitHubAuth(req *http.Request) {
	if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
		return
	}
	if tok := strings.TrimSpace(os.Getenv("GH_TOKEN")); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
		return
	}
	if req.URL != nil && strings.EqualFold(req.URL.Host, "api.github.com") {
		if tok := resolveGHCLIToken(); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
}

func resolveGHCLIToken() string {
	ghTokenMu.Lock()
	if time.Now().Before(ghTokenUntil) {
		tok := ghTokenCache
		ghTokenMu.Unlock()
		return tok
	}
	fn := ghTokenFn
	ghTokenMu.Unlock()

	var tok string
	if fn != nil {
		tok = strings.TrimSpace(fn())
	}

	ghTokenMu.Lock()
	ghTokenCache = tok
	ghTokenUntil = time.Now().Add(10 * time.Minute)
	ghTokenMu.Unlock()
	return tok
}

func readGHCLIToken() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := procutil.CommandContext(ctx, "gh", "auth", "token")
	cmd.Stdin = nil
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
