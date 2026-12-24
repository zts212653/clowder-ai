//go:build !windows && !darwin

package netproxy

import (
	"fmt"
	"os"
)

var standardLinuxCABundles = []string{
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/ca-bundle.pem",
	"/etc/ssl/cert.pem",
	"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
}

func resolveSystemCABundlePath() (string, error) {
	for _, p := range standardLinuxCABundles {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Size() > 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("no standard system CA bundle found")
}
