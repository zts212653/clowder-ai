// SPDX-License-Identifier: MIT
package main

import "os"

// Isolated offline test host only. Windows ACLs are established by the test
// harness, not by Unix permission bits on the Go file handle.
func private(os.FileInfo, os.FileMode) bool { return true }

func validHost() bool {
	for _, f := range []*os.File{os.Stdin, os.Stdout} {
		info, err := f.Stat()
		if err != nil || info.Mode()&os.ModeNamedPipe == 0 {
			return false
		}
	}
	return true
}
