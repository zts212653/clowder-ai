package plugins

import (
	"os"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestMain(m *testing.M) {
	restoreHome := procutil.IsolateTestHomeUnless("CLOWDER_TEST_HOOK_ENV_HELPER", "CLOWDER_TEST_RESOLVE_LAUNCH_HOOK")
	code := m.Run()
	restoreHome()
	os.Exit(code)
}
