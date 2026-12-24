package browser

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// BrowserInfo describes a Chromium-based browser installed on the host that can
// load the Clowder Browser MV3 extension.
type BrowserInfo struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ExtensionsURL string `json:"extensionsUrl"`
	Running       bool   `json:"running"`
	IsDefault     bool   `json:"isDefault"`
	Path          string `json:"-"`
}

// OpenOptions customizes how OpenExtensions selects and activates a browser.
type OpenOptions struct {
	// BrowserID selects an explicit detected browser ID (e.g. "brave", "chrome", "edge").
	BrowserID string
	// BrowserHint is an optional best-effort hint from the Web UI (e.g. "brave", "edge").
	BrowserHint string
	// ExtensionID optionally targets chrome://extensions/?id=<id> (e.g. during uninstall).
	ExtensionID string
	// ActivateOnFallback controls whether to bring the browser to the front when direct
	// navigation to chrome://extensions is blocked by OS/browser restrictions.
	ActivateOnFallback bool
}

// OpenResult reports truthfully what OpenExtensions accomplished so callers never
// claim "opened chrome://extensions" when the browser/OS fell back to clipboard.
type OpenResult struct {
	BrowserID            string `json:"browserId,omitempty"`
	BrowserName          string `json:"browserName,omitempty"`
	ExtensionsURL        string `json:"extensionsUrl,omitempty"`
	OpenedExtensionsPage bool   `json:"openedExtensionsPage"`
	ActivatedBrowser     bool   `json:"activatedBrowser"`
	CopiedURL            bool   `json:"copiedUrl"`
	RevealedFolder       bool   `json:"revealedFolder"`
	FallbackReason       string `json:"fallbackReason,omitempty"`
}

// Remove safely removes an extracted Clowder Browser Extension directory.
// Refuses to delete arbitrary directories that do not look like the extension folder.
func Remove(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." || clean == "/" || filepath.Dir(clean) == clean {
		return errors.New("refusing to remove invalid extension directory")
	}
	home, _ := os.UserHomeDir()
	hostHome := procutil.HostHomeDir()
	if (home != "" && procutil.SamePath(clean, home)) || (hostHome != "" && procutil.SamePath(clean, hostHome)) {
		return errors.New("refusing to remove home directory")
	}
	if _, err := os.Stat(clean); err != nil {
		if os.IsNotExist(err) {
			if _, lerr := os.Lstat(clean); os.IsNotExist(lerr) {
				return nil
			}
		} else {
			return err
		}
	}
	// Safety check: must either be named ExtensionFolder or contain manifest.json with Clowder Browser.
	if filepath.Base(clean) != ExtensionFolder {
		raw, err := os.ReadFile(filepath.Join(clean, "manifest.json"))
		if err != nil || !strings.Contains(string(raw), `"Clowder Browser"`) {
			return fmt.Errorf("directory %q does not appear to be a Clowder Browser Extension folder", clean)
		}
	}
	return procutil.RemoveAll(clean)
}

// DetectBrowsers discovers installed Chromium-based browsers on this host,
// ranked so already-running and system-default browsers always come first.
func DetectBrowsers() []BrowserInfo {
	return sortBrowsers(detectBrowsersOS())
}

func sortBrowsers(list []BrowserInfo) []BrowserInfo {
	out := make([]BrowserInfo, len(list))
	copy(out, list)
	rank := func(b BrowserInfo) int {
		switch {
		case b.Running && b.IsDefault:
			return 0
		case b.Running:
			return 1
		case b.IsDefault:
			return 2
		default:
			return 3
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return rank(out[i]) < rank(out[j])
	})
	return out
}

// SelectBrowser chooses the best Chromium browser to target from a ranked list.
// Explicit browserID always wins; otherwise prefer a running browser matching
// browserHint, then the highest-ranked browser (running+default > running > default).
func SelectBrowser(browsers []BrowserInfo, browserID, browserHint string) (BrowserInfo, bool) {
	if len(browsers) == 0 {
		return BrowserInfo{}, false
	}
	if want := strings.TrimSpace(browserID); want != "" {
		for _, b := range browsers {
			if strings.EqualFold(b.ID, want) || strings.EqualFold(b.Name, want) {
				return b, true
			}
		}
	}
	if hint := strings.TrimSpace(browserHint); hint != "" {
		for _, b := range browsers {
			if b.Running && (strings.EqualFold(b.ID, hint) || strings.EqualFold(b.Name, hint)) {
				return b, true
			}
		}
		anyRunning := false
		for _, b := range browsers {
			if b.Running {
				anyRunning = true
				break
			}
		}
		if !anyRunning {
			for _, b := range browsers {
				if strings.EqualFold(b.ID, hint) || strings.EqualFold(b.Name, hint) {
					return b, true
				}
			}
		}
	}
	return browsers[0], true
}

