package localserver

import (
	"os"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestMain(m *testing.M) {
	restoreHome := procutil.IsolateTestHome()
	code := m.Run()
	restoreHome()
	os.Exit(code)
}
