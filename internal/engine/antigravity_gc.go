package engine

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// DefaultAntigravitySessionMaxAge is the retention window for Clowder-managed
// Antigravity runtime artifacts (conversations/*.db* and brain/<id>) under
// <dataDir>/account-profiles/antigravity. Chat history itself lives permanently
// in clowder.db and is never touched by this GC.
const DefaultAntigravitySessionMaxAge = 14 * 24 * time.Hour

// AntigravityGCResult reports what a single GC pass removed under
// <dataDir>/account-profiles/antigravity.
type AntigravityGCResult struct {
	RemovedSessions  int
	RemovedFiles     int
	RemovedBrainDirs int
	FailedCount      int
}

var errRecentArtifact = errors.New("recent artifact")

type agySessionArtifacts struct {
	convFiles []string
	hasBrain  bool
	latestMod time.Time
}

func cleanupStaleAntigravitySessionsAt(
	ctx context.Context,
	dataPath string,
	st *store.Store,
	isTopicBusy func(string) bool,
	maxAge time.Duration,
	now time.Time,
) AntigravityGCResult {
	var res AntigravityGCResult
	data := strings.TrimSpace(dataPath)
	if st == nil || maxAge <= 0 || data == "" || ctx.Err() != nil {
		return res
	}
	absData, err := filepath.Abs(data)
	if err != nil {
		return res
	}
	dataDir := filepath.Dir(procutil.ResolveParent(absData))
	agyRoot, ok := safeRealSubdir(dataDir, "account-profiles", "antigravity")
	if !ok {
		return res
	}
	profiles, err := os.ReadDir(agyRoot)
	if err != nil || len(profiles) == 0 {
		return res
	}

	cutoff := now.Add(-maxAge)
	refs, err := st.ListCLISessionRefs(ctx)
	if err != nil {
		applog.Warn("engine", "antigravity.gc_list_sessions_failed", "err", err)
		return res
	}
	protected := make(map[string]bool, len(refs))
	sessionTopics := make(map[string][]string, len(refs))
	for _, ref := range refs {
		sid := strings.TrimSpace(ref.SessionID)
		if sid == "" {
			continue
		}
		if ref.TopicID != "" {
			sessionTopics[sid] = append(sessionTopics[sid], ref.TopicID)
		}
		busy := ref.TopicID != "" && isTopicBusy != nil && isTopicBusy(ref.TopicID)
		recentUnarchived := !ref.TopicArchived && (ref.TopicStatus == store.TopicWorking ||
			ref.TopicStatus == store.TopicNeedsReply ||
			(!ref.SessionUpdated.IsZero() && !ref.SessionUpdated.Before(cutoff)) ||
			(!ref.TopicUpdated.IsZero() && !ref.TopicUpdated.Before(cutoff)))
		if busy || recentUnarchived {
			protected[sid] = true
		}
	}

	var firstErr error
	for _, ent := range profiles {
		if ctx.Err() != nil {
			break
		}
		if !ent.IsDir() || !isSafeSingleSegment(ent.Name()) {
			continue
		}
		cliDir, ok := safeRealSubdir(agyRoot, ent.Name(), ".gemini", "antigravity-cli")
		if !ok {
			continue
		}
		gcAntigravityProfile(ctx, cliDir, cutoff, protected, sessionTopics, isTopicBusy, &res, &firstErr)
	}

	if res.FailedCount > 0 {
		applog.Warn("engine", "antigravity.gc_partial",
			"removed_sessions", res.RemovedSessions,
			"removed_files", res.RemovedFiles,
			"removed_brain_dirs", res.RemovedBrainDirs,
			"failed", res.FailedCount,
			"err", firstErr,
		)
	} else if res.RemovedSessions > 0 || res.RemovedFiles > 0 || res.RemovedBrainDirs > 0 {
		applog.Info("engine", "antigravity.gc_complete",
			"removed_sessions", res.RemovedSessions,
			"removed_files", res.RemovedFiles,
			"removed_brain_dirs", res.RemovedBrainDirs,
		)
	}
	return res
}

