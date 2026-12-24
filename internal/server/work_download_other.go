//go:build !windows

package server

func defaultWorkDownloadsDir() (string, error) {
	return userHomeDownloadsDir()
}
