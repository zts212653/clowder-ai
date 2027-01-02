// SPDX-License-Identifier: MIT
package main

import (
	"os"
	"strings"
	"syscall"
)

func private(info os.FileInfo, mode os.FileMode) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid() && info.Mode()&^os.ModeType == mode
}

func validHost() bool {
	if os.Geteuid() == 0 || os.Getuid() != os.Geteuid() {
		return false
	}
	for _, path := range []string{"/proc/self/fd/0", "/proc/self/fd/1"} {
		dest, err := os.Readlink(path)
		if err != nil || !strings.HasPrefix(dest, "pipe:[") {
			return false
		}
	}
	return true
}