func gcAntigravityProfile(
	ctx context.Context,
	cliDir string,
	cutoff time.Time,
	protected map[string]bool,
	sessionTopics map[string][]string,
	isTopicBusy func(string) bool,
	res *AntigravityGCResult,
	firstErr *error,
) {
	convDir := filepath.Join(cliDir, "conversations")
	brainDir := filepath.Join(cliDir, "brain")
	convRoot, hasConv := openSafeDirRoot(convDir)
	if hasConv {
		defer convRoot.Close()
	}
	brainRoot, hasBrain := openSafeDirRoot(brainDir)
	if hasBrain {
		defer brainRoot.Close()
	}
	if !hasConv && !hasBrain {
		return
	}

	sessions := make(map[string]*agySessionArtifacts)
	record := func(sid string, mod time.Time) *agySessionArtifacts {
		art := sessions[sid]
		if art == nil {
			art = &agySessionArtifacts{}
			sessions[sid] = art
		}
		if mod.After(art.latestMod) {
			art.latestMod = mod
		}
		return art
	}

	if hasConv {
		if entries, err := os.ReadDir(convDir); err == nil {
			for _, d := range entries {
				if d.IsDir() {
					continue
				}
				sid, ok := parseAntigravityConvFile(d.Name())
				if !ok || procutil.IsLink(filepath.Join(convDir, d.Name())) {
					continue
				}
				if fi, err := convRoot.Lstat(d.Name()); err == nil && !fi.IsDir() {
					art := record(sid, fi.ModTime())
					art.convFiles = append(art.convFiles, d.Name())
				}
			}
		}
	}
	if hasBrain {
		if entries, err := os.ReadDir(brainDir); err == nil {
			for _, d := range entries {
				sid := d.Name()
				if !d.IsDir() || !isSafeSingleSegment(sid) || procutil.IsLink(filepath.Join(brainDir, sid)) {
					continue
				}
				if fi, err := brainRoot.Lstat(sid); err == nil && fi.IsDir() {
					record(sid, fi.ModTime()).hasBrain = true
				}
			}
		}
	}

	ids := make([]string, 0, len(sessions))
	for sid := range sessions {
		ids = append(ids, sid)
	}
	slices.Sort(ids)

	for _, sid := range ids {
		if ctx.Err() != nil {
			return
		}
		art := sessions[sid]
		if protected[sid] || art.latestMod.IsZero() || !art.latestMod.Before(cutoff) {
			continue
		}
		if art.hasBrain && brainDirIsRecent(ctx, brainRoot, brainDir, sid, cutoff) {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		if isTopicBusy != nil && slices.ContainsFunc(sessionTopics[sid], isTopicBusy) {
			continue
		}

		// Delete sidecars (-wal/-shm/-journal) before the main .db file.
		slices.SortFunc(art.convFiles, func(a, b string) int {
			if strings.HasSuffix(a, ".db") != strings.HasSuffix(b, ".db") {
				if strings.HasSuffix(a, ".db") {
					return 1
				}
				return -1
			}
			return strings.Compare(a, b)
		})

		sessFailed := false
		for _, fname := range art.convFiles {
			if ctx.Err() != nil {
				return
			}
			if err := procutil.RemoveAllInRoot(convRoot, fname); err != nil && !errors.Is(err, fs.ErrNotExist) {
				res.FailedCount++
				sessFailed = true
				if *firstErr == nil {
					*firstErr = err
				}
				continue
			}
			res.RemovedFiles++
		}
		if sessFailed {
			continue
		}
		if art.hasBrain {
			if ctx.Err() != nil {
				return
			}
			if err := procutil.RemoveAllInRoot(brainRoot, sid); err != nil && !errors.Is(err, fs.ErrNotExist) {
				res.FailedCount++
				if *firstErr == nil {
					*firstErr = err
				}
				continue
			}
			res.RemovedBrainDirs++
		}
		res.RemovedSessions++
	}
}

func brainDirIsRecent(ctx context.Context, brainRoot *os.Root, brainDir, sid string, cutoff time.Time) bool {
	return fs.WalkDir(brainRoot.FS(), sid, func(rel string, d fs.DirEntry, walkErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return walkErr
		}
		nativeRel := filepath.FromSlash(rel)
		if procutil.IsLink(filepath.Join(brainDir, nativeRel)) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		fi, err := brainRoot.Lstat(nativeRel)
		if err != nil {
			return err
		}
		if !fi.ModTime().Before(cutoff) {
			return errRecentArtifact
		}
		return nil
	}) != nil
}

func parseAntigravityConvFile(name string) (string, bool) {
	for _, suffix := range []string{".db-wal", ".db-shm", ".db-journal", ".db"} {
		if id, ok := strings.CutSuffix(name, suffix); ok {
			return id, isSafeSingleSegment(id)
		}
	}
	return "", false
}

func safeRealSubdir(base string, parts ...string) (string, bool) {
	cur := base
	for _, part := range parts {
		cur = filepath.Join(cur, part)
		if procutil.IsLink(cur) {
			return "", false
		}
		fi, err := os.Lstat(cur)
		if err != nil || !fi.IsDir() {
			return "", false
		}
	}
	return cur, true
}

func openSafeDirRoot(path string) (*os.Root, bool) {
	if procutil.IsLink(path) {
		return nil, false
	}
	fi, err := os.Lstat(path)
	if err != nil || !fi.IsDir() {
		return nil, false
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, false
	}
	return root, true
}
