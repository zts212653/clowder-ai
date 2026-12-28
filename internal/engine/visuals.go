package engine

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// ChatSandboxDir keeps projectless turns outside the service cwd. It is shared
// by the instance and does not restrict filesystem access.
func ChatSandboxDir(dataPath string) (string, error) {
	dataPath = strings.TrimSpace(dataPath)
	if dataPath == "" {
		return filepath.Join(os.TempDir(), "clowder-scratch"), nil
	}
	return filepath.Abs(dataPath + ".scratch")
}

func ensureChatSandboxDir(dataPath string) (string, error) {
	dir, err := ChatSandboxDir(dataPath)
	if err != nil {
		return "", err
	}
	return dir, os.MkdirAll(dir, 0700)
}

// TopicVisualDir returns the per-topic scratch directory used for inline HTML visuals
// and local chat media (stored alongside the instance DB as <data>.visuals/<topicID>).
func TopicVisualDir(dataPath, topicID string) (string, error) {
	dataPath = strings.TrimSpace(dataPath)
	if dataPath == "" {
		return "", errors.New("missing instance data path")
	}
	if !isSafeSingleSegment(topicID) {
		return "", errors.New("invalid topic id")
	}
	root, err := filepath.Abs(dataPath + ".visuals")
	if err != nil {
		return "", err
	}
	return filepath.Join(root, topicID), nil
}

// TopicVisualDir resolves the scratch visual directory for a topic on this Engine instance.
func (e *Engine) TopicVisualDir(topicID string) (string, error) {
	_, _, dataPath := e.getCLIEnv()
	return TopicVisualDir(dataPath, topicID)
}

func isSafeSingleSegment(s string) bool {
	if s == "" || s == "." || s == ".." {
		return false
	}
	if strings.HasPrefix(s, ".") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}
