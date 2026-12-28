package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

const (
	DefaultRepo    = "zts212653/clowder-ai"
	DefaultAPIBase = "https://api.github.com"
	defaultWebBase = "https://github.com"
)

// ReleaseChannel selects which GitHub Releases stream to track.
type ReleaseChannel string

const (
	ChannelStable ReleaseChannel = "stable"
	ChannelBeta   ReleaseChannel = "beta"
)

// NormalizeReleaseChannel parses a release channel string. Empty defaults to ChannelStable.
func NormalizeReleaseChannel(raw string) (ReleaseChannel, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(ChannelStable):
		return ChannelStable, true
	case string(ChannelBeta):
		return ChannelBeta, true
	default:
		return ChannelStable, false
	}
}

// Release decodes GitHub Releases REST API payloads (primary public auto-update
// path) and is reused by plugin update sources. Any non-"-" json field MUST match
// real GitHub API types (e.g. numeric id, object author, nullable name/body);
// plugin-only fields should use `json:"-"` or custom UnmarshalJSON guarded by
// TestGitHubReleasePrimaryUpdateContract and TestReleaseAndAssetJSONContractGuard.
type Release struct {
	ID          string  `json:"id,omitempty"`
	TagName     string  `json:"tag_name"`
	Name        string  `json:"name"`
	HTMLURL     string  `json:"html_url"`
	Body        string  `json:"body"`
	PublishedAt string  `json:"published_at,omitempty"`
	Draft       bool    `json:"draft,omitempty"`
	Prerelease  bool    `json:"prerelease,omitempty"`
	Assets      []Asset `json:"assets"`
}

// UnmarshalJSON accepts both numeric IDs (GitHub Releases API) and string IDs (plugin update sources).
func (r *Release) UnmarshalJSON(data []byte) error {
	type alias Release
	aux := struct {
		ID json.RawMessage `json:"id,omitempty"`
		*alias
	}{alias: (*alias)(r)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	id, err := unmarshalFlexibleJSONID(aux.ID)
	if err != nil {
		return fmt.Errorf("release id: %w", err)
	}
	r.ID = id
	return nil
}

func unmarshalFlexibleJSONID(raw json.RawMessage) (string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return "", err
		}
		return s, nil
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		dec := json.NewDecoder(strings.NewReader(trimmed))
		dec.UseNumber()
		var num json.Number
		if err := dec.Decode(&num); err != nil {
			return "", err
		}
		return num.String(), nil
	}
	return "", fmt.Errorf("unsupported JSON id value: %s", trimmed)
}

// ResolveRepoAndAPIBase returns the configured GitHub repo and API base URL.
func ResolveRepoAndAPIBase(repo, apiBase string) (string, string) {
	r := strings.TrimSpace(repo)
	if r == "" {
		r = strings.TrimSpace(os.Getenv("CLOWDER_UPDATE_REPO"))
	}
	if r == "" {
		r = DefaultRepo
	}
	base := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if base == "" {
		base = strings.TrimRight(strings.TrimSpace(os.Getenv("CLOWDER_UPDATE_API_BASE")), "/")
	}
	if base == "" {
		base = DefaultAPIBase
	}
	return r, base
}

// FetchReleases lists recent stable GitHub Releases (excluding drafts and prereleases).
// Best-effort helper for collecting intermediate release notes between versions.
func FetchReleases(apiBase, repo, currentVersion string, limit int) ([]Release, error) {
	return FetchReleasesForChannel(apiBase, repo, currentVersion, ChannelStable, limit)
}

// FetchReleasesForChannel lists recent GitHub Releases for the given channel (excluding drafts).
// On ChannelBeta, both stable releases and prereleases are returned; on ChannelStable, prereleases are excluded.
func FetchReleasesForChannel(apiBase, repo, currentVersion string, channel ReleaseChannel, limit int) ([]Release, error) {
	ch, _ := NormalizeReleaseChannel(string(channel))
	repo, base := ResolveRepoAndAPIBase(repo, apiBase)
	if limit <= 0 || limit > 30 {
		limit = 15
	}
	endpoint := fmt.Sprintf("%s/repos/%s/releases?per_page=%d", base, repo, limit)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	applyGitHubAuth(req)

	client := netproxy.NewHTTPClient(12 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var raw []Release
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&raw); err != nil {
		return nil, err
	}
	out := make([]Release, 0, len(raw))
	for _, rel := range raw {
		tag := strings.TrimSpace(rel.TagName)
		if rel.Draft || tag == "" {
			continue
		}
		isPre := rel.Prerelease || IsPrereleaseVersion(tag)
		if ch != ChannelBeta && isPre {
			continue
		}
		rel.Prerelease = isPre
		out = append(out, rel)
	}
	return out, nil
}