// ExtensionsURLFor builds the extensions management URL for a browser,
// optionally focusing a specific extension ID (e.g. for uninstall).
func ExtensionsURLFor(baseURL, extID string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "chrome://extensions"
	}
	if id := strings.TrimSpace(extID); id != "" {
		return base + "/?id=" + id
	}
	return base
}

// OpenExtensions opens the extensions page in the user's active/preferred Chromium
// browser without blindly launching a cold Google Chrome window or blank page.
func OpenExtensions(opts OpenOptions) (OpenResult, error) {
	browsers := DetectBrowsers()
	target, ok := SelectBrowser(browsers, opts.BrowserID, opts.BrowserHint)
	if !ok {
		fallbackURL := ExtensionsURLFor("chrome://extensions", opts.ExtensionID)
		copied := CopyToClipboard(fallbackURL)
		return OpenResult{
			ExtensionsURL:  fallbackURL,
			CopiedURL:      copied,
			FallbackReason: "no_browser",
		}, errors.New("未检测到已安装的 Chromium 浏览器（Chrome / Brave / Edge / Arc 等）")
	}
	targetURL := ExtensionsURLFor(target.ExtensionsURL, opts.ExtensionID)
	res, err := openExtensionsOS(target, targetURL, opts)
	res.BrowserID = target.ID
	res.BrowserName = target.Name
	res.ExtensionsURL = targetURL
	return res, err
}

// OpenChromeExtensions is a convenience wrapper around OpenExtensions for CLI callers.
func OpenChromeExtensions(extID string) error {
	_, err := OpenExtensions(OpenOptions{
		ExtensionID:        extID,
		ActivateOnFallback: true,
	})
	return err
}

// CopyToClipboard copies text to the OS clipboard. Returns true on success.
func CopyToClipboard(text string) bool {
	if strings.TrimSpace(text) == "" {
		return false
	}
	return copyClipboardOS(text)
}

// RevealExtensionDir opens the OS file manager with the extension folder selected
// so the user can drag it directly onto the extensions page.
func RevealExtensionDir(dir string) error {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		dir = DefaultDir()
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	return opener.RevealPath(abs)
}

// parseDarwinDefaultBundleID extracts the default HTTPS/HTTP browser bundle ID
// from `defaults read com.apple.LaunchServices/com.apple.launchservices.secure LSHandlers`.
func parseDarwinDefaultBundleID(out string) string {
	var httpFallback string
	blocks := strings.Split(out, "}")
	for _, block := range blocks {
		if !strings.Contains(block, "LSHandlerURLScheme") {
			continue
		}
		var scheme, role string
		for _, line := range strings.Split(block, "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "LSHandlerURLScheme") {
				scheme = extractDefaultsValue(line)
			} else if strings.HasPrefix(line, "LSHandlerRoleAll") {
				role = extractDefaultsValue(line)
			}
		}
		if role == "" || role == "-" {
			continue
		}
		if strings.EqualFold(scheme, "https") {
			return strings.ToLower(role)
		}
		if strings.EqualFold(scheme, "http") && httpFallback == "" {
			httpFallback = strings.ToLower(role)
		}
	}
	return httpFallback
}

func extractDefaultsValue(line string) string {
	idx := strings.Index(line, "=")
	if idx < 0 {
		return ""
	}
	val := strings.TrimSpace(line[idx+1:])
	val = strings.TrimSuffix(val, ";")
	val = strings.TrimSpace(val)
	val = strings.Trim(val, `"`)
	return strings.TrimSpace(val)
}

// parseDarwinRunningApps extracts running top-level .app names from `ps -eo comm` output,
// ignoring embedded Helper processes inside Frameworks/.
func parseDarwinRunningApps(out string) map[string]bool {
	running := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.Contains(line, ".framework/") || strings.Contains(line, "Helper") {
			continue
		}
		idx := strings.Index(line, ".app/Contents/MacOS/")
		if idx < 0 {
			continue
		}
		prefix := line[:idx]
		slash := strings.LastIndex(prefix, "/")
		appName := prefix
		if slash >= 0 {
			appName = prefix[slash+1:]
		}
		if appName != "" {
			running[strings.ToLower(appName)] = true
		}
	}
	return running
}

// parseWindowsDefaultProgID parses `reg query ... UserChoice /v ProgId` output.
func parseWindowsDefaultProgID(out string) string {
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) >= 3 && strings.EqualFold(fields[0], "ProgId") {
			return strings.TrimSpace(fields[len(fields)-1])
		}
	}
	return ""
}

// parseWindowsRunningImages parses `tasklist /FO CSV /NH` output into lowercase image names.
func parseWindowsRunningImages(out string) map[string]bool {
	running := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, `"`) {
			continue
		}
		end := strings.Index(line[1:], `"`)
		if end <= 0 {
			continue
		}
		img := strings.ToLower(strings.TrimSpace(line[1 : 1+end]))
		if img != "" {
			running[img] = true
		}
	}
	return running
}
