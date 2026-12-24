package storage

import (
	"context"
	"errors"

	"golang.org/x/sys/windows"
)

func probeUsage(ctx context.Context, paths []string, r *WorktreeResult) {
	for _, path := range paths {
		if ctx.Err() != nil {
			return
		}
		if errors.Is(checkDeleteAccess(path), windows.ERROR_SHARING_VIOLATION) {
			r.Reason = "in_use"
			r.File = path
			return
		}
	}
}

func checkDeleteAccess(path string) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	h, err := windows.CreateFile(name, windows.DELETE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	return nil
}
