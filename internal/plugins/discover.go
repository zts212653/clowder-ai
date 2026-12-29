package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	// DiscoverTopic is the GitHub repository topic convention for zero-PR plugin discovery.
	DiscoverTopic           = "clowder-plugin"
	OfficialPluginsRepo     = "zts212653/clowder-ai-plugins"
	discoverCacheFile       = "discover-cache.json"
	discoverTTL             = 10 * time.Minute
	discoverAuthRequiredTTL = 2 * time.Minute
	discoverPartialErrorTTL = 1 * time.Minute
	discoverFetchTimeout    = 30 * time.Second
	discoverRawFresh        = 10 * time.Minute
	discoverCatalogAge      = 48 * time.Hour
)

// Overridable endpoints for unit tests.
var (
	discoverCatalogURLs = []string{
		"https://raw.githubusercontent.com/zts212653/clowder-ai-plugins/dist/discover.json",
		"https://cdn.jsdelivr.net/gh/zts212653/clowder-ai-plugins@dist/discover.json",
	}
	discoverGitHubAPI = "https://api.github.com"
	discoverGitHubRaw = "https://raw.githubusercontent.com"
)

// DiscoveredPlugin represents one validated CLI plugin discovered from GitHub (via pre-built catalog or live topic search).
type DiscoveredPlugin struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Version          string   `json:"version"`
	Description      string   `json:"description,omitempty"`
	Author           string   `json:"author,omitempty"`
	Kind             string   `json:"kind"`
	Color            string   `json:"color,omitempty"`
	IconURL          string   `json:"iconUrl,omitempty"`
	Repo             string   `json:"repo"` // owner/repo
	RepoURL          string   `json:"repoUrl"`
	Source           string   `json:"source"` // canonical https://github.com/<owner>/<repo>.git
	Subpath          string   `json:"subpath,omitempty"`
	DefaultBranch    string   `json:"defaultBranch,omitempty"`
	Owner            string   `json:"owner,omitempty"`
	OwnerAvatar      string   `json:"ownerAvatar,omitempty"`
	Stars            int      `json:"stars"`
	License          string   `json:"license,omitempty"`
	PushedAt         string   `json:"pushedAt,omitempty"`
	Official         bool     `json:"official,omitempty"`
	SourceID         string   `json:"sourceId,omitempty"`
	SourceName       string   `json:"sourceName,omitempty"`
	SourceBadge      string   `json:"sourceBadge,omitempty"`
	HasHook          bool     `json:"hasHook,omitempty"`
	HookActions      []string `json:"hookActions,omitempty"`
	Capabilities     []string `json:"capabilities,omitempty"`
	Installed        bool     `json:"installed,omitempty"`
	InstalledVersion string   `json:"installedVersion,omitempty"`
}

// UpdateAvailable reports whether the catalog version is strictly newer than the locally
// installed version. Missing or non-semver versions stay conservative and return false.
func (p DiscoveredPlugin) UpdateAvailable() bool {
	if !p.Installed {
		return false
	}
	cmp, ok := comparePluginSemver(p.Version, p.InstalledVersion)
	return ok && cmp > 0
}

// DiscoverSourceStatus reports per-source discovery counts and non-fatal errors.
type DiscoverSourceStatus struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Badge          string `json:"badge,omitempty"`
	Count          int    `json:"count"`
	Error          string `json:"error,omitempty"`
	Official       bool   `json:"official,omitempty"`
	AuthRequired   bool   `json:"authRequired,omitempty"`
	AuthLabel      string `json:"authLabel,omitempty"`
	AuthMessage    string `json:"authMessage,omitempty"`
	AuthPluginID   string `json:"authPluginId,omitempty"`
	CanBrowserAuth bool   `json:"canBrowserAuth,omitempty"`
}

// DiscoverResponse is returned by GET /api/v1/plugins/discover and `clowder plugin discover`.
type DiscoverResponse struct {
	Topic     string                 `json:"topic"`
	Source    string                 `json:"source"` // "catalog" | "github" | "cache" | "merged"
	UpdatedAt string                 `json:"updatedAt,omitempty"`
	Stale     bool                   `json:"stale,omitempty"`
	Error     string                 `json:"error,omitempty"`
	Sources   []DiscoverSourceStatus `json:"sources,omitempty"`
	Plugins   []DiscoveredPlugin     `json:"plugins"`
}