// CollectIntermediateReleases selects stable releases strictly newer than currentVersion
// and up to targetTag (inclusive), falling back to latestRel when history is unavailable.
func CollectIntermediateReleases(currentVersion, targetTag string, latestRel *Release, history []Release) []Release {
	return CollectIntermediateReleasesForChannel(currentVersion, targetTag, latestRel, history, ChannelStable)
}

// CollectIntermediateReleasesForChannel selects channel-eligible releases strictly newer than
// currentVersion and up to targetTag (inclusive), falling back to latestRel when history is unavailable.
func CollectIntermediateReleasesForChannel(currentVersion, targetTag string, latestRel *Release, history []Release, channel ReleaseChannel) []Release {
	ch, _ := NormalizeReleaseChannel(string(channel))
	targetNorm := NormalizeVersionTag(targetTag)
	if targetNorm == "" && latestRel != nil {
		targetNorm = NormalizeVersionTag(latestRel.TagName)
	}
	curIsSemver := IsReleaseSemver(currentVersion)
	var out []Release
	seen := map[string]bool{}
	for _, rel := range history {
		tagNorm := NormalizeVersionTag(rel.TagName)
		if tagNorm == "" || seen[tagNorm] {
			continue
		}
		isPre := rel.Prerelease || IsPrereleaseVersion(rel.TagName)
		if ch != ChannelBeta && isPre && tagNorm != targetNorm {
			continue
		}
		if targetNorm != "" && IsNewerVersion(targetNorm, rel.TagName) {
			continue
		}
		if curIsSemver && !IsNewerVersion(currentVersion, rel.TagName) {
			continue
		}
		if !curIsSemver && targetNorm != "" && tagNorm != targetNorm {
			continue
		}
		rel.Prerelease = isPre
		seen[tagNorm] = true
		out = append(out, rel)
	}
	if len(out) == 0 && latestRel != nil && strings.TrimSpace(latestRel.TagName) != "" {
		relCopy := *latestRel
		relCopy.Prerelease = relCopy.Prerelease || IsPrereleaseVersion(relCopy.TagName)
		out = append(out, relCopy)
	}
	return out
}

// Asset decodes GitHub Release asset payloads and plugin update assets. Keep all
// non-"-" json fields compatible with real GitHub types (numeric id/size/download_count,
// object uploader, nullable label); guarded by TestReleaseAndAssetJSONContractGuard.
type Asset struct {
	ID                 string `json:"id,omitempty"`
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	SHA256             string `json:"sha256,omitempty"`
}

