package updater

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	clowder "github.com/meow-club/clowder-ai-air"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
)

const (
	defaultRawBase        = "https://raw.githubusercontent.com"
	defaultChangelogLimit = 40
	maxChangelogLimit     = 100
)

var githubRawBase = defaultRawBase

// ChangelogItem represents a single structured user-facing change entry in changelog.json.
type ChangelogItem struct {
	Category string `json:"category"`
	Text     string `json:"text"`
}

// ChangelogEntry represents one release record in changelog.json.
type ChangelogEntry struct {
	Version string          `json:"version"`
	Date    string          `json:"date,omitempty"`
	Items   []ChangelogItem `json:"items"`
}

// ChangelogQuery configures version filtering for SelectChangelog.
type ChangelogQuery struct {
	Entries        []ChangelogEntry
	CurrentVersion string
	From           string
	To             string
	Channel        ReleaseChannel
	Limit          int
}

// ChangelogResponse is the structured payload returned by GET /api/v1/update/changelog.
type ChangelogResponse struct {
	CurrentVersion    string           `json:"currentVersion"`
	FromVersion       string           `json:"fromVersion,omitempty"`
	ToVersion         string           `json:"toVersion,omitempty"`
	TotalReleases     int              `json:"totalReleases"`
	DisplayedReleases int              `json:"displayedReleases"`
	RangeStart        string           `json:"rangeStart,omitempty"`
	RangeEnd          string           `json:"rangeEnd,omitempty"`
	Releases          []ChangelogEntry `json:"releases"`
}

var (
	embeddedChangelogOnce sync.Once
	embeddedChangelogData []ChangelogEntry
)

func normalizeChangelogCategory(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "feature":
		return "feature"
	case "improvement":
		return "improvement"
	case "fix":
		return "fix"
	default:
		return ""
	}
}

func cloneChangelogItems(src []ChangelogItem) []ChangelogItem {
	if len(src) == 0 {
		return nil
	}
	out := make([]ChangelogItem, len(src))
	copy(out, src)
	return out
}

func cloneChangelogEntries(src []ChangelogEntry) []ChangelogEntry {
	if len(src) == 0 {
		return nil
	}
	out := make([]ChangelogEntry, len(src))
	for i, e := range src {
		out[i] = ChangelogEntry{
			Version: e.Version,
			Date:    e.Date,
			Items:   cloneChangelogItems(e.Items),
		}
	}
	return out
}

// ParseChangelogJSON parses, normalizes, deduplicates, and sorts changelog.json entries (newest first).
func ParseChangelogJSON(data []byte) ([]ChangelogEntry, error) {
	var raw []ChangelogEntry
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	out := make([]ChangelogEntry, 0, len(raw))
	seen := map[string]bool{}
	for _, entry := range raw {
		ver := NormalizeVersionTag(entry.Version)
		if ver == "" || seen[ver] {
			continue
		}
		seen[ver] = true
		items := make([]ChangelogItem, 0, len(entry.Items))
		for _, it := range entry.Items {
			cat := normalizeChangelogCategory(it.Category)
			txt := strings.TrimSpace(it.Text)
			if cat == "" || txt == "" {
				continue
			}
			items = append(items, ChangelogItem{Category: cat, Text: txt})
		}
		if len(items) == 0 {
			continue
		}
		out = append(out, ChangelogEntry{
			Version: ver,
			Date:    strings.TrimSpace(entry.Date),
			Items:   items,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return IsNewerVersion(out[j].Version, out[i].Version)
	})
	return out, nil
}

// EmbeddedChangelog returns a copy of the structured changelog entries bundled with the binary.
func EmbeddedChangelog() []ChangelogEntry {
	embeddedChangelogOnce.Do(func() {
		entries, err := ParseChangelogJSON(clowder.EmbeddedChangelogJSON)
		if err == nil {
			embeddedChangelogData = entries
		}
	})
	return cloneChangelogEntries(embeddedChangelogData)
}

// MergeChangelogEntries merges extra entries (e.g. from a newer remote release) onto primary
// entries, preferring extra when both define the same version, sorted newest first.
func MergeChangelogEntries(primary, extra []ChangelogEntry) []ChangelogEntry {
	if len(extra) == 0 {
		return cloneChangelogEntries(primary)
	}
	byVer := make(map[string]ChangelogEntry, len(primary)+len(extra))
	for _, e := range primary {
		ver := NormalizeVersionTag(e.Version)
		if ver == "" || len(e.Items) == 0 {
			continue
		}
		byVer[ver] = ChangelogEntry{
			Version: ver,
			Date:    strings.TrimSpace(e.Date),
			Items:   cloneChangelogItems(e.Items),
		}
	}
	for _, e := range extra {
		ver := NormalizeVersionTag(e.Version)
		if ver == "" || len(e.Items) == 0 {
			continue
		}
		byVer[ver] = ChangelogEntry{
			Version: ver,
			Date:    strings.TrimSpace(e.Date),
			Items:   cloneChangelogItems(e.Items),
		}
	}
	out := make([]ChangelogEntry, 0, len(byVer))
	for _, e := range byVer {
		out = append(out, e)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return IsNewerVersion(out[j].Version, out[i].Version)
	})
	return out
}

