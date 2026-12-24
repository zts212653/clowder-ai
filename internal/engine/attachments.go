package engine

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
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
