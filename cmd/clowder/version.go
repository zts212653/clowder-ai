package main

import (
	"fmt"
	"io"
	"runtime"
	"strings"
)

// Overridden at build time via -ldflags "-X main.version=... -X main.commit=... -X main.buildDate=...".
var (
	version     = "dev"
	commit      = "none"
	buildDate   = ""
	releaseRepo = "zts212653/clowder-ai"
)

func currentVersion() string { return version }

func setVersionForTest(v string) { version = v }

func formatVersionString() string {
	v := strings.TrimSpace(version)
	if v == "" {
		v = "dev"
	}
	var meta []string
	if c := strings.TrimSpace(commit); c != "" && c != "none" {
		meta = append(meta, c)
	}
	if d := strings.TrimSpace(buildDate); d != "" {
		meta = append(meta, d)
	}
	meta = append(meta, runtime.GOOS+"/"+runtime.GOARCH)
	return fmt.Sprintf("clowder %s (%s)", v, strings.Join(meta, ", "))
}

func runVersionCLI(out io.Writer) error {
	_, err := fmt.Fprintln(out, formatVersionString())
	return err
}
