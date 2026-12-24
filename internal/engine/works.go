package engine

import (
	"errors"
	"path/filepath"
	"strings"
)

// WorksRootDir returns the immutable snapshot directory for published works
// (stored alongside the instance DB as <data>.works).
func WorksRootDir(dataPath string) (string, error) {
	dataPath = strings.TrimSpace(dataPath)
	if dataPath == "" {
		return "", errors.New("missing instance data path")
	}
	return filepath.Abs(dataPath + ".works")
}

// WorksRootDir resolves the global works snapshot directory for this Engine instance.
func (e *Engine) WorksRootDir() (string, error) {
	_, _, dataPath := e.getCLIEnv()
	return WorksRootDir(dataPath)
}
