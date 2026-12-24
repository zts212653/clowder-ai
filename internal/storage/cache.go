package storage

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const (
	cacheFile        = "storage-cache.json"
	cacheVersion     = 1
	maxCacheBytes    = 16 << 20 // 16 MB upper bound when reading disk cache
	AutoScanCooldown = 60 * time.Second
)

type diskCache struct {
	Version  int      `json:"version"`
	Snapshot Snapshot `json:"snapshot"`
}

func resolveCacheFile(dataPath string) string {
	if dataPath == "" || dataPath == ":memory:" || !filepath.IsAbs(dataPath) {
		return ""
	}
	return filepath.Join(filepath.Dir(dataPath), cacheFile)
}

// sanitizeForCache strips all live deletion tokens, file identities, and transient
// runtime state so restored snapshots can never grant deletion or reveal authority.
func sanitizeForCache(v Snapshot) Snapshot {
	out := v
	out.Status = "done"
	out.Cached = true
	out.Current = ""
	out.Error = ""
	out.Cleanup = nil
	out.CleanupResults = nil
	out.Scan = nil
	out.Volumes = slices.Clone(v.Volumes)
	if v.Groups != nil {
		groups := make(map[string]GroupMeta, len(v.Groups))
		for g, m := range v.Groups {
			m.Cached = true
			groups[g] = m
		}
		out.Groups = groups
	}
	if v.Entries != nil {
		entries := make([]Entry, len(v.Entries))
		for i, e := range v.Entries {
			e.CleanTargetID = ""
			e.PRKey = PRKey{}
			e.MergeOID = ""
			e.original = nil
			e.Cached = true
			e.AgentIDs = slices.Clone(e.AgentIDs)
			e.TopChildren = slices.Clone(e.TopChildren)
			entries[i] = e
		}
		out.Entries = entries
	}
	return out
}

func loadCache(path string) (Snapshot, bool) {
	fi, err := os.Lstat(path)
	if err != nil || link(fi) || !fi.Mode().IsRegular() || fi.Size() > maxCacheBytes {
		return Snapshot{}, false
	}
	f, err := os.Open(path)
	if err != nil {
		return Snapshot{}, false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxCacheBytes+1))
	if err != nil || len(data) > maxCacheBytes {
		return Snapshot{}, false
	}
	var dc diskCache
	if err := json.Unmarshal(data, &dc); err != nil {
		return Snapshot{}, false
	}
	if dc.Version != cacheVersion || dc.Snapshot.ScannedAt == nil {
		return Snapshot{}, false
	}
	return sanitizeForCache(dc.Snapshot), true
}

func saveCache(path string, v Snapshot) error {
	dc := diskCache{
		Version:  cacheVersion,
		Snapshot: sanitizeForCache(v),
	}
	data, err := json.Marshal(dc)
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(path, data, 0o600)
}
