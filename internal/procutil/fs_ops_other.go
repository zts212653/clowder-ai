//go:build !windows

package procutil

import "os"

func removeOS(path string) error {
	return os.Remove(path)
}

func removeAllOS(path string) error {
	return os.RemoveAll(path)
}

func RemoveAllInRoot(root *os.Root, name string) error { return root.RemoveAll(name) }
