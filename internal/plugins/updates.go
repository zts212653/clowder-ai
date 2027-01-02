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
	PluginSourceAuthHint
	Err error `json:"-"`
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
	entry         RegistryEntry
	failure       error
	name          string
	finishSuspend func(bool)
	needReload    bool
}

func (c *updateCandidate) fail(err error) {
	c.failure = err
	c.Error = err.Error()
	c.PluginSourceAuthHint = pluginSourceAuthHintFromError(err)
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
	addLoaded := func(lp *loadedPlugin) {
		key := lp.ID
		info := lp.toInfo()
		e := lp.Entry
		c := &updateCandidate{entry: e, name: info.Name, UpdateCheckItem: UpdateCheckItem{
			ID: key, CurrentVersion: info.Version, CurrentCommit: info.Commit, SourceType: info.SourceType, Source: e.Source,
			Checkable: e.Source != "" && (e.SourceType == "git" || e.SourceType == "local"), ChangeType: "none",
		}}
		if c.Checkable {
			k := sourceKey{e.SourceType, e.Source, e.Ref}
			groups[k] = append(groups[k], c)
		} else if apply {
			if ids == nil {
				return
			}
			c.fail(fmt.Errorf("不支持自动更新，请重新安装"))
		}
		items = append(items, c)
	}
	if ids == nil {
		for _, lp := range m.snapshotLoaded() {
			addLoaded(lp)
		}
	} else {
		seen := map[string]bool{}
		for _, id := range ids {
			key := strings.ToLower(strings.TrimSpace(id))
			if seen[key] {
				continue
			}
			seen[key] = true
			if lp, ok := m.loadedPlugin(key); ok && lp != nil {
				addLoaded(lp)
			} else if apply {
				c := &updateCandidate{name: key, UpdateCheckItem: UpdateCheckItem{ID: key, ChangeType: "none"}}
				c.fail(fmt.Errorf("未找到插件 %q", key))
				items = append(items, c)
			}
		}
	}
	if apply {
		defer func() {
			needReload := false
			anySuspended := false
			for _, c := range items {
				if c.UpdateAvailable && (c.Error == "" || c.needReload) {
					needReload = true
				}
				if c.finishSuspend != nil {
					anySuspended = true
					c.finishSuspend(false)
					c.finishSuspend = nil
				}
			}
			if needReload {
				m.Reload()
			} else if anySuspended {
				m.reconcileServices()
			}
		}()
	}
	for _, group := range groups {
		if err := m.processSource(ctx, group, apply); err != nil {
			for _, c := range group {
				c.fail(err)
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

	if c.UpdateAvailable {
		c.finishSuspend = m.suspendServicesScope(c.ID)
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
	prevEntry := entry
	prevVer := entry.InstalledVersion
	backupDir := ""
	if c.UpdateAvailable {
		var swapErr error
		backupDir, swapErr = stagePluginDirSwap(m.dir, c.ID, src.Dir)
		if swapErr != nil {
			m.mu.Unlock()
			return swapErr
		}
		entry.InstalledVersion = c.LatestVersion
		entry.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	entry.Commit = commit
	reg.Plugins[c.ID] = entry
	if err := m.writeRegistryLocked(reg); err != nil {
		if backupDir != "" {
			_ = restorePluginDirBackup(m.dir, c.ID, backupDir)
		}
		m.mu.Unlock()
		return err
	}
	if lp := m.loadedPluginLocked(c.ID); !c.UpdateAvailable && lp != nil {
		lp.Entry = entry
	}
	m.mu.Unlock()

	if c.UpdateAvailable {
		if err := m.runUpdateLifecycleHook(ctx, c.ID, src.Manifest, prevVer); err != nil {
			m.rollbackFailedPluginUpdate(c.ID, backupDir, true, prevEntry)
			c.needReload = true
			return fmt.Errorf("插件 %q 更新钩子失败: %w", c.ID, err)
		}
		if backupDir != "" {
			_ = procutil.RemoveAll(backupDir)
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
		PluginSourceAuthHint: c.PluginSourceAuthHint, Err: c.failure,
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
