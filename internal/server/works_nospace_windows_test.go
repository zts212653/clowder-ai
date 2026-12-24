//go:build windows

package server

import (
	"fmt"
	"net/http"
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestSanitizeStorageWriteErrorNoSpace(t *testing.T) {
	t.Parallel()
	for _, errno := range []windows.Errno{windows.ERROR_DISK_FULL, windows.ERROR_HANDLE_DISK_FULL} {
		err := &os.PathError{Op: "write", Path: `C:\secret\tmp`, Err: fmt.Errorf("wrap: %w", errno)}
		status, safeErr := sanitizeStorageWriteError(err, "fallback")
		if status != http.StatusInsufficientStorage {
			t.Fatalf("errno=%v: got status %d want 507", errno, status)
		}
		if safeErr == nil || safeErr.Error() != "insufficient storage" {
			t.Fatalf("errno=%v: got err %v want insufficient storage", errno, safeErr)
		}
		codeStatus, code := classifyPublishWorkErrorCode(status)
		if codeStatus != http.StatusInsufficientStorage || code != "insufficient_storage" {
			t.Fatalf("classify(%d) = (%d, %q)", status, codeStatus, code)
		}
	}
}
