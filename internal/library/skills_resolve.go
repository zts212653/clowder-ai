package library

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type resolvedConflictTask struct {
	name   string
	group  *skillDirGroup
	agents []string // effective IDs including SameAs twins
}

// ListUnmanagedSkillConflicts enumerates current unmanaged skill conflicts without
// running a full Sync(). Used by CLI --all resolution.
func (m *Manager) ListUnmanagedSkillConflicts() ([]SkillConflictItem, error) {
	loc := m.resolvedLocale()
	lib, _, err := m.loadReadOnly(loc)
	if err != nil {
		return nil, err
	}
	groups := groupSkillTargets(m.targets())
	if len(groups) == 0 || len(lib.Skills) == 0 {
		return []SkillConflictItem{}, nil
	}

	var items []SkillConflictItem
	for _, sk := range lib.Skills {
		for _, g := range groups {
			if !skillAssignedToGroup(sk, g) {
				continue
			}
			dst := filepath.Join(g.primary.SkillsDir, sk.Name)
			if _, lerr := os.Lstat(dst); lerr != nil {
				if os.IsNotExist(lerr) {
					continue
				}
				return nil, fmt.Errorf("inspect skill %q at %s: %w", sk.Name, dst, lerr)
			}
			if m.isManagedSkillEntry(dst, sk.Name) {
				continue
			}
			items = append(items, SkillConflictItem{
				Name:   sk.Name,
				Agents: groupEffectiveIDs(g),
			})
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Name != items[j].Name {
			return items[i].Name < items[j].Name
		}
		return strings.Join(items[i].Agents, ",") < strings.Join(items[j].Agents, ",")
	})
	return items, nil
}

// ResolveSkillConflicts resolves multiple unmanaged skill conflicts in a single lock,
// with one full sync pass and strict two-phase persistence to prevent problem drift.
func (m *Manager) ResolveSkillConflicts(action string, items []SkillConflictItem) ([]SkillBackup, []SkillConflictResolution, SyncResult, error) {
	action = strings.TrimSpace(action)
	if action != SkillResolveActionTakeover && action != SkillResolveActionStop {
		return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
			Err: fmt.Errorf("invalid resolve action %q (expected %q or %q)", action, SkillResolveActionTakeover, SkillResolveActionStop),
		}
	}
	if len(items) == 0 {
		return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
			Err: errors.New("at least one conflict item is required"),
		}
	}
	for _, item := range items {
		if err := validateSkillName(item.Name); err != nil {
			return nil, nil, SyncResult{}, &SkillResolveBadRequestError{Err: err}
		}
		if len(uniqueSortedStrings(item.Agents)) == 0 {
			return nil, nil, SyncResult{}, &SkillResolveBadRequestError{
				Err: fmt.Errorf("skill %q requires at least one agent", item.Name),
			}
		}
	}

	var (
		backups []SkillBackup
		results []SkillConflictResolution
		res     SyncResult
	)
	err := m.withLockedLibrary(func(lib *Library, isFresh bool) error {
		targets := m.targets()
		groups := groupSkillTargets(targets)
		groupByAgent := buildGroupByAgent(groups)
		skillByName := buildSkillIndex(lib)
		tasks, initResults := normalizeConflictTasks(items, groupByAgent)

		var rErr error
		if action == SkillResolveActionTakeover {
			backups, results, res, rErr = m.resolveTakeoverLocked(lib, isFresh, targets, skillByName, tasks, initResults)
		} else {
			backups, results, res, rErr = m.resolveStopLocked(lib, isFresh, targets, groups, skillByName, tasks, initResults)
		}
		return rErr
	})
	return backups, results, res, err
}