// UnmarshalJSON accepts both numeric IDs (GitHub Releases API) and string IDs (plugin update sources).
func (a *Asset) UnmarshalJSON(data []byte) error {
	type alias Asset
	aux := struct {
		ID json.RawMessage `json:"id,omitempty"`
		*alias
	}{alias: (*alias)(a)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	id, err := unmarshalFlexibleJSONID(aux.ID)
	if err != nil {
		return fmt.Errorf("asset id: %w", err)
	}
	a.ID = id
	return nil
}

// AssetDownloadFunc downloads an asset from a custom release provider into destPath,
// optionally returning an authoritative SHA-256 hex checksum for the downloaded file.
type AssetDownloadFunc func(rel *Release, asset *Asset, destPath string) (sha256Hex string, err error)

// FindAsset returns the release asset matching name (exact match).
func (r *Release) FindAsset(name string) *Asset {
	if r == nil {
		return nil
	}
	for i := range r.Assets {
		if r.Assets[i].Name == name {
			return &r.Assets[i]
		}
	}
	return nil
}

// FetchRelease queries GitHub Releases API for the latest stable release (when tag == "")
// or a specific release tag.
func FetchRelease(apiBase, repo, tag, currentVersion string) (*Release, error) {
	return FetchReleaseForChannel(apiBase, repo, tag, currentVersion, ChannelStable)
}

// FetchReleaseForChannel queries GitHub Releases API for the latest release matching channel
// (when tag == "") or a specific release tag.
// On ChannelBeta, both stable releases and prereleases are considered and the highest SemVer wins.
func FetchReleaseForChannel(apiBase, repo, tag, currentVersion string, channel ReleaseChannel) (*Release, error) {
	ch, _ := NormalizeReleaseChannel(string(channel))
	base := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if base == "" {
		base = DefaultAPIBase
	}
	repo = strings.TrimSpace(repo)
	if repo == "" {
		repo = DefaultRepo
	}
	trimmedTag := strings.TrimSpace(tag)
	if trimmedTag == "" && ch == ChannelBeta {
		return fetchLatestBetaRelease(base, repo, currentVersion)
	}

	endpoint := fmt.Sprintf("%s/repos/%s/releases/latest", base, repo)
	if trimmedTag != "" {
		endpoint = fmt.Sprintf("%s/repos/%s/releases/tags/%s", base, repo, trimmedTag)
	}

	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	applyGitHubAuth(req)

	client := netproxy.NewHTTPClient(20 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("查询 GitHub Release 失败: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("未找到发布版本（%s）。如尚未发布 Release，可用 `clowder update --from-source` 从本地源码更新", endpoint)
	}
	if (resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests) && shouldUseGitHubWebFallback(base) {
		if webRel, webErr := fetchReleaseViaWeb(githubWebBase, repo, trimmedTag, currentVersion); webErr == nil {
			return webRel, nil
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("GitHub API 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var rel Release
	if err := json.Unmarshal(body, &rel); err != nil {
		return nil, fmt.Errorf("解析 GitHub Release 失败: %w", err)
	}
	if strings.TrimSpace(rel.TagName) == "" {
		return nil, errors.New("release tag_name is empty")
	}
	rel.Prerelease = rel.Prerelease || IsPrereleaseVersion(rel.TagName)
	return &rel, nil
}

func fetchLatestBetaRelease(base, repo, currentVersion string) (*Release, error) {
	endpoint := fmt.Sprintf("%s/repos/%s/releases?per_page=30", base, repo)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", userAgentFor(currentVersion))
	applyGitHubAuth(req)

	client := netproxy.NewHTTPClient(20 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("查询 GitHub Release 失败: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("未找到发布版本（%s）。如尚未发布 Release，可用 `clowder update --from-source` 从本地源码更新", endpoint)
	}
	if (resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests) && shouldUseGitHubWebFallback(base) {
		if webRel, webErr := fetchLatestBetaReleaseViaWeb(githubWebBase, repo, currentVersion); webErr == nil {
			return webRel, nil
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("GitHub API 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var raw []Release
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("解析 GitHub Release 列表失败: %w", err)
	}
	var best *Release
	for i := range raw {
		rel := raw[i]
		tag := strings.TrimSpace(rel.TagName)
		if rel.Draft || tag == "" {
			continue
		}
		rel.Prerelease = rel.Prerelease || IsPrereleaseVersion(tag)
		if best == nil || IsNewerVersion(best.TagName, rel.TagName) {
			cp := rel
			best = &cp
		}
	}
	if best == nil {
		return nil, fmt.Errorf("未找到发布版本（%s）。如尚未发布 Release，可用 `clowder update --from-source` 从本地源码更新", endpoint)
	}
	return best, nil
}

// DownloadToFile streams urlStr to destPath (capped at 512 MiB) and fsyncs.
func DownloadToFile(urlStr, destPath, currentVersion string) error {
	return DownloadToFileWithProgress(context.Background(), urlStr, destPath, currentVersion, DownloadOptions{})
}

// ParseChecksums parses sha256sum output (single-line .sha256 or multi-line checksums.txt).
func ParseChecksums(content string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 1 && len(fields[0]) == 64 {
			out[""] = strings.ToLower(fields[0])
			continue
		}
		if len(fields) < 2 {
			continue
		}
		sum := strings.ToLower(fields[0])
		name := strings.TrimPrefix(fields[1], "*")
		name = filepath.Base(name)
		out[name] = sum
	}
	return out
}

// VerifyFileSHA256 asserts that filePath's SHA-256 hex digest matches expectedHex.
func VerifyFileSHA256(filePath, expectedHex string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(actual, strings.TrimSpace(expectedHex)) {
		return fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s", expectedHex, actual)
	}
	return nil
}

// QueryWorkingTopics returns the titles of currently working topics on a running Clowder server.
func QueryWorkingTopics(baseURL string) ([]string, error) {
	u := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if u == "" {
		return nil, nil
	}
	if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
		u = "http://" + u
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(u + "/api/v1/topics")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("topics HTTP %d", resp.StatusCode)
	}
	var body struct {
		Topics []struct {
			Title  string `json:"title"`
			Status string `json:"status"`
		} `json:"topics"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&body); err != nil {
		return nil, err
	}
	var working []string
	for _, t := range body.Topics {
		if t.Status == "working" {
			title := strings.TrimSpace(t.Title)
			if title == "" {
				title = "未命名话题"
			}
			working = append(working, title)
		}
	}
	return working, nil
}

func userAgentFor(ver string) string {
	v := strings.TrimSpace(ver)
	if v == "" {
		v = "dev"
	}
	return "clowder-ai/" + v
}
