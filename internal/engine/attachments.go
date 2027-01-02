package engine

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const stagingSubdir = "_staging"

// AttachmentsRootDir returns the root directory holding per-topic and staged user attachments
// (stored alongside the instance DB as <data>.attachments).
func AttachmentsRootDir(dataPath string) (string, error) {
	dataPath = strings.TrimSpace(dataPath)
	if dataPath == "" {
		return "", errors.New("missing instance data path")
	}
	return filepath.Abs(dataPath + ".attachments")
}

// TopicAttachmentsDir returns the per-topic directory for committed attachments.
func TopicAttachmentsDir(dataPath, topicID string) (string, error) {
	if !isSafeSingleSegment(topicID) || topicID == stagingSubdir {
		return "", errors.New("invalid topic id")
	}
	root, err := AttachmentsRootDir(dataPath)
	if err != nil {
		return "", err
	}
	return filepath.Join(root, topicID), nil
}

// StagingAttachmentsDir returns the staging directory for attachments uploaded before a topic/message is posted.
func StagingAttachmentsDir(dataPath string) (string, error) {
	root, err := AttachmentsRootDir(dataPath)
	if err != nil {
		return "", err
	}
	return filepath.Join(root, stagingSubdir), nil
}

// TopicAttachmentsDir resolves the attachment directory for a topic on this Engine instance.
func (e *Engine) TopicAttachmentsDir(topicID string) (string, error) {
	_, _, dataPath := e.getCLIEnv()
	return TopicAttachmentsDir(dataPath, topicID)
}

// StagingAttachmentsDir resolves the staging attachment directory on this Engine instance.
func (e *Engine) StagingAttachmentsDir() (string, error) {
	_, _, dataPath := e.getCLIEnv()
	return StagingAttachmentsDir(dataPath)
}

// CleanupTopicDirs removes per-topic attachment and visual scratch directories when a topic is deleted.
func (e *Engine) CleanupTopicDirs(topicID string) {
	_, _, dataPath := e.getCLIEnv()
	if strings.TrimSpace(dataPath) == "" || !isSafeSingleSegment(topicID) {
		return
	}
	if dir, err := TopicAttachmentsDir(dataPath, topicID); err == nil && dir != "" {
		if rmErr := procutil.RemoveAll(dir); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			applog.Warn("engine", "topic.cleanup_attachments_failed", "topic", applog.ShortID(topicID), "err", rmErr.Error())
		}
	}
	if dir, err := TopicVisualDir(dataPath, topicID); err == nil && dir != "" {
		if rmErr := procutil.RemoveAll(dir); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			applog.Warn("engine", "topic.cleanup_visuals_failed", "topic", applog.ShortID(topicID), "err", rmErr.Error())
		}
	}
}

