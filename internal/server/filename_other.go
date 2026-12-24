//go:build !windows

package server

import (
	"errors"
	"os"
	"syscall"
)

func isOSInvalidFileNameErr(err error) bool {
	return errors.Is(err, syscall.EINVAL) ||
		errors.Is(err, syscall.ENAMETOOLONG) ||
		errors.Is(err, os.ErrInvalid)
}

func isOSNoSpaceErr(err error) bool {
	return errors.Is(err, syscall.ENOSPC)
}