func cleanBaseSemver(raw string) (string, bool) {
	norm := describeSuffix.ReplaceAllString(NormalizeVersionTag(raw), "")
	if norm == "" {
		return "", false
	}
	if _, ok := parseSemver(norm); !ok {
		return "", false
	}
	return norm, true
}

// SelectChangelog filters and slices structured changelog entries for in-app history and update views.
func SelectChangelog(q ChangelogQuery) ChangelogResponse {
	entries := q.Entries
	if entries == nil {
		entries = EmbeddedChangelog()
	}
	ch, ok := NormalizeReleaseChannel(string(q.Channel))
	if !ok {
		ch = ChannelStable
	}
	curDisplay := NormalizeVersionTag(q.CurrentVersion)
	curBase, curValid := cleanBaseSemver(q.CurrentVersion)
	fromNorm := NormalizeVersionTag(q.From)
	fromBase, hasValidFrom := cleanBaseSemver(q.From)

	toNorm := NormalizeVersionTag(q.To)
	toBase := ""
	hasValidTo := false
	if toNorm != "" {
		toBase, hasValidTo = cleanBaseSemver(toNorm)
	} else if curValid {
		toNorm = curBase
		toBase = curBase
		hasValidTo = true
	}

	limit := q.Limit
	if limit <= 0 {
		limit = defaultChangelogLimit
	} else if limit > maxChangelogLimit {
		limit = maxChangelogLimit
	}

	matched := make([]ChangelogEntry, 0, len(entries))
	for _, entry := range entries {
		verNorm := NormalizeVersionTag(entry.Version)
		if verNorm == "" || len(entry.Items) == 0 {
			continue
		}
		isPre := IsPrereleaseVersion(verNorm)
		if ch != ChannelBeta && isPre && verNorm != toBase && verNorm != curBase {
			continue
		}
		if hasValidTo && IsNewerVersion(toBase, verNorm) {
			continue
		}
		if hasValidFrom && !IsNewerVersion(fromBase, verNorm) {
			continue
		}
		matched = append(matched, ChangelogEntry{
			Version: verNorm,
			Date:    strings.TrimSpace(entry.Date),
			Items:   cloneChangelogItems(entry.Items),
		})
	}

	total := len(matched)
	sliced := matched
	if len(sliced) > limit {
		sliced = sliced[:limit]
	}

	rangeStart := ""
	rangeEnd := ""
	if len(sliced) > 0 {
		rangeEnd = sliced[0].Version
		rangeStart = sliced[len(sliced)-1].Version
	}

	return ChangelogResponse{
		CurrentVersion:    curDisplay,
		FromVersion:       fromNorm,
		ToVersion:         toNorm,
		TotalReleases:     total,
		DisplayedReleases: len(sliced),
		RangeStart:        rangeStart,
		RangeEnd:          rangeEnd,
		Releases:          sliced,
	}
}

