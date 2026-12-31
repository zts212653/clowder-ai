package browser

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSortAndSelectBrowsers(t *testing.T) {
	t.Parallel()
	raw := []BrowserInfo{
		{ID: "chrome", Name: "Google Chrome", ExtensionsURL: "chrome://extensions", Running: false, IsDefault: false},
		{ID: "edge", Name: "Microsoft Edge", ExtensionsURL: "edge://extensions", Running: true, IsDefault: false},
		{ID: "brave", Name: "Brave Browser", ExtensionsURL: "brave://extensions", Running: true, IsDefault: true},
		{ID: "arc", Name: "Arc", ExtensionsURL: "arc://extensions", Running: false, IsDefault: true},
	}
	sorted := sortBrowsers(raw)
	wantOrder := []string{"brave", "edge", "arc", "chrome"}
	for i, want := range wantOrder {
		if sorted[i].ID != want {
			t.Fatalf("rank[%d] = %q, want %q (full=%+v)", i, sorted[i].ID, want, sorted)
		}
	}

	// Default selection picks running+default (brave), never cold Chrome
	got, ok := SelectBrowser(sorted, "", "")
	if !ok || got.ID != "brave" {
		t.Fatalf("SelectBrowser default = %+v, want brave", got)
	}

	// Explicit browserID always wins
	got, ok = SelectBrowser(sorted, "chrome", "brave")
	if !ok || got.ID != "chrome" {
		t.Fatalf("SelectBrowser explicit = %+v, want chrome", got)
	}

	// Running browserHint wins over other running browsers
	got, ok = SelectBrowser(sorted, "", "edge")
	if !ok || got.ID != "edge" {
		t.Fatalf("SelectBrowser running hint = %+v, want edge", got)
	}

	// Non-running browserHint does NOT override an already-running browser
	got, ok = SelectBrowser(sorted, "", "chrome")
	if !ok || got.ID != "brave" {
		t.Fatalf("SelectBrowser non-running hint should prefer running browser, got %+v", got)
	}
}

func TestExtensionsURLFor(t *testing.T) {
	t.Parallel()
	if got := ExtensionsURLFor("brave://extensions/", ""); got != "brave://extensions" {
		t.Fatalf("got %q", got)
	}
	if got := ExtensionsURLFor("edge://extensions", ExtensionID); got != "edge://extensions/?id="+ExtensionID {
		t.Fatalf("got %q", got)
	}
	if got := ExtensionsURLFor("", ""); got != "chrome://extensions" {
		t.Fatalf("got %q", got)
	}
}

func TestParseDarwinDefaultBundleID(t *testing.T) {
	t.Parallel()
	sample := `(
    {
        LSHandlerRoleAll = "com.apple.safari";
        LSHandlerURLScheme = http;
    },
    {
        LSHandlerContentType = "public.html";
        LSHandlerRoleAll = "-";
    },
    {
        LSHandlerRoleAll = "com.brave.Browser";
        LSHandlerURLScheme = https;
    }
)`
	if got := parseDarwinDefaultBundleID(sample); got != "com.brave.browser" {
		t.Fatalf("parseDarwinDefaultBundleID = %q, want com.brave.browser", got)
	}
}

func TestParseDarwinRunningApps(t *testing.T) {
	t.Parallel()
	sample := `COMM
/Applications/Brave Browser.app/Contents/MacOS/Brave Browser
/Applications/Brave Browser.app/Contents/Frameworks/Brave Browser Framework.framework/Versions/159/Helpers/Brave Browser Helper.app/Contents/MacOS/Brave Browser Helper
/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper
/Users/me/Applications/Arc.app/Contents/MacOS/Arc
`
	got := parseDarwinRunningApps(sample)
	if !got["brave browser"] {
		t.Fatalf("expected brave browser running, got %+v", got)
	}
	if !got["arc"] {
		t.Fatalf("expected arc running, got %+v", got)
	}
	if got["google chrome"] {
		t.Fatalf("helper process must not mark Google Chrome as running: %+v", got)
	}
}

func TestParseWindowsHelpers(t *testing.T) {
	t.Parallel()
	regOut := `
HKEY_CURRENT_USER\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice
    ProgId    REG_SZ    MSEdgeHTM
`
	if got := parseWindowsDefaultProgID(regOut); got != "MSEdgeHTM" {
		t.Fatalf("parseWindowsDefaultProgID = %q, want MSEdgeHTM", got)
	}

	tasklistOut := `"chrome.exe","1234","Console","1","120,000 K"
"msedge.exe","5678","Console","1","90,000 K"
"explorer.exe","1111","Console","1","50,000 K"
`
	imgs := parseWindowsRunningImages(tasklistOut)
	if !imgs["chrome.exe"] || !imgs["msedge.exe"] || imgs["brave.exe"] {
		t.Fatalf("unexpected running images: %+v", imgs)
	}
}

func TestRemoveExtensionDirSemantics(t *testing.T) {
	t.Parallel()
	base := t.TempDir()

	// 1. Non-existent folder is a clean no-op.
	missing := filepath.Join(base, ExtensionFolder)
	if err := Remove(missing); err != nil {
		t.Fatalf("Remove on non-existent dir returned error: %v", err)
	}

	// 2. Extracted extension directory is removed cleanly.
	extDir := filepath.Join(base, "custom-ext")
	if err := Write(extDir, "http://127.0.0.1:3030"); err != nil {
		t.Fatalf("Write failed: %v", err)
	}
	if err := Remove(extDir); err != nil {
		t.Fatalf("Remove on extracted ext dir failed: %v", err)
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected extDir to be removed, stat err=%v", err)
	}

	// 3. Unrelated directory without Clowder Browser manifest is refused and preserved.
	unrelated := filepath.Join(base, "unrelated-folder")
	if err := os.MkdirAll(unrelated, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unrelated, "keep.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Remove(unrelated); err == nil {
		t.Fatalf("expected Remove to refuse unrelated directory")
	}
	if _, err := os.Stat(filepath.Join(unrelated, "keep.txt")); err != nil {
		t.Fatalf("unrelated directory should remain intact: %v", err)
	}

	// 4. Empty / invalid paths are refused.
	if err := Remove(""); err == nil {
		t.Fatalf("expected Remove(\"\") to return error")
	}
}