// DiscoverOptions controls how Discover fetches the plugin catalog.
type DiscoverOptions struct {
	Refresh bool // bypass 10-minute TTL cache
	Direct  bool // skip pre-aggregated catalog and query GitHub Search API directly
}

type discoverCatalogDoc struct {
	Version   int                `json:"version"`
	Topic     string             `json:"topic,omitempty"`
	Generated string             `json:"generated"`
	RepoCount int                `json:"repoCount,omitempty"`
	Plugins   []DiscoveredPlugin `json:"plugins"`
}

type discoverDiskCache struct {
	Source             string                 `json:"source"`
	UpdatedAt          string                 `json:"updatedAt"`
	Error              string                 `json:"error,omitempty"`
	SourcesFingerprint string                 `json:"sourcesFingerprint,omitempty"`
	Sources            []DiscoverSourceStatus `json:"sources,omitempty"`
	Plugins            []DiscoveredPlugin     `json:"plugins"`
}

type discoverGitHubCache struct {
	source    string
	updatedAt string
	plugins   []DiscoveredPlugin
	cachedAt  time.Time
}

type discoverFlight struct {
	done    chan struct{}
	fp      string
	cancel  context.CancelFunc
	waiters int
	resp    DiscoverResponse
}

type discoverRepoMemo struct {
	plugins []DiscoveredPlugin
	soon    bool // fetched within discoverRawFresh after repo push (may see stale raw CDN 404)
}

type discoverState struct {
	mu          sync.Mutex
	cached      *discoverDiskCache
	cachedAt    time.Time
	githubCache *discoverGitHubCache
	inFlight    *discoverFlight
	repoMemo    map[string]discoverRepoMemo
}

// Discover returns plugins from all active discovery sources (plugin-contributed sources + GitHub).
// Strategy:
//  1. Return fresh in-memory or disk cache immediately unless Refresh/Direct is set.
//  2. If an expired cache matching current discovery sources (including auth session state) exists,
//     return it immediately with Stale=true and trigger a single-flight background refresh (SWR).
//  3. Coalesce concurrent cold-start / refresh requests via singleflight so all waiters share one
//     upstream fetch result without re-hitting GitHub or custom sources.
//  4. Query GitHub (concurrently racing pre-aggregated discover.json mirrors, with independent TTL
//     caching) concurrently with any active host-extension plugin sources.
//  5. Merge results by source priority (higher priority wins on duplicate plugin ID).
//  6. If all sources fail, honestly return stale disk cache alongside the error.
func (m *Manager) Discover(ctx context.Context, opts DiscoverOptions) DiscoverResponse {
	st := m.ensureDiscoverState()
	now := time.Now().UTC()
	customSources := m.ActivePluginSources()
	fp := pluginSourcesFingerprint(customSources)

	// 1. Fast path: fresh cache, or stale-while-revalidate on expired cache.
	if !opts.Refresh && !opts.Direct {
		if resp, ok := m.tryCachedDiscover(st, now, fp); ok {
			if resp.Stale {
				m.triggerBackgroundDiscoverRefresh(st)
			}
			return resp
		}
	}

	if err := ctx.Err(); err != nil {
		if !opts.Refresh && !opts.Direct {
			if resp, ok := m.tryCachedDiscover(st, now, fp); ok {
				return resp
			}
		}
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "github", Error: err.Error(),
			Plugins: []DiscoveredPlugin{},
		}
	}

	if opts.Direct {
		if len(customSources) == 0 {
			return m.discoverGitHubOnly(ctx, st, now, opts, fp)
		}
		return m.discoverMerged(ctx, st, now, opts, customSources, fp)
	}

	// 2. Coalesce concurrent refreshes onto a single in-flight fetch (singleflight).
	for attempt := 0; attempt < 2; attempt++ {
		customSources = m.ActivePluginSources()
		fp = pluginSourcesFingerprint(customSources)

		st.mu.Lock()
		flight := st.inFlight
		if flight == nil {
			fetchCtx, fetchCancel := context.WithTimeout(context.Background(), discoverFetchTimeout)
			flight = &discoverFlight{
				done:    make(chan struct{}),
				fp:      fp,
				cancel:  fetchCancel,
				waiters: 1,
			}
			st.inFlight = flight
			st.mu.Unlock()

			fetchSources := append([]ActivePluginSource(nil), customSources...)
			fetchNow := time.Now().UTC()
			go func(f *discoverFlight) {
				defer fetchCancel()
				var resp DiscoverResponse
				if len(fetchSources) == 0 {
					resp = m.discoverGitHubOnly(fetchCtx, st, fetchNow, opts, f.fp)
				} else {
					resp = m.discoverMerged(fetchCtx, st, fetchNow, opts, fetchSources, f.fp)
				}
				st.mu.Lock()
				f.resp = resp
				if st.inFlight == f {
					st.inFlight = nil
				}
				close(f.done)
				st.mu.Unlock()
			}(flight)
		} else {
			flight.waiters++
			st.mu.Unlock()
		}

		select {
		case <-flight.done:
			st.mu.Lock()
			if flight.waiters > 0 {
				flight.waiters--
			}
			resp := flight.resp
			flightFP := flight.fp
			st.mu.Unlock()
			if flightFP == fp || attempt == 1 {
				return m.cloneDiscoverResponseWithInstalled(resp)
			}
			// Sources or auth state changed while waiting; retry once against the new fingerprint.
			if !opts.Refresh {
				if cachedResp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok && !cachedResp.Stale {
					return cachedResp
				}
			}
		case <-ctx.Done():
			st.mu.Lock()
			if flight.waiters > 0 {
				flight.waiters--
			}
			shouldCancel := flight.waiters == 0
			cancelFn := flight.cancel
			st.mu.Unlock()
			if shouldCancel {
				if cancelFn != nil {
					cancelFn()
				}
				<-flight.done
			}
			if !opts.Refresh {
				if resp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok {
					return resp
				}
			}
			return DiscoverResponse{
				Topic: DiscoverTopic, Source: "github", Error: ctx.Err().Error(),
				Plugins: []DiscoveredPlugin{},
			}
		}
	}

	return DiscoverResponse{Topic: DiscoverTopic, Source: "github", Plugins: []DiscoveredPlugin{}}
}

