package plugins

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type PluginUpdateResult struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Status         string `json:"status"`
	ChangeType     string `json:"changeType,omitempty"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	CurrentCommit  string `json:"currentCommit,omitempty"`
	LatestCommit   string `json:"latestCommit,omitempty"`
	Error          string `json:"error,omitempty"`
}

func pluginFiles(dir string) (map[string]string, error) {
	files := map[string]string{}
	err := walkPluginFiles(dir, func(path, rel string, d os.DirEntry) error {
		if d.IsDir() {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		h := sha256.New()
		if _, err = io.Copy(h, f); err != nil {
			return err
		}
		files[rel] = string(h.Sum(nil))
		return nil
	})
	return files, err
}

type updateCandidate struct {
	UpdateCheckItem
	entry   RegistryEntry
	failure error
	name    string
}

func (c *updateCandidate) fail(err error) {
	c.failure = err
	c.Error = err.Error()
}

// CheckUpdates verifies each plugin against its source. Only identical trees
// can advance the recorded commit without reinstalling or reloading.
func (m *Manager) CheckUpdates(ctx context.Context, id string) []UpdateCheckItem {
	var ids []string
	if id != "" {
		ids = []string{id}
	}
	items := m.runUpdates(ctx, ids, false)
	checks := make([]UpdateCheckItem, 0, len(items))
	for _, item := range items {
		checks = append(checks, item.UpdateCheckItem)
	}
	return checks
}

func (m *Manager) runUpdates(ctx context.Context, ids []string, apply bool) []*updateCandidate {
	if apply {
		m.opMu.Lock()
		defer m.opMu.Unlock()
	}
	type sourceKey struct{ kind, source, ref string }
	groups := map[sourceKey][]*updateCandidate{}
	var items []*updateCandidate
	m.mu.RLock()
	keys := m.order
	if ids != nil {
		keys = make([]string, 0, len(ids))
		seen := map[string]bool{}
		for _, id := range ids {
			key := strings.ToLower(strings.TrimSpace(id))
			if !seen[key] {
				keys = append(keys, key)
				seen[key] = true
			}
		}
	}
	for _, key := range keys {
		lp := m.loaded[key]
		if lp == nil {
			if apply {
				c := &updateCandidate{name: key, UpdateCheckItem: UpdateCheckItem{ID: key, ChangeType: "none"}}
				c.fail(fmt.Errorf("未找到插件 %q", key))
				items = append(items, c)
			}
			continue
		}
		info := lp.toInfo()
		e := lp.Entry
		isBundled := lp.Bundled || info.SourceType == "bundled"
		srcType := info.SourceType
		if isBundled {
			srcType = "bundled"
		}
		c := &updateCandidate{entry: e, name: info.Name, UpdateCheckItem: UpdateCheckItem{
			ID: key, CurrentVersion: info.Version, CurrentCommit: info.Commit, SourceType: srcType, Source: e.Source,
			Checkable: !isBundled && e.Source != "" && (e.SourceType == "git" || e.SourceType == "local"), ChangeType: "none",
		}}
		if c.Checkable {
			k := sourceKey{e.SourceType, e.Source, e.Ref}
			groups[k] = append(groups[k], c)
		} else if apply {
			if ids == nil {
				continue
			}
			if isBundled {
				c.fail(fmt.Errorf("预装插件随安装包更新，无需单独更新"))
			} else {
				c.fail(fmt.Errorf("不支持自动更新，请重新安装"))
			}
		}
		items = append(items, c)
	}
	m.mu.RUnlock()
	for _, group := range groups {
		if err := m.processSource(ctx, group, apply); err != nil {
			for _, c := range group {
				c.fail(err)
			}
		}
	}
	if apply {
		for _, c := range items {
			if c.UpdateAvailable && c.Error == "" {
				m.Reload()
				break
			}
		}
	}
	return items
}

func (m *Manager) processSource(ctx context.Context, group []*updateCandidate, apply bool) error {
	e := group[0].entry
	source, err := resolveUpdateSource(e.SourceType, e.Source)
	if err != nil {
		return err
	}
	root, commit := source, ""
	if e.SourceType == "git" {
		ref := e.Ref
		matchedSource, hasMatchedSource := m.matchPluginSourceForURL(source)
		if !apply {
			var (
				head string
				err  error
			)
			if hasMatchedSource && matchedSource.HasResolveRefHook() {
				var rres PluginSourceResolveRefResult
				rres, err = matchedSource.ResolveRef(ctx, PluginSourceResolveRefRequest{
					SourceURL: source,
					Ref:       e.Ref,
				})
				head = strings.TrimSpace(rres.Commit)
			} else {
				head, err = resolveRemoteGitHead(ctx, source, e.Ref)
			}
			if err != nil {
				return err
			}
			var pending []*updateCandidate
			for _, c := range group {
				if head != "" && c.entry.Commit == head {
					c.LatestCommit = shortCommit(head)
					c.LatestVersion = c.CurrentVersion
				} else {
					pending = append(pending, c)
				}
			}
			group = pending
			if len(group) == 0 {
				return nil
			}
			if head != "" && (hasMatchedSource || func() bool { _, _, ok := parseGitHubHTTPSRepo(source); return ok }()) {
				ref = head
			}
		}
		tmp, err := os.MkdirTemp("", "clowder-plugin-update-*")
		if err != nil {
			return err
		}
		defer procutil.RemoveAll(tmp)
		if hasMatchedSource && matchedSource.HasFetchHook() {
			subpath := ""
			if len(group) == 1 {
				subpath = group[0].entry.Subpath
			}
			root, commit, err = m.fetchFromActivePluginSource(ctx, matchedSource, source, subpath, ref, tmp)
		} else {
			root = filepath.Join(tmp, "repo")
			commit, err = fetchGitSource(ctx, source, ref, root)
		}
		if err != nil {
			for _, c := range group {
				c.fail(err)
			}
			return nil
		}
	}
	for _, c := range group {
		if err := m.comparePlugin(ctx, c, root, commit, apply); err != nil {
			c.fail(err)
		}
	}
	return nil
}

func (m *Manager) comparePlugin(ctx context.Context, c *updateCandidate, root, commit string, apply bool) error {
	c.LatestCommit = shortCommit(commit)
	sub := c.entry.Subpath
	if sub == "" {
		sub = "."
	}
	plugins, err := discoverPluginsInDir(root, sub)
	if err != nil {
		return err
	}
	src := plugins[0]
	if src.Manifest.ID != c.ID || builtinIDSet()[c.ID] {
		return fmt.Errorf("无法更新插件 %q，来源标识为 %q", c.ID, src.Manifest.ID)
	}
	c.LatestVersion = src.Manifest.Version
	source, err := pluginFiles(src.Dir)
	if err != nil {
		return err
	}
	installed, err := pluginFiles(filepath.Join(m.dir, c.ID))
	if err != nil {
		return err
	}
	c.UpdateAvailable = !maps.Equal(source, installed)
	if c.UpdateAvailable {
		c.ChangeType = "content"
		if c.CurrentVersion != c.LatestVersion {
			c.ChangeType = "version"
		}
		if !apply {
			return nil
		}
	} else if commit == "" || commit == c.entry.Commit {
		return nil
	}

	m.mu.Lock()
	reg := m.readRegistryLocked()
	entry, ok := reg.Plugins[c.ID]
	if ok && !c.UpdateAvailable {
		// A concurrent check may already have advanced exactly this baseline.
		verified := c.entry
		verified.Commit = commit
		if entry == verified {
			m.mu.Unlock()
			return nil
		}
	}
	if !ok || entry != c.entry {
		m.mu.Unlock()
		return fmt.Errorf("插件 %q 登记已变化，请重试", c.ID)
	}
	prevVer := entry.InstalledVersion
	if c.UpdateAvailable {
		if err := installPluginDirAtomic(m.dir, c.ID, src.Dir); err != nil {
			m.mu.Unlock()
			return err
		}
		entry.InstalledVersion = c.LatestVersion
		entry.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	entry.Commit = commit
	reg.Plugins[c.ID] = entry
	if err := m.writeRegistryLocked(reg); err != nil {
		m.mu.Unlock()
		return err
	}
	if lp := m.loaded[c.ID]; !c.UpdateAvailable && lp != nil {
		lp.Entry = entry
	}
	m.mu.Unlock()

	if c.UpdateAvailable {
		if err := m.runUpdateLifecycleHook(ctx, c.ID, src.Manifest, prevVer); err != nil {
			return fmt.Errorf("插件 %q 更新钩子失败: %w", c.ID, err)
		}
	}
	return nil
}

func (c *updateCandidate) result() PluginUpdateResult {
	status := "unchanged"
	if c.Error != "" {
		status = "failed"
	} else if c.UpdateAvailable {
		status = "updated"
	}
	return PluginUpdateResult{
		ID: c.ID, Name: c.name, Status: status, ChangeType: c.ChangeType,
		CurrentVersion: c.CurrentVersion, LatestVersion: c.LatestVersion,
		CurrentCommit: c.CurrentCommit, LatestCommit: c.LatestCommit, Error: c.Error,
	}
}

func (m *Manager) Update(ctx context.Context, id string) (PluginInfo, PluginUpdateResult, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if id == "" {
		return PluginInfo{}, PluginUpdateResult{}, fmt.Errorf("缺少插件 ID")
	}
	for _, c := range m.runUpdates(ctx, []string{id}, true) {
		result := c.result()
		if c.Error != "" {
			return PluginInfo{}, result, c.failure
		}
		for _, p := range m.List() {
			if p.ID == id {
				return p, result, nil
			}
		}
	}
	return PluginInfo{}, PluginUpdateResult{}, fmt.Errorf("未找到插件 %q", id)
}

// UpdateAll rechecks only the requested plugins. Omitting ids updates all
// supported sources, while an explicit empty slice selects nothing.
func (m *Manager) UpdateAll(ctx context.Context, ids ...string) (updated []PluginInfo, errs []string, results []PluginUpdateResult) {
	items := m.runUpdates(ctx, ids, true)
	byID := map[string]PluginInfo{}
	for _, p := range m.List() {
		byID[p.ID] = p
	}
	results = make([]PluginUpdateResult, 0, len(items))
	for _, c := range items {
		result := c.result()
		results = append(results, result)
		if result.Status == "failed" {
			errs = append(errs, c.ID+": "+c.Error)
		} else if result.Status == "updated" {
			updated = append(updated, byID[c.ID])
		}
	}
	return
}
