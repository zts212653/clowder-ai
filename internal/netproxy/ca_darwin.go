//go:build darwin

package netproxy

import (
	"context"
	"fmt"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func resolveSystemCABundlePath() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := procutil.CommandContext(
		ctx,
		"/usr/bin/security",
		"find-certificate",
		"-a",
		"-p",
		"/System/Library/Keychains/SystemRootCertificates.keychain",
		"/Library/Keychains/System.keychain",
	).Output()
	if err != nil {
		return "", err
	}
	pemBytes, count := filterAndEncodePEMCerts(out, time.Now())
	if count == 0 {
		return "", fmt.Errorf("no valid macOS CA certificates found")
	}
	target := defaultCABundleCachePath()
	if err := writeBundleIfChanged(target, pemBytes); err != nil {
		return "", err
	}
	return target, nil
}
