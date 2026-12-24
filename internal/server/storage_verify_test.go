package server

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func BenchmarkStorageStatus(b *testing.B) {
	path := os.Getenv("STATUS_SAMPLE")
	if path == "" {
		b.Skip("set STATUS_SAMPLE to git status --porcelain=v2 -z output")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		parseGitPorcelainV2Z(".", raw)
	}
}

func TestStorageStatusUnknownOrTruncated(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"! bin/\x00x unknown\x00", "! bin/", "1 broken\x00", "2 broken\x00"} {
		if !parseGitPorcelainV2Z(".", []byte(raw)).invalid {
			t.Fatal("accepted malformed status", raw)
		}
	}
}

func BenchmarkStorageUntrackedDirectory(b *testing.B) {
	repo := b.TempDir()
	if _, err := runGit(b.Context(), repo, "init"); err != nil {
		b.Fatal(err)
	}
	dir := filepath.Join(repo, "drafts")
	if err := os.Mkdir(dir, 0700); err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 2000; i++ {
		if err := os.WriteFile(filepath.Join(dir, strconv.Itoa(i)+".md"), nil, 0600); err != nil {
			b.Fatal(err)
		}
	}
	for _, mode := range []string{"normal", "all"} {
		b.Run(mode, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				raw, err := runGit(b.Context(), repo, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files="+mode, "--ignored=matching")
				if err != nil {
					b.Fatal(err)
				}
				var status storage.WorktreeStatus
				if summarizeWorktreeStatus(b.Context(), repo, raw, &status) != "dirty" {
					b.Fatal(status)
				}
				b.ReportMetric(float64(status.Count), "items/op")
			}
		})
	}
}