// FetchChangelog fetches and parses changelog.json at the given git ref (typically a release tag).
func FetchChangelog(repo, ref, currentVersion string) ([]ChangelogEntry, error) {
	repo, _ = ResolveRepoAndAPIBase(repo, "")
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return nil, fmt.Errorf("empty changelog ref")
	}
	rawBase := strings.TrimRight(strings.TrimSpace(githubRawBase), "/")
	if rawBase == "" {
		rawBase = defaultRawBase
	}
	endpoint := fmt.Sprintf("%s/%s/%s/changelog.json", rawBase, repo, url.PathEscape(ref))
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgentFor(currentVersion))

	client := netproxy.NewHTTPClient(10 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	return ParseChangelogJSON(data)
}

// FormatChangelogEntryMarkdown renders a structured changelog entry into clean Chinese Markdown
// sections (新功能 / 改进 / 修复) suitable for the in-app update modal.
func FormatChangelogEntryMarkdown(entry ChangelogEntry) string {
	type groupSpec struct {
		key   string
		label string
	}
	specs := []groupSpec{
		{key: "feature", label: "新功能"},
		{key: "improvement", label: "改进"},
		{key: "fix", label: "修复"},
	}
	buckets := map[string][]string{}
	for _, it := range entry.Items {
		cat := strings.ToLower(strings.TrimSpace(it.Category))
		txt := strings.TrimSpace(it.Text)
		if txt == "" {
			continue
		}
		buckets[cat] = append(buckets[cat], txt)
	}
	var lines []string
	for _, sp := range specs {
		items := buckets[sp.key]
		if len(items) == 0 {
			continue
		}
		lines = append(lines, "### "+sp.label, "")
		for _, txt := range items {
			lines = append(lines, "- "+txt)
		}
		lines = append(lines, "")
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

// ReleaseNotesFromChangelog selects structured stable changelog entries for the UI modal:
// when includeHistory is true, it collects all entries strictly newer than currentVersion
// up to targetTag (inclusive); otherwise it returns only the entry matching targetTag.
func ReleaseNotesFromChangelog(repo, currentVersion, targetTag string, latestRel *Release, entries []ChangelogEntry, includeHistory bool) []UpdateReleaseNote {
	return ReleaseNotesFromChangelogForChannel(repo, currentVersion, targetTag, latestRel, entries, ChannelStable, includeHistory)
}

// ReleaseNotesFromChangelogForChannel selects channel-eligible structured changelog entries.
// On ChannelStable, intermediate prerelease entries are skipped unless they match targetTag.
func ReleaseNotesFromChangelogForChannel(repo, currentVersion, targetTag string, latestRel *Release, entries []ChangelogEntry, channel ReleaseChannel, includeHistory bool) []UpdateReleaseNote {
	ch, _ := NormalizeReleaseChannel(string(channel))
	targetNorm := NormalizeVersionTag(targetTag)
	if targetNorm == "" && latestRel != nil {
		targetNorm = NormalizeVersionTag(latestRel.TagName)
	}
	if targetNorm == "" || len(entries) == 0 {
		return nil
	}
	repo, _ = ResolveRepoAndAPIBase(repo, "")
	webBase := strings.TrimRight(strings.TrimSpace(githubWebBase), "/")
	if webBase == "" {
		webBase = defaultWebBase
	}
	curIsSemver := IsReleaseSemver(currentVersion)

	var out []UpdateReleaseNote
	hasTarget := false
	for _, entry := range entries {
		verNorm := NormalizeVersionTag(entry.Version)
		if verNorm == "" {
			continue
		}
		isPre := IsPrereleaseVersion(verNorm)
		if ch != ChannelBeta && isPre && verNorm != targetNorm {
			continue
		}
		if includeHistory {
			if IsNewerVersion(targetNorm, verNorm) {
				continue
			}
			if curIsSemver {
				if !IsNewerVersion(currentVersion, verNorm) {
					continue
				}
			} else if verNorm != targetNorm {
				continue
			}
		} else if verNorm != targetNorm {
			continue
		}
		items := make([]ChangelogItem, 0, len(entry.Items))
		for _, it := range entry.Items {
			cat := normalizeChangelogCategory(it.Category)
			txt := strings.TrimSpace(it.Text)
			if cat == "" || txt == "" {
				continue
			}
			items = append(items, ChangelogItem{Category: cat, Text: txt})
		}
		body := FormatChangelogEntryMarkdown(entry)
		if body == "" || len(items) == 0 {
			continue
		}
		tag := "v" + verNorm
		note := UpdateReleaseNote{
			Tag:         tag,
			Name:        "Clowder AI " + tag,
			Body:        body,
			Items:       items,
			HTMLURL:     fmt.Sprintf("%s/%s/releases/tag/%s", webBase, repo, url.PathEscape(tag)),
			PublishedAt: entry.Date,
			Prerelease:  isPre,
		}
		if verNorm == targetNorm {
			hasTarget = true
			if latestRel != nil {
				if strings.TrimSpace(latestRel.TagName) != "" {
					note.Tag = strings.TrimSpace(latestRel.TagName)
				}
				if strings.TrimSpace(latestRel.Name) != "" {
					note.Name = strings.TrimSpace(latestRel.Name)
				}
				if strings.TrimSpace(latestRel.HTMLURL) != "" {
					note.HTMLURL = strings.TrimSpace(latestRel.HTMLURL)
				}
				if note.PublishedAt == "" {
					note.PublishedAt = strings.TrimSpace(latestRel.PublishedAt)
				}
				note.Prerelease = note.Prerelease || latestRel.Prerelease || IsPrereleaseVersion(note.Tag)
			}
		}
		out = append(out, note)
	}
	if !hasTarget {
		return nil
	}
	return out
}

// ResolveUIReleaseNotes produces the in-app update modal release notes for latestRel on the stable channel.
func ResolveUIReleaseNotes(apiBase, repo, currentVersion string, latestRel *Release, includeHistory bool) (string, []UpdateReleaseNote) {
	return ResolveUIReleaseNotesForChannel(apiBase, repo, currentVersion, latestRel, ChannelStable, includeHistory)
}

// ResolveUIReleaseNotesForChannel produces the in-app update modal release notes for latestRel.
// It prefers the structured changelog.json at latestRel.TagName so the UI displays clean
// Chinese changelog items without GitHub Release download tables (and avoids extra GitHub API
// calls), falling back to GitHub Releases API payloads when changelog.json is unavailable.
func ResolveUIReleaseNotesForChannel(apiBase, repo, currentVersion string, latestRel *Release, channel ReleaseChannel, includeHistory bool) (string, []UpdateReleaseNote) {
	if latestRel == nil {
		return "", nil
	}
	ch, _ := NormalizeReleaseChannel(string(channel))
	resolvedRepo, resolvedAPI := ResolveRepoAndAPIBase(repo, apiBase)
	allowRawFetch := resolvedAPI == DefaultAPIBase || strings.TrimRight(strings.TrimSpace(githubRawBase), "/") != defaultRawBase
	if allowRawFetch && strings.TrimSpace(latestRel.TagName) != "" {
		if entries, err := FetchChangelog(resolvedRepo, latestRel.TagName, currentVersion); err == nil {
			if notes := ReleaseNotesFromChangelogForChannel(resolvedRepo, currentVersion, latestRel.TagName, latestRel, entries, ch, includeHistory); len(notes) > 0 {
				return notes[0].Body, notes
			}
		}
	}

	if !includeHistory {
		notes := ReleaseNotesFromHistory([]Release{*latestRel})
		return strings.TrimSpace(latestRel.Body), notes
	}

	history, histErr := FetchReleasesForChannel(resolvedAPI, resolvedRepo, currentVersion, ch, 20)
	var collected []Release
	if histErr == nil {
		collected = CollectIntermediateReleasesForChannel(currentVersion, latestRel.TagName, latestRel, history, ch)
	} else {
		collected = []Release{*latestRel}
	}
	return strings.TrimSpace(latestRel.Body), ReleaseNotesFromHistory(collected)
}
