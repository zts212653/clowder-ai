// SPDX-License-Identifier: MIT
package main

import (
	"encoding/json/v2"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

const pairName = "pc-pair.json"
const stageName = ".pc-pair.tmp"

var errHandover = errors.New("invalid handover")

func openDirectory(dir string) (*os.Root, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir ||
		(runtime.GOOS == "windows" && len(filepath.VolumeName(dir)) != 2) {
		return nil, errHandover
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil || resolved != dir {
		return nil, errHandover
	}
	before, err := os.Lstat(dir)
	if err != nil || !before.IsDir() || !private(before, 0700) {
		return nil, errHandover
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, errHandover
	}
	after, err := root.Stat(".")
	if err != nil || !os.SameFile(before, after) || !private(after, 0700) || !empty(root) {
		root.Close()
		return nil, errHandover
	}
	return root, nil
}

// The parent may have replaced the directory or changed its mode while the
// gateway was waiting for ready. Do not publish via a stale directory handle.
func currentPrivateDir(root *os.Root) bool {
	pinned, err := root.Stat(".")
	if err != nil || !private(pinned, 0700) {
		return false
	}
	current, err := os.Lstat(root.Name())
	return err == nil && current.IsDir() && os.SameFile(current, pinned)
}

func empty(root *os.Root) bool {
	dir, err := root.Open(".")
	if err != nil {
		return false
	}
	defer dir.Close()
	names, err := dir.Readdirnames(1)
	return len(names) == 0 && err == io.EOF
}

func removeOwned(root *os.Root, name string, own os.FileInfo) error {
	current, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(own, current) {
		return errHandover
	}
	return root.Remove(name)
}

// Link, never rename over an existing destination. The reader sees either
// nothing or the entire file. On Linux keep the inode pinned until cleanup.
func publish(root *os.Root, bundle pairing) (cleanup func() error, err error) {
	data, err := json.Marshal(bundle)
	if err != nil || len(data) > 8192 || !currentPrivateDir(root) || !empty(root) {
		return nil, errHandover
	}
	f, err := root.OpenFile(stageName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, errHandover
	}
	own, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, errHandover
	}
	staged, linked := true, false
	release := func() error {
		var result error
		if f != nil {
			defer f.Close()
		}
		if linked {
			result = removeOwned(root, pairName, own)
		}
		if staged && removeOwned(root, stageName, own) != nil {
			result = errHandover
		}
		return result
	}
	defer func() {
		if err != nil {
			release()
		}
	}()
	if !own.Mode().IsRegular() || !private(own, 0600) {
		return nil, errHandover
	}
	if _, err = f.Write(data); err != nil || f.Sync() != nil {
		return nil, errHandover
	}
	if runtime.GOOS == "windows" {
		if f.Close() != nil {
			return nil, errHandover
		}
		f = nil
	}
	current, err := root.Lstat(stageName)
	if err != nil || !os.SameFile(own, current) || !private(current, 0600) ||
		!currentPrivateDir(root) || root.Link(stageName, pairName) != nil {
		return nil, errHandover
	}
	linked = true
	if removeOwned(root, stageName, own) != nil {
		return nil, errHandover
	}
	staged = false
	return release, nil
}
