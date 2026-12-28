package procutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestInspectLocalPaths(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	f1 := filepath.Join(dir, "a.txt")
	f2 := filepath.Join(dir, "b.txt")
	sub := filepath.Join(dir, "sub")
	if err := os.WriteFile(f1, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("world!"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}

	got := InspectLocalPaths([]string{
		"",
		"   ",
		"bad\x00path",
		`\\server\share\file.txt`,
		filepath.Join(dir, "missing.txt"),
		f1,
		" " + f1 + " ",
		sub,
		f2,
	}, 2)

	if len(got) != 2 {
		t.Fatalf("len(got) = %d, want 2: %+v", len(got), got)
	}
	if got[0].Name != "a.txt" || got[0].IsDir || got[0].Size != 5 {
		t.Errorf("got[0] = %+v, want a.txt file size 5", got[0])
	}
	if got[1].Name != "sub" || !got[1].IsDir || got[1].Size != 0 {
		t.Errorf("got[1] = %+v, want sub dir size 0", got[1])
	}
	if empty := InspectLocalPaths([]string{f1}, 0); len(empty) != 0 {
		t.Errorf("maxItems=0 returned %+v", empty)
	}
}
