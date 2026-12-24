//go:build !windows

package server

import (
	"fmt"
	"net/http"
	"os"
	"syscall"
	"testing"
)

func TestSanitizeStorageWriteErrorNoSpace(t *testing.T) {
	t.Parallel()
	err := &os.PathError{Op: "write", Path: "/secret/tmp", Err: fmt.Errorf("wrap: %w", syscall.ENOSPC)}
	status, safeErr := sanitizeStorageWriteError(err, "fallback")
	if status != http.StatusInsufficientStorage {
		t.Fatalf("ENOSPC: got status %d want 507", status)
	}
	if safeErr == nil || safeErr.Error() != "insufficient storage" {
		t.Fatalf("ENOSPC: got err %v want insufficient storage", safeErr)
	}
	codeStatus, code := classifyPublishWorkErrorCode(status)
	if codeStatus != http.StatusInsufficientStorage || code != "insufficient_storage" {
		t.Fatalf("classify(%d) = (%d, %q)", status, codeStatus, code)
	}
}
