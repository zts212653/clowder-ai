//go:build !windows

package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFactoryResetSymlink(t *testing.T) {
	t.Parallel()
	dir, ext := t.TempDir(), t.TempDir()
	file(t, filepath.Join(ext, "sentinel"))
	db := filepath.Join(dir, "data.db")
	file(t, db)
	if err := os.Symlink(ext, filepath.Join(dir, "plugins")); err != nil {
		t.Fatal(err)
	}
	if err := RunFactoryReset(db, resetFixture(t, db, time.Now())); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	for _, p := range []string{db, filepath.Join(ext, "sentinel")} {
		if _, err := os.Stat(p); err != nil {
			t.Fatal(err)
		}
	}
}
