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
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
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

var (
	githubWebBase = defaultWebBase
	ghTokenFn     = readGHCLIToken

	ghTokenMu    sync.Mutex
	ghTokenCache string
	ghTokenUntil time.Time
)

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

// NormalizeVersionTag trims whitespace and a leading "v"/"V".
func NormalizeVersionTag(v string) string {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "v")
	v = strings.TrimPrefix(v, "V")
	return v
}

// IsReleaseSemver reports whether v looks like a release semver (e.g. v2.0.1 or 2.1.0-rc.1).
func IsReleaseSemver(v string) bool {
	_, ok := parseSemver(v)
	return ok
}

// IsPrereleaseVersion reports whether v is a prerelease semver tag (e.g. v2.1.0-beta.1),
// ignoring local git-describe distance/dirty suffixes.
func IsPrereleaseVersion(v string) bool {
	norm := describeSuffix.ReplaceAllString(NormalizeVersionTag(v), "")
	sv, ok := parseSemver(norm)
	return ok && sv.pre != ""
}

// git describe --tags --always --dirty appends commit distance and hash.
// Compare against the base tag so a local build ahead of a release does
// not look like a prerelease of that same release.
var describeSuffix = regexp.MustCompile(`(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$`)

// IsNewerVersion returns true when latest is strictly newer than current.
// If current is not a semver (e.g. "dev" or a git commit SHA), it returns true
// whenever latest is a valid semver and differs from current.
func IsNewerVersion(current, latest string) bool {
	curNorm := describeSuffix.ReplaceAllString(NormalizeVersionTag(current), "")
	latNorm := NormalizeVersionTag(latest)
	if latNorm == "" || curNorm == latNorm {
		return false
	}
	latSV, latOK := parseSemver(latNorm)
	if !latOK {
		return curNorm != latNorm
	}
	curSV, curOK := parseSemver(curNorm)
	if !curOK {
		return true
	}
	if curSV.major != latSV.major {
		return latSV.major > curSV.major
	}
	if curSV.minor != latSV.minor {
		return latSV.minor > curSV.minor
	}
	if curSV.patch != latSV.patch {
		return latSV.patch > curSV.patch
	}
	// Stable release > prerelease of same x.y.z
	if curSV.pre != "" && latSV.pre == "" {
		return true
	}
	if curSV.pre == "" && latSV.pre != "" {
		return false
	}
	return comparePrerelease(curSV.pre, latSV.pre) < 0
}

// comparePrerelease compares two SemVer 2.0.0 pre-release strings (e.g. "beta.2" vs "beta.10").
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func comparePrerelease(a, b string) int {
	if a == b {
		return 0
	}
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	n := len(pa)
	if len(pb) < n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		if pa[i] == pb[i] {
			continue
		}
		na, aNum := parseNonNegInt(pa[i])
		nb, bNum := parseNonNegInt(pb[i])
		switch {
		case aNum && bNum:
			if na < nb {
				return -1
			}
			return 1
		case aNum && !bNum:
			// SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric.
			return -1
		case !aNum && bNum:
			return 1
		default:
			if pa[i] < pb[i] {
				return -1
			}
			return 1
		}
	}
	if len(pa) < len(pb) {
		return -1
	}
	return 1
}

func parseNonNegInt(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return v, true
}

type semver struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemver(raw string) (semver, bool) {
	s := NormalizeVersionTag(raw)
	if s == "" {
		return semver{}, false
	}
	// Strip build metadata (+...)
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return semver{}, false
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil {
		return semver{}, false
	}
	min, err := strconv.Atoi(parts[1])
	if err != nil {
		return semver{}, false
	}
	pat := 0
	if len(parts) == 3 {
		pat, err = strconv.Atoi(parts[2])
		if err != nil {
			return semver{}, false
		}
	}
	return semver{major: maj, minor: min, patch: pat, pre: pre}, true
}

// ExtractNumericVersion extracts X.Y.Z from a tag or falls back to "2.0.0".
func ExtractNumericVersion(v string) string {
	sv, ok := parseSemver(v)
	if !ok {
		return "2.0.0"
	}
	return fmt.Sprintf("%d.%d.%d", sv.major, sv.minor, sv.patch)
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

func shouldUseGitHubWebFallback(apiBase string) bool {
	return strings.EqualFold(strings.TrimRight(apiBase, "/"), DefaultAPIBase) ||
		strings.TrimRight(githubWebBase, "/") != defaultWebBase
}

var (
	expandedAssetHrefRe = regexp.MustCompile(`href="([^"]+/releases/download/[^"]+)"`)
	releaseTagHrefRe    = regexp.MustCompile(`href="([^"]+/releases/tag/[^"]+)"`)
)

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
