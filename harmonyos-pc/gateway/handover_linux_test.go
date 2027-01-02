// SPDX-License-Identifier: MIT
package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPublicationRechecksDirectory(t *testing.T) {
	for _, change := range []string{"mode", "moved"} {
		t.Run(change, func(t *testing.T) {
			base := testDir(t)
			dir := filepath.Join(base, "pair")
			if os.Mkdir(dir, 0700) != nil {
				t.Fatal("fixture")
			}
			root, err := openDirectory(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			if change == "mode" {
				if os.Chmod(dir, 0750) != nil {
					t.Fatal("mode fixture")
				}
			} else {
				if os.Rename(dir, filepath.Join(base, "moved")) != nil || os.Mkdir(dir, 0700) != nil {
					t.Fatal("directory replacement fixture")
				}
			}
			if cleanup, err := publish(root, pairing{}); err == nil {
				cleanup()
				t.Fatal("published through a stale directory handle")
			}
			if !empty(root) {
				t.Fatal("unexpected staging file")
			}
		})
	}
}