// WarmDiscoverCache preloads the plugin discovery cache shortly after startup when no fresh
// cache is available. Callers own the goroutine and must pass a lifecycle context so shutdown
// cancels the delay and fetch before the cache directory can be recreated.
func (m *Manager) WarmDiscoverCache(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	timer := time.NewTimer(1500 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
	}
	if ctx.Err() != nil {
		return
	}
	st := m.ensureDiscoverState()
	fp := pluginSourcesFingerprint(m.ActivePluginSources())
	if resp, ok := m.tryCachedDiscover(st, time.Now().UTC(), fp); ok && !resp.Stale {
		return
	}
	wctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	m.Discover(wctx, DiscoverOptions{Refresh: true})
}

// InvalidateDiscoverCache clears in-memory and on-disk plugin discovery caches.
func (m *Manager) InvalidateDiscoverCache() {
	m.mu.Lock()
	st := m.discover
	m.mu.Unlock()
	if st != nil {
		st.mu.Lock()
		st.cached = nil
		st.cachedAt = time.Time{}
		st.githubCache = nil
		st.mu.Unlock()
	}
	if m.dir != "" {
		_ = procutil.Remove(m.discoverCachePath())
	}
}

func (m *Manager) triggerBackgroundDiscoverRefresh(st *discoverState) {
	st.mu.Lock()
	already := st.inFlight != nil
	st.mu.Unlock()
	if already {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
		defer cancel()
		m.Discover(ctx, DiscoverOptions{Refresh: true})
	}()
}

func authSessionStamp(path string) string {
	p := strings.TrimSpace(path)
	if p == "" {
		return "none"
	}
	fi, err := os.Stat(p)
	if err != nil {
		return "missing"
	}
	return fmt.Sprintf("present:%d:%d", fi.Size(), fi.ModTime().UnixNano())
}

func authSessionsFingerprint(paths []string) string {
	if len(paths) == 0 {
		return "none"
	}
	stamps := make([]string, 0, len(paths))
	for _, p := range paths {
		stamps = append(stamps, filepath.Base(p)+"="+authSessionStamp(p))
	}
	sort.Strings(stamps)
	return strings.Join(stamps, ",")
}

func pluginSourcesFingerprint(sources []ActivePluginSource) string {
	if len(sources) == 0 {
		return "github-only"
	}
	parts := make([]string, 0, len(sources))
	for _, s := range sources {
		authPaths := pluginAuthSessionPaths(s.PluginsDir, s.PluginID, s.AuthSessionPath())
		parts = append(parts, fmt.Sprintf("%s:%s:%s:%s:%d:%s",
			s.PluginID, s.Spec.ID, s.Spec.Repo, s.Spec.Source, s.Spec.Priority, authSessionsFingerprint(authPaths)))
	}
	sort.Strings(parts)
	return strings.Join(parts, "|")
}

