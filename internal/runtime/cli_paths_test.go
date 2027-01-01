package runtime

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGeminiConfigDirResolvesOfficialNestedAndCompatPaths(t *testing.T) {
	tmp := t.TempDir()

	// 1. Official GEMINI_CLI_HOME points to a parent home root -> $GEMINI_CLI_HOME/.gemini
	officialRoot := filepath.Join(tmp, "official")
	if err := os.MkdirAll(filepath.Join(officialRoot, ".gemini"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINI_CLI_HOME", officialRoot)
	if got, want := GeminiConfigDir(), filepath.Join(officialRoot, ".gemini"); got != want {
		t.Fatalf("official root: got %q, want %q", got, want)
	}

	// 2. Empty official root (no files yet) still resolves to $GEMINI_CLI_HOME/.gemini
	emptyRoot := filepath.Join(tmp, "empty-root")
	t.Setenv("GEMINI_CLI_HOME", emptyRoot)
	if got, want := GeminiConfigDir(), filepath.Join(emptyRoot, ".gemini"); got != want {
		t.Fatalf("empty root: got %q, want %q", got, want)
	}

	// 3. Direct `.gemini` path is accepted as-is without double `.gemini/.gemini`
	directDot := filepath.Join(tmp, "direct", ".gemini")
	t.Setenv("GEMINI_CLI_HOME", directDot)
	if got := GeminiConfigDir(); got != directDot {
		t.Fatalf("direct .gemini: got %q, want %q", got, directDot)
	}

	// 4. Flat directory with existing oauth_creds.json (legacy test/user compat)
	flat := filepath.Join(tmp, "flat")
	if err := os.MkdirAll(flat, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(flat, "oauth_creds.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINI_CLI_HOME", flat)
	if got := GeminiConfigDir(); got != flat {
		t.Fatalf("flat compat dir: got %q, want %q", got, flat)
	}
}

func TestKimiHomeDirPrefersKimiCodeHomeOverLegacy(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("KIMI_CODE_HOME", filepath.Join(tmp, "custom-kimi-code"))
	t.Setenv("KIMI_SHARE_DIR", filepath.Join(tmp, "legacy-kimi"))
	if got, want := KimiHomeDir(), filepath.Join(tmp, "custom-kimi-code"); got != want {
		t.Fatalf("KIMI_CODE_HOME precedence: got %q, want %q", got, want)
	}

	t.Setenv("KIMI_CODE_HOME", "")
	if got, want := KimiHomeDir(), filepath.Join(tmp, "legacy-kimi"); got != want {
		t.Fatalf("KIMI_SHARE_DIR fallback: got %q, want %q", got, want)
	}

	// Default host resolution prefers ~/.kimi-code on empty HOME, when ~/.kimi-code
	// has region/credentials/, and never lets legacy ~/.kimi hijack a 2.x install.
	host := filepath.Join(tmp, "host")
	t.Setenv("KIMI_SHARE_DIR", "")
	t.Setenv("HOME", host)
	t.Setenv("USERPROFILE", host)
	if got, want := KimiHomeDir(), filepath.Join(host, ".kimi-code"); got != want {
		t.Fatalf("empty host default: got %q, want %q", got, want)
	}
	if err := os.MkdirAll(filepath.Join(host, ".kimi"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(host, ".kimi", "auth.json"), []byte(`{"access_token":"legacy"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, want := KimiHomeDir(), filepath.Join(host, ".kimi"); got != want {
		t.Fatalf("legacy-only host fallback: got %q, want %q", got, want)
	}
	if err := os.MkdirAll(filepath.Join(host, ".kimi-code"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(host, ".kimi-code", "region"), []byte("global\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, want := KimiHomeDir(), filepath.Join(host, ".kimi-code"); got != want {
		t.Fatalf("host ~/.kimi-code region preference: got %q, want %q", got, want)
	}
}

func TestDefaultSessionScanDirsIncludesAccountProfilesAndHostHome(t *testing.T) {
	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "real-home")
	dataDir := filepath.Join(tmp, "data")
	codexProfileSess := filepath.Join(dataDir, "account-profiles", "codex", "codex-abc", "sessions")
	agyProfileBrain := filepath.Join(dataDir, "account-profiles", "antigravity", "agy-123", ".gemini", "antigravity-cli", "brain")
	if err := os.MkdirAll(codexProfileSess, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(agyProfileBrain, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", hostHome)
	t.Setenv("USERPROFILE", hostHome)
	t.Setenv("CLOWDER_DATA_PATH", filepath.Join(dataDir, "clowder.db"))
	t.Setenv("CODEX_HOME", "")
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	t.Setenv("GEMINI_CLI_HOME", "")

	dirs := DefaultSessionScanDirs()
	if dirs.AntigravityDir != filepath.Join(hostHome, ".gemini", "antigravity-cli", "brain") {
		t.Fatalf("expected host AntigravityDir, got %q", dirs.AntigravityDir)
	}
	if len(dirs.ExtraCodexDirs) != 1 || dirs.ExtraCodexDirs[0] != codexProfileSess {
		t.Fatalf("expected ExtraCodexDirs=[%q], got %v", codexProfileSess, dirs.ExtraCodexDirs)
	}
	if len(dirs.ExtraAntigravityDirs) != 1 || dirs.ExtraAntigravityDirs[0] != agyProfileBrain {
		t.Fatalf("expected ExtraAntigravityDirs=[%q], got %v", agyProfileBrain, dirs.ExtraAntigravityDirs)
	}
}

func TestCodeBuddyAuthPathForGOOS(t *testing.T) {
	t.Parallel()
	home := filepath.Join(t.TempDir(), "u")
	cases := []struct {
		goos string
		want string
	}{
		{"darwin", filepath.Join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)},
		{"windows", filepath.Join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)},
		{"linux", filepath.Join(home, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth", CodeBuddyAuthFileName)},
	}
	for _, tc := range cases {
		if got := codeBuddyAuthPathForGOOS(home, tc.goos); got != tc.want {
			t.Errorf("codeBuddyAuthPathForGOOS(%q) = %q, want %q", tc.goos, got, tc.want)
		}
	}
}
