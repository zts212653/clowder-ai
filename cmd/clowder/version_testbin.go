//go:build testversion

package main

import (
	"os"
	"path/filepath"
	"strings"
)

func init() {
	if _, hasFlag := os.LookupEnv("CLOWDER_TELEMETRY"); !hasFlag && strings.TrimSpace(os.Getenv("CLOWDER_TELEMETRY_URL")) == "" {
		_ = os.Setenv("CLOWDER_TELEMETRY", "0")
	}
	if v := strings.TrimSpace(os.Getenv("CLOWDER_TEST_VERSION")); v != "" {
		setVersionForTest(v)
		return
	}
	base := strings.TrimSuffix(filepath.Base(os.Args[0]), ".exe")
	if idx := strings.Index(base, "@"); idx >= 0 && idx+1 < len(base) {
		setVersionForTest(base[idx+1:])
	}
}