func (m *Manager) discoverGitHubOnly(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions, fp string) DiscoverResponse {
	list, src, upd, errMsg := m.fetchGitHubPlugins(ctx, st, now, opts)
	if errMsg == "" {
		statuses := []DiscoverSourceStatus{{ID: "github", Name: "GitHub", Count: len(list)}}
		return m.storeAndBuildDiscoverResponse(st, now, src, upd, fp, list, statuses, "")
	}
	if disk, _, ok := m.readDiscoverCache(); ok && len(disk.Plugins) > 0 {
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt,
			Stale: true, Error: errMsg, Sources: disk.Sources, Plugins: m.annotateInstalled(disk.Plugins),
		}
	}
	return DiscoverResponse{
		Topic: DiscoverTopic, Source: "github", Error: errMsg,
		Sources: []DiscoverSourceStatus{{ID: "github", Name: "GitHub", Error: errMsg}},
		Plugins: []DiscoveredPlugin{},
	}
}

func (m *Manager) fetchGitHubPlugins(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions) (list []DiscoveredPlugin, src, upd, errMsg string) {
	if !opts.Refresh && !opts.Direct {
		st.mu.Lock()
		if gh := st.githubCache; gh != nil && now.Sub(gh.cachedAt) < discoverTTL {
			cachedList := cloneDiscoverSlice(gh.plugins)
			cachedSrc, cachedUpd := gh.source, gh.updatedAt
			st.mu.Unlock()
			return cachedList, cachedSrc, cachedUpd, ""
		}
		st.mu.Unlock()
	}

	client := netproxy.NewHTTPClient(25 * time.Second)
	var catalogErr error
	if !opts.Direct && !strings.EqualFold(strings.TrimSpace(os.Getenv("CLOWDER_PLUGIN_CATALOG")), "off") {
		items, genAt, err := fetchDiscoverCatalog(ctx, client, now)
		if err == nil {
			updAt := firstNonEmpty(genAt, now.Format(time.RFC3339))
			m.storeGitHubDiscoverCache(st, now, "catalog", updAt, items)
			return items, "catalog", updAt, ""
		}
		catalogErr = err
	}
	items, ghErr := fetchDiscoverFromGitHub(ctx, client, st, now)
	if ghErr == nil {
		updAt := now.Format(time.RFC3339)
		m.storeGitHubDiscoverCache(st, now, "github", updAt, items)
		return items, "github", updAt, ""
	}
	msg := formatDiscoverFetchError(ghErr)
	if catalogErr != nil {
		return nil, "github", "", fmt.Sprintf("预聚合索引与 GitHub 直连均失败：%s", msg)
	}
	return nil, "github", "", msg
}

func (m *Manager) storeGitHubDiscoverCache(st *discoverState, now time.Time, src, upd string, list []DiscoveredPlugin) {
	st.mu.Lock()
	st.githubCache = &discoverGitHubCache{
		source:    src,
		updatedAt: upd,
		plugins:   cloneDiscoverSlice(list),
		cachedAt:  now,
	}
	st.mu.Unlock()
}

type discoverSourceResult struct {
	status   DiscoverSourceStatus
	priority int
	plugins  []DiscoveredPlugin
	ok       bool
}

