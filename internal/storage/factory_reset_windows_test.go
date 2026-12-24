package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func TestFactoryResetJunctionAndLockedDatabase(t *testing.T) {
	t.Parallel()
	dir, ext := t.TempDir(), t.TempDir()
	db := filepath.Join(dir, "data.db")
	file(t, db)
	sentinel := filepath.Join(ext, "sentinel")
	file(t, sentinel)
	junction := filepath.Join(dir, "plugins")
	if err := procutil.CreateWindowsJunction(ext, junction); err != nil {
		t.Fatal(err)
	}
	nonce := resetFixture(t, db, time.Now())
	if err := RunFactoryReset(db, nonce); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	if err := os.Remove(junction); err != nil {
		t.Fatal(err)
	}
	func() {
		p, err := windows.UTF16PtrFromString(db)
		if err != nil {
			t.Fatal(err)
		}
		h, err := windows.CreateFile(p, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(h)
		if err := RunFactoryReset(db, nonce); err == nil {
			t.Fatal("locked database removed")
		}
	}()
	if err := RunFactoryReset(db, nonce); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatal(err)
	}
}

func TestFactoryResetReadOnly(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	db := filepath.Join(dir, "custom.db")
	p := filepath.Join(dir, "plugins", "readonly")
	file(t, p)
	if err := os.Chmod(p, 0400); err != nil {
		t.Fatal(err)
	}
	if err := RunFactoryReset(db, resetFixture(t, db, time.Now())); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}
