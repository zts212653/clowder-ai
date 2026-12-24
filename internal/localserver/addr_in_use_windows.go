//go:build windows

package localserver

import (
	"errors"
	"syscall"

	"golang.org/x/sys/windows"
)

func isAddrInUse(err error) bool {
	return errors.Is(err, windows.WSAEADDRINUSE) ||
		errors.Is(err, windows.WSAEACCES) ||
		errors.Is(err, syscall.EADDRINUSE)
}
