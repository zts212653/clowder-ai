//go:build !windows

package main

func platformTrayAvailable() (bool, string) {
	return true, ""
}