// CleanupStaleStaging removes unsent staged attachment files older than maxAge.
func (e *Engine) CleanupStaleStaging(maxAge time.Duration) {
	if maxAge <= 0 {
		maxAge = 24 * time.Hour
	}
	dir, err := e.StagingAttachmentsDir()
	if err != nil {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = procutil.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

func (e *Engine) removeEmptyTurnDirs(id, scratch string) {
	if e.IsTopicBusy(id) {
		return
	}
	visual, _ := e.TopicVisualDir(id)
	for _, dir := range []string{scratch, visual} {
		if dir != "" && SafeScratchRoot(filepath.Dir(dir)) {
			if root, err := os.OpenRoot(filepath.Dir(dir)); err == nil {
				name := filepath.Base(dir)
				if fi, err := root.Lstat(name); err == nil && fi.IsDir() && !procutil.IsLink(dir) {
					_ = root.Remove(name)
				}
				_ = root.Close()
			}
		}
	}
}

func (e *Engine) CleanupTopicScratch(ctx context.Context, tp store.Topic) {
	if data := e.DataPath(); data != "" {
		projects := tp.Projects
		if e.store != nil {
			if all, err := e.store.ListProjects(ctx); err == nil {
				projects = append(all, projects...)
			}
		}
		for _, path := range ScratchRoots(data, projects) {
			e.removeScratch(ctx, path, tp.ID)
		}
	}
}

func (e *Engine) removeScratch(ctx context.Context, path, id string) {
	if ctx.Err() != nil || !store.IsGeneratedTopicID(id) || !SafeScratchRoot(path) || e.IsTopicBusy(id) {
		return
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return
	}
	defer root.Close()
	fi, err := root.Lstat(id)
	if err != nil || !fi.IsDir() || procutil.IsLink(filepath.Join(path, id)) {
		return
	}
	err = fs.WalkDir(root.FS(), id, func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if strings.EqualFold(d.Name(), ".git") {
			return fs.ErrExist
		}
		if d.IsDir() && procutil.IsLink(filepath.Join(path, name)) {
			return fs.SkipDir
		}
		return nil
	})
	if err != nil && !errors.Is(err, fs.ErrExist) {
		applog.Warn("engine", "scratch.inspect_failed", "path", filepath.Join(path, id), "err", err)
	}
	if err == nil && ctx.Err() == nil && !e.IsTopicBusy(id) {
		if err = procutil.RemoveAllInRoot(root, id); err != nil {
			applog.Warn("engine", "scratch.remove_failed", "path", filepath.Join(path, id), "err", err)
		}
	}
}

func (e *Engine) CleanupStaleScratch(ctx context.Context, age time.Duration) {
	data := e.DataPath()
	if data == "" || age <= 0 {
		return
	}
	projects, err := e.store.ListProjects(ctx)
	if err != nil {
		return
	}
	dirs := map[string][]os.DirEntry{}
	roots := ScratchRoots(data, projects)
	for _, root := range roots {
		if SafeScratchRoot(root) {
			if entries, err := os.ReadDir(root); err == nil && len(entries) > 0 {
				dirs[procutil.PathKey(root)] = entries
			}
		}
	}
	if len(dirs) == 0 {
		return
	}
	topics, err := e.store.ListTopics(ctx)
	if err != nil {
		return
	}
	protected, schedules, err := e.protectedScheduleSets(ctx, false)
	if err != nil {
		return
	}
	active := map[string]store.Topic{}
	for _, tp := range topics {
		active[tp.ID] = tp
	}
	cutoff := time.Now().Add(-age)
	for _, path := range roots {
		entries := dirs[procutil.PathKey(path)]
		for _, d := range entries {
			if ctx.Err() != nil {
				return
			}
			if !d.IsDir() {
				continue
			}
			if tp, ok := active[d.Name()]; ok {
				fi, err := d.Info()
				tp.Pinned = false // Pinning protects the conversation, not temporary files.
				if err != nil || fi.ModTime().After(cutoff) || !isAutoArchiveEligible(tp, cutoff, 0, protected, schedules) {
					continue
				}
			}
			e.removeScratch(ctx, path, d.Name())
		}
	}
}

// CleanupStaleAntigravitySessions removes expired, inactive Antigravity runtime
// artifacts under Clowder's own account-profiles/antigravity directory.
func (e *Engine) CleanupStaleAntigravitySessions(ctx context.Context, maxAge time.Duration) AntigravityGCResult {
	return e.CleanupStaleAntigravitySessionsAt(ctx, maxAge, time.Now())
}

// CleanupStaleAntigravitySessionsAt runs Antigravity session artifact GC relative to now.
func (e *Engine) CleanupStaleAntigravitySessionsAt(ctx context.Context, maxAge time.Duration, now time.Time) AntigravityGCResult {
	if e == nil {
		return AntigravityGCResult{}
	}
	return cleanupStaleAntigravitySessionsAt(ctx, e.DataPath(), e.store, e.IsTopicBusy, maxAge, now)
}
