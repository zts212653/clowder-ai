package updater

import (
	"path/filepath"
	"reflect"
	"testing"

	"golang.org/x/sys/windows"
)

func TestDesktopRelaunchArgs(t *testing.T) {
	t.Parallel()
	args := []string{"--data", filepath.Join(t.TempDir(), "O'Brien 中文", "test.db"), "--addr", "127.0.0.1:43210"}
	got, err := windows.DecomposeCommandLine("desktop.exe " + windowsArgs(args))
	if err != nil || !reflect.DeepEqual(got[1:], args) {
		t.Fatalf("decoded %q: %v", got, err)
	}
}