func (m *Manager) resolveTakeoverLocked(
	lib *Library,
	isFresh bool,
	targets []*Target,
	skillByName map[string]int,
	tasks []resolvedConflictTask,
	results []SkillConflictResolution,
) ([]SkillBackup, []SkillConflictResolution, SyncResult, error) {
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return nil, results, SyncResult{}, &SkillResolveError{Err: err, Results: results}
	}
	copyMode := lib.SkillMode == "copy"
	backupRoot := ""
	var backups []SkillBackup
	takeoverProblems := map[string]Problem{}

	for _, task := range tasks {
		idx, ok := skillByName[task.name]
		if !ok {
			results = append(results, skippedResult(task, "skill not found in library"))
			continue
		}
		if !skillAssignedToGroup(lib.Skills[idx], task.group) {
			results = append(results, skippedResult(task, "skill is not assigned to this agent group"))
			continue
		}
		src := m.skillPath(task.name)
		if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
			results = append(results, failedResult(task, "skill folder missing from library"))
			continue
		}
		status, errMsg := m.inspectConflictEntry(task)
		if status != "" {
			results = append(results, SkillConflictResolution{Name: task.name, Agents: task.agents, Status: status, Error: errMsg})
			continue
		}
		if backupRoot == "" {
			backupRoot = m.backupRootDir()
		}
		backup, prob := m.takeoverSkillGroup(task.group, task.name, src, backupRoot, copyMode)
		if prob != nil {
			takeoverProblems[task.group.primary.ID+"\x00"+task.name] = *prob
			results = append(results, failedResult(task, prob.Error))
			continue
		}
		if backup != nil {
			backups = append(backups, *backup)
		}
		results = append(results, SkillConflictResolution{
			Name: task.name, Agents: task.agents, Status: SkillResolveStatusOK,
		})
	}

	var taskNames []string
	for _, task := range tasks {
		taskNames = append(taskNames, task.name)
	}
	var res SyncResult
	if len(taskNames) > 0 {
		res = m.syncWithOptions(lib, targets, syncGlobalSkills(uniqueSortedStrings(taskNames)...))
	} else {
		res = SyncResult{Problems: m.cloneProblemsLocked()}
	}
	if len(takeoverProblems) > 0 {
		res.Problems = mergeTakeoverProblems(res.Problems, takeoverProblems)
		m.setProblemsLocked(res.Problems)
	}
	if err := m.saveLocked(lib); err != nil {
		warn := Problem{Kind: "library", Item: "save", Error: err.Error()}
		res.Problems = m.appendProblemLocked(warn)
		msg := formatResolveSaveErr("配置保存失败，部分目录可能已变更", backupRoot, len(backups), err)
		return backups, results, res, &SkillResolveError{
			Err:     fmt.Errorf("%s", msg),
			Backups: backups,
			Results: results,
			Sync:    res,
		}
	}
	return backups, results, res, nil
}

func (m *Manager) resolveStopLocked(
	lib *Library,
	isFresh bool,
	targets []*Target,
	groups []*skillDirGroup,
	skillByName map[string]int,
	tasks []resolvedConflictTask,
	results []SkillConflictResolution,
) ([]SkillBackup, []SkillConflictResolution, SyncResult, error) {
	if err := m.materializeFreshBuiltinsLocked(lib, isFresh); err != nil {
		return nil, results, SyncResult{}, &SkillResolveError{
			Err:     fmt.Errorf("初始化默认资源失败，未执行停止分发。已备份 0 个目录: %w", err),
			Results: results,
		}
	}
	allSkillTargetIDs := collectSkillTargetIDs(groups)
	mutated := false
	var mutatedNames []string
	plannedIdx := make([]int, 0, len(tasks))

	for _, task := range tasks {
		idx, ok := skillByName[task.name]
		if !ok {
			results = append(results, skippedResult(task, "skill not found in library"))
			continue
		}
		sk := &lib.Skills[idx]
		removeIDs := toStringSet(task.agents)
		if !sk.AllAgents && !containsAnyString(sk.Agents, removeIDs) {
			results = append(results, skippedResult(task, "skill is not assigned to this agent group"))
			continue
		}
		if status, errMsg := m.inspectConflictEntry(task); status != "" {
			results = append(results, SkillConflictResolution{Name: task.name, Agents: task.agents, Status: status, Error: errMsg})
			continue
		}
		base := sk.Agents
		if sk.AllAgents {
			base = allSkillTargetIDs
		}
		remaining := make([]string, 0, len(base))
		for _, id := range base {
			if !removeIDs[id] {
				remaining = append(remaining, id)
			}
		}
		sk.AllAgents = false
		sk.Agents = uniqueSortedStrings(remaining)
		mutated = true
		mutatedNames = append(mutatedNames, task.name)
		plannedIdx = append(plannedIdx, len(results))
		results = append(results, SkillConflictResolution{
			Name: task.name, Agents: task.agents, Status: SkillResolveStatusOK,
		})
	}

	if !mutated {
		return nil, results, SyncResult{Problems: m.cloneProblemsLocked()}, nil
	}
	// Phase 1: persist updated distribution scope before touching local directories.
	if err := m.saveLocked(lib); err != nil {
		for _, i := range plannedIdx {
			results[i].Status = SkillResolveStatusFailed
			results[i].Error = "distribution scope save failed (not executed)"
		}
		return nil, results, SyncResult{}, &SkillResolveError{
			Err:     fmt.Errorf("分发范围保存失败，未执行停止分发。已备份 0 个目录: %w", err),
			Results: results,
		}
	}
	res := m.syncWithOptions(lib, targets, syncGlobalSkills(uniqueSortedStrings(mutatedNames)...))
	// Phase 2: persist updated applied state.
	if err := m.saveLocked(lib); err != nil {
		warn := Problem{Kind: "library", Item: "save", Error: err.Error()}
		res.Problems = m.appendProblemLocked(warn)
		return nil, results, res, &SkillResolveError{
			Err:     fmt.Errorf("停止分发后同步状态保存失败（分发范围已更新，已备份 0 个目录）: %w", err),
			Results: results,
			Sync:    res,
		}
	}
	return nil, results, res, nil
}

