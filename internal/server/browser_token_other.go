//go:build !windows

package server

import "github.com/meow-club/clowder-ai-air/internal/procutil"

func writeDesktopCredential(path string, data []byte) error {
	return procutil.WriteFileAtomic(path, data, 0600)
}
