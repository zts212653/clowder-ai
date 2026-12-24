package storage

import (
	"context"
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

func waitResetExit(pid int, timeout time.Duration) error {
	if int(uint32(pid)) != pid {
		return ErrUnsafe
	}
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	state, err := windows.WaitForSingleObject(h, uint32(timeout.Milliseconds()))
	if err != nil {
		return err
	}
	if state != windows.WAIT_OBJECT_0 {
		return context.DeadlineExceeded
	}
	return nil
}