func (m *Manager) inspectConflictEntry(task resolvedConflictTask) (status, errMsg string) {
	dst := filepath.Join(task.group.primary.SkillsDir, task.name)
	_, err := os.Lstat(dst)
	if os.IsNotExist(err) {
		return SkillResolveStatusSkipped, "no unmanaged conflict remaining"
	}
	if err != nil {
		return SkillResolveStatusFailed, fmt.Sprintf("inspect failed: %v", err)
	}
	if m.isManagedSkillEntry(dst, task.name) {
		return SkillResolveStatusSkipped, "no unmanaged conflict remaining"
	}
	return "", ""
}

func skippedResult(task resolvedConflictTask, reason string) SkillConflictResolution {
	return SkillConflictResolution{
		Name: task.name, Agents: task.agents, Status: SkillResolveStatusSkipped, Error: reason,
	}
}

func failedResult(task resolvedConflictTask, reason string) SkillConflictResolution {
	return SkillConflictResolution{
		Name: task.name, Agents: task.agents, Status: SkillResolveStatusFailed, Error: reason,
	}
}

func buildSkillIndex(lib *Library) map[string]int {
	index := make(map[string]int, len(lib.Skills))
	for i := range lib.Skills {
		index[lib.Skills[i].Name] = i
	}
	return index
}

func normalizeConflictTasks(items []SkillConflictItem, groupByAgent map[string]*skillDirGroup) ([]resolvedConflictTask, []SkillConflictResolution) {
	var tasks []resolvedConflictTask
	var results []SkillConflictResolution
	seen := map[string]bool{}
	for _, item := range items {
		name := strings.TrimSpace(item.Name)
		for _, id := range uniqueSortedStrings(item.Agents) {
			g, ok := groupByAgent[id]
			if !ok {
				results = append(results, SkillConflictResolution{
					Name: name, Agents: []string{id}, Status: SkillResolveStatusSkipped,
					Error: fmt.Sprintf("agent %q is not installed or does not support skills", id),
				})
				continue
			}
			key := name + "\x00" + procutil.PathKey(g.primary.SkillsDir)
			if seen[key] {
				continue
			}
			seen[key] = true
			tasks = append(tasks, resolvedConflictTask{
				name:   name,
				group:  g,
				agents: groupEffectiveIDs(g),
			})
		}
	}
	return tasks, results
}

func buildGroupByAgent(groups []*skillDirGroup) map[string]*skillDirGroup {
	byAgent := map[string]*skillDirGroup{}
	for _, g := range groups {
		for _, member := range g.members {
			byAgent[member.ID] = g
		}
	}
	return byAgent
}

func groupEffectiveIDs(g *skillDirGroup) []string {
	ids := make([]string, 0, len(g.members)*2)
	for _, member := range g.members {
		ids = append(ids, member.ID)
		ids = append(ids, member.SameAs...)
	}
	return uniqueSortedStrings(ids)
}

func skillAssignedToGroup(sk Skill, g *skillDirGroup) bool {
	if sk.AllAgents {
		return true
	}
	for _, member := range g.members {
		if slices.Contains(sk.Agents, member.ID) {
			return true
		}
	}
	return false
}

func collectSkillTargetIDs(groups []*skillDirGroup) []string {
	var ids []string
	for _, g := range groups {
		for _, member := range g.members {
			ids = append(ids, member.ID)
		}
	}
	return uniqueSortedStrings(ids)
}

func toStringSet(ids []string) map[string]bool {
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set
}

func containsAnyString(list []string, set map[string]bool) bool {
	for _, id := range list {
		if set[id] {
			return true
		}
	}
	return false
}

func formatResolveSaveErr(prefix, backupRoot string, backupCount int, err error) string {
	if backupCount > 0 && backupRoot != "" {
		return fmt.Sprintf("%s。已备份 %d 个目录（%s）: %v", prefix, backupCount, backupRoot, err)
	}
	return fmt.Sprintf("%s。已备份 0 个目录: %v", prefix, err)
}
