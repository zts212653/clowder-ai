package procutil

import (
	"os"
	"slices"
	"testing"
)

func TestNonInteractiveProbeEnv(t *testing.T) {
	in := []string{"HOME=account", "Browser=x", "browser=y", "BROWSER=z", "ci=0", "no_browser=0", "HTTPS_PROXY=proxy"}
	before := slices.Clone(in)
	got := WithNonInteractiveProbeEnv(in)
	slices.Sort(got)
	if !slices.Equal(before, in) || !slices.Equal(got, []string{"BROWSER=", "CI=1", "HOME=account", "HTTPS_PROXY=proxy", "NO_BROWSER=1"}) {
		t.Fatal(got)
	}
	t.Setenv("HOME", "parent")
	t.Setenv("PATH", os.Getenv("PATH"))
	inherited := WithNonInteractiveProbeEnv(nil)
	for _, key := range []string{"HOME", "PATH"} {
		if !slices.Contains(inherited, key+"="+os.Getenv(key)) {
			t.Fatal(key)
		}
	}
}
