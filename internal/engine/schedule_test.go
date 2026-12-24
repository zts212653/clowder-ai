package engine

import (
	"os"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestValidateScheduleProjectPathsRejectsUNCAndDeviceWithoutStat(t *testing.T) {
	origStat := schedulePathStat
	var statCalls []string
	schedulePathStat = func(name string) (os.FileInfo, error) {
		statCalls = append(statCalls, name)
		return origStat(name)
	}
	t.Cleanup(func() { schedulePathStat = origStat })

	badPaths := []string{
		`\\192.0.2.1\share`,
		`//192.0.2.1/share`,
		`/\192.0.2.1/share`,
		`\/192.0.2.1\share`,
		`\\?\C:\Windows`,
		`\\?\UNC\192.0.2.1\share`,
		`\\.\pipe\foo`,
		`\??\C:\Windows`,
		`/??/C:/Windows`,
		`file://192.0.2.1/share`,
		`file:////192.0.2.1/share`,
		`file:///\\192.0.2.1\share`,
	}

	for _, raw := range badPaths {
		statCalls = nil
		got, err := ValidateScheduleProjectPaths([]string{raw})
		if err == nil {
			t.Fatalf("ValidateScheduleProjectPaths(%q) succeeded with %v, want error", raw, got)
		}
		if len(statCalls) != 0 {
			t.Fatalf("ValidateScheduleProjectPaths(%q) invoked os.Stat(%v); must reject before filesystem access", raw, statCalls)
		}
		if !strings.Contains(err.Error(), "UNC") {
			t.Fatalf("ValidateScheduleProjectPaths(%q) error = %q, expected UNC rejection message", raw, err.Error())
		}
	}

	// Also verify post-ExpandHomePath guard: if HOME/USERPROFILE is a UNC path, "~/repo" is still rejected before os.Stat.
	t.Setenv("HOME", `\\192.0.2.1\home`)
	t.Setenv("USERPROFILE", `\\192.0.2.1\home`)
	statCalls = nil
	if _, err := ValidateScheduleProjectPaths([]string{"~/repo"}); err == nil {
		t.Fatal("expected ~/repo under UNC HOME to be rejected")
	}
	if len(statCalls) != 0 {
		t.Fatalf("expected zero os.Stat calls for UNC-expanded home path, got %v", statCalls)
	}

	// Valid local directory still passes and calls schedulePathStat.
	localDir := t.TempDir()
	wantDir := procutil.CanonicalPath(localDir)
	statCalls = nil
	got, err := ValidateScheduleProjectPaths([]string{localDir})
	if err != nil {
		t.Fatalf("ValidateScheduleProjectPaths(%q) unexpected error: %v", localDir, err)
	}
	if len(got) != 1 || got[0] != wantDir || len(statCalls) != 1 {
		t.Fatalf("got=%v statCalls=%v, want [%q] and 1 stat call", got, statCalls, wantDir)
	}
}
