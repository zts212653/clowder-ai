package library

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type skillDigestResult struct {
	id         string
	fileCount  int
	totalBytes int64
	incomplete bool
}

type skillTreeStamp struct {
	unsafeReuse bool
	stamp       string
	incomplete  bool
}

type skillDigestCacheEntry struct {
	stamp  skillTreeStamp
	digest skillDigestResult
}

type skillDigestCache struct {
	mu      sync.RWMutex
	entries map[string]skillDigestCacheEntry
}

func newSkillDigestCache() *skillDigestCache {
	return &skillDigestCache{entries: map[string]skillDigestCacheEntry{}}
}

// computeSkillTreeStamp walks only directory metadata (no file reads) so changes to
// helper scripts like run.js invalidate the cached content digest immediately. It covers
// every entry (including symlinks and oversized trees) without truncating: whether the
// content digest itself is complete is tracked separately by skillDigestResult.incomplete.
func computeSkillTreeStamp(root string) skillTreeStamp {
	// Allow for coarse modification times (e.g. one-second HFS+ timestamps).
	// Rehash recent writes even on fast repeated syncs to avoid stale copies.
	cutoff := time.Now().Add(-time.Second)
	unsafeReuse := false
	h := sha256.New()
	incomplete := false
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			incomplete = true
			return nil
		}
		base := d.Name()
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			incomplete = true
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			if p != root && shouldSkipSkillEntry(base, true) {
				return filepath.SkipDir
			}
			info, ierr := d.Info()
			if ierr != nil {
				incomplete = true
				return nil
			}
			_, _ = fmt.Fprintf(h, "d\x00%s\x00%o\n", relSlash, info.Mode().Perm())
			return nil
		}
		if shouldSkipSkillEntry(base, false) {
			return nil
		}
		info, ierr := d.Info() // Lstat: symlink's own metadata
		if ierr != nil {
			incomplete = true
			return nil
		}
		_, _ = fmt.Fprintf(h, "f\x00%s\x00%o\x00%d\x00%d\n", relSlash, info.Mode(), info.Size(), info.ModTime().UnixNano())
		if !info.ModTime().Before(cutoff) {
			unsafeReuse = true
		}
		if link, linked := skillLink(p, info.Mode()); linked {
			unsafeReuse = true
			_, _ = fmt.Fprintf(h, "l\x00%s\x00%s\n", relSlash, link)
			if target, terr := os.Stat(p); terr == nil {
				_, _ = fmt.Fprintf(h, "t\x00%s\x00%o\x00%d\x00%d\n", relSlash, target.Mode(), target.Size(), target.ModTime().UnixNano())
			} else {
				incomplete = true
			}
		}
		return nil
	})
	return skillTreeStamp{
		unsafeReuse: unsafeReuse,
		stamp:       hex.EncodeToString(h.Sum(nil)[:8]),
		incomplete:  incomplete,
	}
}

func (m *Manager) skillDirDigestCached(dir string) skillDigestResult {
	resolved := resolveSkillDirPath(dir)
	if m.skillDigestCache == nil {
		return computeSkillDirDigest(resolved)
	}
	stamp := computeSkillTreeStamp(resolved)
	if stamp.incomplete {
		return computeSkillDirDigest(resolved)
	}
	key := procutil.PathKey(resolved)
	m.skillDigestCache.mu.RLock()
	ent, ok := m.skillDigestCache.entries[key]
	m.skillDigestCache.mu.RUnlock()
	if ok && ent.stamp == stamp {
		return ent.digest
	}
	d := computeSkillDirDigest(resolved)
	m.skillDigestCache.mu.Lock()
	if len(m.skillDigestCache.entries) >= maxStatCacheEntries {
		clear(m.skillDigestCache.entries)
	}
	m.skillDigestCache.entries[key] = skillDigestCacheEntry{stamp: stamp, digest: d}
	m.skillDigestCache.mu.Unlock()
	return d
}

func computeSkillDirDigest(root string) skillDigestResult {
	h := sha256.New()
	var count int
	var total int64
	incomplete := false

	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			incomplete = true
			return nil
		}
		if p == root {
			return nil
		}
		base := d.Name()
		if d.IsDir() {
			if shouldSkipSkillEntry(base, true) {
				return filepath.SkipDir
			}
			return nil
		}
		if shouldSkipSkillEntry(base, false) {
			return nil
		}
		if _, linked := skillLink(p, d.Type()); linked {
			incomplete = true
			return nil
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			incomplete = true
			return nil
		}
		count++
		if count > maxSkillDigestFiles {
			incomplete = true
			return fs.SkipAll
		}
		info, ierr := d.Info()
		if ierr != nil {
			incomplete = true
			return nil
		}
		total += info.Size()
		if total > maxSkillDigestBytes {
			incomplete = true
			return fs.SkipAll
		}
		_, _ = io.WriteString(h, filepath.ToSlash(rel))
		_, _ = h.Write([]byte{0})
		f, ferr := os.Open(p)
		if ferr != nil {
			incomplete = true
			return nil
		}
		n, cerr := io.Copy(h, io.LimitReader(f, maxSkillDigestBytes-total+info.Size()+1))
		_ = f.Close()
		if cerr != nil {
			incomplete = true
			return nil
		}
		_, _ = h.Write([]byte{byte(n), 0})
		return nil
	})
	if err != nil && !errors.Is(err, fs.SkipAll) {
		incomplete = true
	}
	prefix := "sd_"
	if incomplete {
		prefix = "si_"
	}
	return skillDigestResult{
		id:         prefix + hex.EncodeToString(h.Sum(nil)[:8]),
		fileCount:  count,
		totalBytes: total,
		incomplete: incomplete,
	}
}

type copyHashEntry struct{ stamp, hash string }

// copyHash is called under the manager write lock, only for physical copies.
// Discovery digests can truncate large trees and cannot validate a copy.
func (m *syncRound) copyHash(src string) (string, error) {
	root := resolveSkillDirPath(src)
	key := procutil.PathKey(root)
	if h, ok := m.hashes[key]; ok {
		return h, nil
	}
	stamp := computeSkillTreeStamp(root)
	old := m.copyHashes[key]
	reusable := !stamp.incomplete && !stamp.unsafeReuse
	h := old.hash
	if !reusable || old.stamp != stamp.stamp || h == "" {
		delete(m.copyHashes, key)
		var err error
		h, err = hashDir(root)
		if err != nil {
			return "", err
		}
		if reusable {
			if m.copyHashes == nil {
				m.copyHashes = make(map[string]copyHashEntry)
			}
			if len(m.copyHashes) >= maxStatCacheEntries {
				clear(m.copyHashes)
			}
			m.copyHashes[key] = copyHashEntry{stamp.stamp, h}
		}
	}
	if m.hashes == nil {
		m.hashes = make(map[string]string)
	}
	m.hashes[key] = h
	return h, nil
}
