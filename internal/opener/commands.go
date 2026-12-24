package opener

import (
	"net/url"
	"os/exec"
	"path"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// Keep POSIX arguments separate from the executable, including URLs with query strings.
func openCommand(goos, target string) *exec.Cmd {
	if goos == "darwin" {
		return procutil.Command("open", target)
	}
	return procutil.Command("xdg-open", target)
}

func revealCommand(goos, target string, dir bool) *exec.Cmd {
	if goos == "darwin" {
		return procutil.Command("open", "-R", target)
	}
	if !dir {
		target = path.Dir(target)
	}
	return openCommand(goos, target)
}

func showItemsArgs(target string) []string {
	uri := (&url.URL{Scheme: "file", Path: target}).String()
	// FileManager1.ShowItems expects a GVariant array of strings.
	escaped := strings.ReplaceAll(uri, "'", "\\'")
	return []string{
		"call", "--session", "--dest", "org.freedesktop.FileManager1",
		"--object-path", "/org/freedesktop/FileManager1",
		"--method", "org.freedesktop.FileManager1.ShowItems",
		"['" + escaped + "']", "",
	}
}