func (m *Manager) discoverMerged(ctx context.Context, st *discoverState, now time.Time, opts DiscoverOptions, customSources []ActivePluginSource, fp string) DiscoverResponse {
	results := make([]discoverSourceResult, len(customSources)+1)
	var wg sync.WaitGroup
	for i, cs := range customSources {
		idx, src := i, cs
		wg.Add(1)
		go func() {
			defer wg.Done()
			items, err := src.Discover(ctx, opts)
			res := discoverSourceResult{
				priority: src.Spec.Priority,
				status: DiscoverSourceStatus{
					ID:       src.Spec.ID,
					Name:     src.Spec.Name,
					Badge:    firstNonEmpty(src.Spec.Badge, src.Spec.Name),
					Official: src.Spec.Official,
				},
			}
			if err != nil {
				var authErr *ErrPluginSourceAuthRequired
				if errors.As(err, &authErr) {
					res.status.AuthRequired = true
					res.status.AuthLabel = authErr.AuthLabel
					res.status.AuthMessage = authErr.Error()
					res.status.AuthPluginID = authErr.PluginID
					res.status.CanBrowserAuth = authErr.CanBrowserAuth
				} else {
					res.status.Error = err.Error()
				}
			} else {
				res.ok = true
				res.plugins = items
				res.status.Count = len(items)
			}
			results[idx] = res
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		items, _, _, errMsg := m.fetchGitHubPlugins(ctx, st, now, opts)
		res := discoverSourceResult{
			priority: 0,
			status:   DiscoverSourceStatus{ID: "github", Name: "GitHub"},
		}
		if errMsg != "" {
			res.status.Error = errMsg
		} else {
			res.ok = true
			res.plugins = items
			res.status.Count = len(items)
		}
		results[len(customSources)] = res
	}()
	wg.Wait()

	sort.SliceStable(results, func(i, j int) bool {
		return results[i].priority > results[j].priority
	})

	var (
		merged   []DiscoveredPlugin
		statuses = make([]DiscoverSourceStatus, 0, len(results))
		seen     = map[string]bool{}
		anyOK    bool
		errParts []string
	)
	for _, r := range results {
		statuses = append(statuses, r.status)
		if r.ok {
			anyOK = true
			for _, it := range r.plugins {
				if seen[it.ID] {
					continue
				}
				seen[it.ID] = true
				merged = append(merged, it)
			}
		} else if r.status.Error != "" {
			errParts = append(errParts, fmt.Sprintf("%s: %s", r.status.Name, r.status.Error))
		}
	}
	if !anyOK {
		combined := strings.Join(errParts, "; ")
		if disk, _, ok := m.readDiscoverCache(); ok && len(disk.Plugins) > 0 {
			return DiscoverResponse{
				Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt,
				Stale: true, Error: combined, Sources: statuses, Plugins: m.annotateInstalled(disk.Plugins),
			}
		}
		return DiscoverResponse{
			Topic: DiscoverTopic, Source: "merged", Error: combined,
			Sources: statuses, Plugins: []DiscoveredPlugin{},
		}
	}

	sortDiscoveredPlugins(merged)
	partialErr := ""
	if len(errParts) > 0 {
		partialErr = "部分插件源暂不可达（其余来源已正常加载）：" + strings.Join(errParts, "；")
	}
	// Auth-required snapshots are cached with a shorter TTL and keyed by each source's auth
	// session file stat in fp, so reopening Discover stays instant while signing in invalidates immediately.
	return m.storeAndBuildDiscoverResponse(st, now, "merged", now.Format(time.RFC3339), fp, merged, statuses, partialErr)
}

func (m *Manager) invalidateDiscoverCacheIfSourcesChanged() {
	m.mu.Lock()
	st := m.discover
	m.mu.Unlock()
	if st == nil {
		return
	}
	fp := pluginSourcesFingerprint(m.ActivePluginSources())
	st.mu.Lock()
	if st.cached != nil && st.cached.SourcesFingerprint != "" && st.cached.SourcesFingerprint != fp {
		st.cached = nil
		st.cachedAt = time.Time{}
	}
	st.mu.Unlock()
}

func cacheMatchesFingerprint(cached *discoverDiskCache, fp string) bool {
	if cached == nil {
		return false
	}
	// Legacy caches written before SourcesFingerprint was added are treated as stale when custom sources exist.
	if cached.SourcesFingerprint == "" {
		return fp == "github-only"
	}
	return cached.SourcesFingerprint == fp
}

func isValidDiscoverCache(cached *discoverDiskCache) bool {
	return cached != nil && strings.TrimSpace(cached.UpdatedAt) != ""
}

func hasAuthRequiredSource(sources []DiscoverSourceStatus) bool {
	for _, s := range sources {
		if s.AuthRequired {
			return true
		}
	}
	return false
}

func effectiveDiscoverCacheTTL(cached *discoverDiskCache) time.Duration {
	if cached == nil {
		return discoverTTL
	}
	if strings.TrimSpace(cached.Error) != "" {
		return discoverPartialErrorTTL
	}
	if hasAuthRequiredSource(cached.Sources) {
		return discoverAuthRequiredTTL
	}
	return discoverTTL
}

func (m *Manager) tryCachedDiscover(st *discoverState, now time.Time, fp string) (DiscoverResponse, bool) {
	st.mu.Lock()
	if cacheMatchesFingerprint(st.cached, fp) && isValidDiscoverCache(st.cached) {
		cp := cloneDiscoverSlice(st.cached.Plugins)
		src, upd, errMsg := st.cached.Source, st.cached.UpdatedAt, st.cached.Error
		sources := append([]DiscoverSourceStatus(nil), st.cached.Sources...)
		stale := now.Sub(st.cachedAt) >= effectiveDiscoverCacheTTL(st.cached)
		st.mu.Unlock()
		return DiscoverResponse{Topic: DiscoverTopic, Source: src, UpdatedAt: upd, Stale: stale, Error: errMsg, Sources: sources, Plugins: m.annotateInstalled(cp)}, true
	}
	st.mu.Unlock()

	if disk, modTime, ok := m.readDiscoverCache(); ok && cacheMatchesFingerprint(&disk, fp) && isValidDiscoverCache(&disk) {
		st.mu.Lock()
		st.cached = &disk
		st.cachedAt = modTime
		st.mu.Unlock()
		stale := now.Sub(modTime) >= effectiveDiscoverCacheTTL(&disk)
		return DiscoverResponse{Topic: DiscoverTopic, Source: "cache", UpdatedAt: disk.UpdatedAt, Stale: stale, Error: disk.Error, Sources: append([]DiscoverSourceStatus(nil), disk.Sources...), Plugins: m.annotateInstalled(disk.Plugins)}, true
	}
	return DiscoverResponse{}, false
}

func (m *Manager) storeAndBuildDiscoverResponse(st *discoverState, now time.Time, source, upd, fp string, list []DiscoveredPlugin, statuses []DiscoverSourceStatus, errMsg string) DiscoverResponse {
	cacheDoc := discoverDiskCache{
		Source:             source,
		UpdatedAt:          upd,
		Error:              errMsg,
		SourcesFingerprint: fp,
		Sources:            append([]DiscoverSourceStatus(nil), statuses...),
		Plugins:            cloneDiscoverSlice(list),
	}
	st.mu.Lock()
	st.cached = &cacheDoc
	st.cachedAt = now
	st.mu.Unlock()
	m.writeDiscoverCache(cacheDoc)
	return DiscoverResponse{
		Topic: DiscoverTopic, Source: source, UpdatedAt: upd, Error: errMsg,
		Sources: append([]DiscoverSourceStatus(nil), statuses...), Plugins: m.annotateInstalled(cloneDiscoverSlice(list)),
	}
}

func (m *Manager) cloneDiscoverResponseWithInstalled(resp DiscoverResponse) DiscoverResponse {
	resp.Sources = append([]DiscoverSourceStatus(nil), resp.Sources...)
	resp.Plugins = m.annotateInstalled(cloneDiscoverSlice(resp.Plugins))
	return resp
}

func (m *Manager) ensureDiscoverState() *discoverState {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.discover == nil {
		m.discover = &discoverState{repoMemo: map[string]discoverRepoMemo{}}
	}
	return m.discover
}

func (m *Manager) annotateInstalled(items []DiscoveredPlugin) []DiscoveredPlugin {
	installed := map[string]PluginInfo{}
	for _, info := range m.List() {
		installed[info.ID] = info
	}
	out := make([]DiscoveredPlugin, len(items))
	for i, it := range items {
		if cur, ok := installed[it.ID]; ok {
			it.Installed = true
			it.InstalledVersion = cur.Version
			if it.IconURL == "" && cur.IconURL != "" {
				it.IconURL = cur.IconURL
			}
		} else {
			it.Installed = false
			it.InstalledVersion = ""
		}
		out[i] = it
	}
	return out
}

func (m *Manager) discoverCachePath() string {
	return filepath.Join(m.dir, discoverCacheFile)
}

func (m *Manager) readDiscoverCache() (discoverDiskCache, time.Time, bool) {
	p := m.discoverCachePath()
	fi, err := os.Stat(p)
	if err != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	var doc discoverDiskCache
	if json.Unmarshal(raw, &doc) != nil {
		return discoverDiskCache{}, time.Time{}, false
	}
	return doc, fi.ModTime().UTC(), true
}

func (m *Manager) writeDiscoverCache(doc discoverDiskCache) {
	if m.dir == "" {
		return
	}
	_ = os.MkdirAll(m.dir, 0o755)
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	b = append(b, '\n')
	_ = procutil.WriteFileAtomic(m.discoverCachePath(), b, 0o644)
}
