//go:build windows

package usage

import (
	"errors"
	"syscall"
)

func isConnResetErr(err error) bool {
	return errors.Is(err, syscall.WSAECONNRESET) || errors.Is(err, syscall.ECONNRESET)
}
