package accounts

import (
	"os"
	"os/exec"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	hostPATHForTest     string
	hostCodexBinForTest string
)

func TestMain(m *testing.M) {
	// Capture real host codex/PATH before isolating PATH so live CLI verification
	// tests stay active when codex is installed, while every unit test skips scanning
	// dozens of host Windows PATH directories and registry hives on every ListFresh().
	hostPATHForTest, _ = os.LookupEnv("PATH")
	hostCodexBinForTest, _ = exec.LookPath("codex")

	restoreHome := procutil.IsolateTestHome()
	emptyBinDir, err := os.MkdirTemp("", "clowder-accounts-path-*")
	if err != nil {
		restoreHome()
		panic("accounts TestMain: " + err.Error())
	}
	origPATH, hadPATH := os.LookupEnv("PATH")
	_ = os.Setenv("PATH", emptyBinDir)

	code := m.Run()

	if hadPATH {
		_ = os.Setenv("PATH", origPATH)
	} else {
		_ = os.Unsetenv("PATH")
	}
	_ = procutil.RemoveAll(emptyBinDir)
	restoreHome()
	os.Exit(code)
}
