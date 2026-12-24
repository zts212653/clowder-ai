//go:build darwin

package browser

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type darwinBrowserSpec struct {
	id            string
	name          string
	bundleID      string
	extensionsURL string
	appleScript   bool
}

var darwinBrowsers = []darwinBrowserSpec{
	{id: "chrome", name: "Google Chrome", bundleID: "com.google.chrome", extensionsURL: "chrome://extensions", appleScript: true},
	{id: "brave", name: "Brave Browser", bundleID: "com.brave.browser", extensionsURL: "brave://extensions", appleScript: true},
	{id: "edge", name: "Microsoft Edge", bundleID: "com.microsoft.edgemac", extensionsURL: "edge://extensions", appleScript: true},
	{id: "arc", name: "Arc", bundleID: "company.thebrowser.browser", extensionsURL: "arc://extensions", appleScript: false},
	{id: "dia", name: "Dia", bundleID: "company.thebrowser.dia", extensionsURL: "chrome://extensions", appleScript: false},
	{id: "vivaldi", name: "Vivaldi", bundleID: "com.vivaldi.vivaldi", extensionsURL: "vivaldi://extensions", appleScript: true},
	{id: "comet", name: "Comet", bundleID: "ai.perplexity.comet", extensionsURL: "chrome://extensions", appleScript: false},
	{id: "opera", name: "Opera", bundleID: "com.operasoftware.opera", extensionsURL: "opera://extensions", appleScript: true},
	{id: "chromium", name: "Chromium", bundleID: "org.chromium.chromium", extensionsURL: "chrome://extensions", appleScript: true},
	{id: "chrome-canary", name: "Google Chrome Canary", bundleID: "com.google.chrome.canary", extensionsURL: "chrome://extensions", appleScript: true},
}

func darwinSpecByID(id string) (darwinBrowserSpec, bool) {
	for _, s := range darwinBrowsers {
		if s.id == id {
			return s, true
		}
	}
	return darwinBrowserSpec{}, false
}

func detectBrowsersOS() []BrowserInfo {
	defaultBundle := detectDefaultBundleIDDarwin()
	runningApps := detectRunningAppsDarwin()
	home := procutil.HostHomeDir()
	searchRoots := []string{"/Applications"}
	if home != "" {
		searchRoots = append(searchRoots, filepath.Join(home, "Applications"))
	}

	var found []BrowserInfo
	for _, spec := range darwinBrowsers {
		var appBundle string
		for _, root := range searchRoots {
			cand := filepath.Join(root, spec.name+".app")
			if st, err := os.Stat(cand); err == nil && st.IsDir() {
				appBundle = cand
				break
			}
		}
		if appBundle == "" {
			continue
		}
		found = append(found, BrowserInfo{
			ID:            spec.id,
			Name:          spec.name,
			ExtensionsURL: spec.extensionsURL,
			Running:       runningApps[strings.ToLower(spec.name)],
			IsDefault:     defaultBundle != "" && strings.EqualFold(defaultBundle, spec.bundleID),
			Path:          appBundle,
		})
	}
	return found
}

func detectDefaultBundleIDDarwin() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "defaults", "read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers").Output()
	if err != nil {
		return ""
	}
	return parseDarwinDefaultBundleID(string(out))
}

func detectRunningAppsDarwin() map[string]bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-eo", "comm").Output()
	if err != nil {
		return map[string]bool{}
	}
	return parseDarwinRunningApps(string(out))
}

func buildDarwinOpenExtensionsScript(appName, baseURL, targetURL string, allowReuse, coldStart bool) string {
	delayLine := ""
	if coldStart {
		delayLine = "\tdelay 0.4\n"
	}
	reuseBlock := ""
	if allowReuse {
		reuseBlock = fmt.Sprintf(`	repeat with w in windows
		set i to 1
		repeat with t in tabs of w
			set u to URL of t
			if u starts with %q or u starts with "chrome://extensions" then
				set active tab index of w to i
				set index of w to 1
				return "reused"
			end if
			set i to i + 1
		end repeat
	end repeat
`, baseURL)
	}
	return fmt.Sprintf(`tell application %q
	activate
%s%s	if (count of windows) = 0 then
		make new window
		set URL of active tab of front window to %q
	else
		tell front window to make new tab with properties {URL:%q}
	end if
	return "opened"
end tell`, appName, delayLine, reuseBlock, targetURL, targetURL)
}

func openExtensionsOS(target BrowserInfo, targetURL string, opts OpenOptions) (OpenResult, error) {
	spec, _ := darwinSpecByID(target.ID)
	var res OpenResult

	// 1. Try AppleScript first: opens chrome://extensions directly inside the user's
	//    existing browser window without spawning a new instance or blank page.
	if spec.appleScript {
		script := buildDarwinOpenExtensionsScript(
			target.Name,
			target.ExtensionsURL,
			targetURL,
			strings.TrimSpace(opts.ExtensionID) == "",
			!target.Running,
		)
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		out, err := exec.CommandContext(ctx, "osascript", "-e", script).CombinedOutput()
		cancel()
		if err == nil {
			res.OpenedExtensionsPage = true
			res.ActivatedBrowser = true
			return res, nil
		}
		errMsg := strings.ToLower(string(out))
		if strings.Contains(errMsg, "-1743") || strings.Contains(errMsg, "not authorized") || strings.Contains(errMsg, "apple events") {
			res.FallbackReason = "apple_events_denied"
		} else {
			res.FallbackReason = "applescript_failed"
		}
	} else {
		res.FallbackReason = "applescript_unsupported"
	}

	// 2. Fallback: NEVER launch Contents/MacOS/<Browser> with chrome://extensions
	//    (Chromium strips internal chrome:// URLs from external/CLI launches and opens a blank page).
	//    Instead copy the exact extensions URL to clipboard and, when explicitly requested,
	//    focus the browser cleanly via `open -a` without any broken URL argument.
	res.CopiedURL = copyClipboardOS(targetURL)
	if opts.ActivateOnFallback {
		appArg := target.Path
		if appArg == "" {
			appArg = target.Name
		}
		if exec.Command("open", "-a", appArg).Start() == nil {
			res.ActivatedBrowser = true
		}
	}
	return res, nil
}

func copyClipboardOS(text string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pbcopy")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run() == nil
}
