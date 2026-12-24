//go:build darwin

package updater

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestMacAppBundleInUseChecksCompanionResourcesBin(t *testing.T) {
	t.Parallel()
	bundle := filepath.Join(t.TempDir(), "Clowder AI.app")
	resBinDir := filepath.Join(bundle, "Contents", "Resources", "bin")
	if err := os.MkdirAll(resBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sleepBytes, err := os.ReadFile("/bin/sleep")
	if err != nil {
		t.Fatalf("read /bin/sleep: %v", err)
	}
	fakeCLI := filepath.Join(resBinDir, "clowder")
	if err := os.WriteFile(fakeCLI, sleepBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := procutil.Command("codesign", "--force", "-s", "-", fakeCLI).CombinedOutput(); err != nil {
		t.Fatalf("codesign failed: %v (%s)", err, string(out))
	}
	if macAppBundleInUse(bundle) {
		t.Fatal("expected idle bundle to report not in use")
	}
	cmd := procutil.Command(fakeCLI, "30")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start fake companion cli: %v", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	if !macAppBundleInUse(bundle) {
		t.Fatal("expected bundle with live Contents/Resources/bin/clowder process to report in use")
	}
}
