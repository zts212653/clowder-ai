package engine

import (
	"errors"
	"path/filepath"
	"strings"
)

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
