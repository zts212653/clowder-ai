//go:build windows

package browser

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type windowsBrowserSpec struct {
	id            string
	name          string
	exe           string
	progIDPrefix  string
	extensionsURL string
	relPaths      []string
}

var windowsBrowsers = []windowsBrowserSpec{
	{
		id:            "chrome",
		name:          "Google Chrome",
		exe:           "chrome.exe",
		progIDPrefix:  "ChromeHTML",
		extensionsURL: "chrome://extensions",
		relPaths:      []string{`Google\Chrome\Application\chrome.exe`},
	},
	{
		id:            "edge",
		name:          "Microsoft Edge",
		exe:           "msedge.exe",
		progIDPrefix:  "MSEdgeHTM",
		extensionsURL: "edge://extensions",
		relPaths:      []string{`Microsoft\Edge\Application\msedge.exe`},
	},
	{
		id:            "brave",
		name:          "Brave Browser",
		exe:           "brave.exe",
		progIDPrefix:  "BraveHTML",
		extensionsURL: "brave://extensions",
		relPaths:      []string{`BraveSoftware\Brave-Browser\Application\brave.exe`},
	},
	{
		id:            "vivaldi",
		name:          "Vivaldi",
		exe:           "vivaldi.exe",
		progIDPrefix:  "VivaldiHTM",
		extensionsURL: "vivaldi://extensions",
		relPaths:      []string{`Vivaldi\Application\vivaldi.exe`},
	},
	{
		id:            "arc",
		name:          "Arc",
		exe:           "Arc.exe",
		progIDPrefix:  "Arc",
		extensionsURL: "arc://extensions",
		relPaths:      []string{`Arc\Application\Arc.exe`},
	},
	{
		id:            "opera",
		name:          "Opera",
		exe:           "opera.exe",
		progIDPrefix:  "Opera",
		extensionsURL: "opera://extensions",
		relPaths:      []string{`Opera\opera.exe`, `Programs\Opera\opera.exe`},
	},
	{
		id:            "chromium",
		name:          "Chromium",
		exe:           "chrome.exe",
		progIDPrefix:  "ChromiumHTM",
		extensionsURL: "chrome://extensions",
		relPaths:      []string{`Chromium\Application\chrome.exe`},
	},
}

func detectBrowsersOS() []BrowserInfo {
	progID := detectDefaultProgIDWindows()
	running := detectRunningImagesWindows()
	roots := uniqueNonEmpty(
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("LocalAppData"),
	)

	var found []BrowserInfo
	for _, spec := range windowsBrowsers {
		exePath := findWindowsBrowserExe(spec, roots)
		if exePath == "" {
			continue
		}
		isDefault := progID != "" && strings.HasPrefix(strings.ToLower(progID), strings.ToLower(spec.progIDPrefix))
		found = append(found, BrowserInfo{
			ID:            spec.id,
			Name:          spec.name,
			ExtensionsURL: spec.extensionsURL,
			Running:       running[strings.ToLower(spec.exe)],
			IsDefault:     isDefault,
			Path:          exePath,
		})
	}
	return found
}

func uniqueNonEmpty(vals ...string) []string {
	seen := map[string]bool{}
	var out []string
	for _, v := range vals {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		key := strings.ToLower(v)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, v)
	}
	return out
}

func findWindowsBrowserExe(spec windowsBrowserSpec, roots []string) string {
	for _, root := range roots {
		for _, rel := range spec.relPaths {
			cand := filepath.Join(root, rel)
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				return cand
			}
		}
	}
	if spec.id != "chromium" {
		if p, err := exec.LookPath(spec.exe); err == nil {
			return p
		}
	}
	return ""
}

func detectDefaultProgIDWindows() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := procutil.CommandContext(ctx, "reg", "query",
		`HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice`,
		"/v", "ProgId").Output()
	if err != nil {
		return ""
	}
	return parseWindowsDefaultProgID(string(out))
}

func detectRunningImagesWindows() map[string]bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := procutil.CommandContext(ctx, "tasklist", "/FO", "CSV", "/NH").Output()
	if err != nil {
		return map[string]bool{}
	}
	return parseWindowsRunningImages(string(out))
}

func openExtensionsOS(target BrowserInfo, targetURL string, opts OpenOptions) (OpenResult, error) {
	var res OpenResult
	if target.Running {
		// On Windows, passing chrome://extensions to an already-running Chromium browser
		// hands the URL to the existing process and opens the extensions tab cleanly.
		cmd := procutil.Command(target.Path, targetURL)
		if err := cmd.Start(); err == nil {
			res.OpenedExtensionsPage = true
			res.ActivatedBrowser = true
			return res, nil
		}
		res.FallbackReason = "launch_failed"
	} else {
		// On cold start, Chromium often ignores internal chrome:// URLs and opens a blank/new tab.
		res.FallbackReason = "cold_start"
	}

	res.CopiedURL = copyClipboardOS(targetURL)
	if opts.ActivateOnFallback {
		cmd := procutil.Command(target.Path)
		if cmd.Start() == nil {
			res.ActivatedBrowser = true
		}
	}
	return res, nil
}

func copyClipboardOS(text string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := procutil.CommandContext(ctx, "clip")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run() == nil
}
