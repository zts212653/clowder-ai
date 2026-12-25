package library

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// TestSkillsIgnoreListConsistentAcrossDiscoveryHashAndCopy verifies that discovery/stamp/digest,
// hashDir and copyDirContents share one ignore list: node_modules, .git, .DS_Store and the copy
// markers are excluded everywhere, while a regular file that happens to share one of those names
// is still not mistaken for the ignored directory.
func TestSkillsIgnoreListConsistentAcrossDiscoveryHashAndCopy(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(claudeSkills, 0o755); err != nil {
		t.Fatal(err)
	}
	// Unmanaged external skill (no copy marker): discovery must surface it and agree on the digest.
	skillDir := filepath.Join(claudeSkills, "bundle-skill")
	writeTestSkillDir(t, skillDir, "---\nname: bundle-skill\ndescription: Bundled\n---\nbody\n", map[string]string{
		"index.js":                   "console.log(1)",
		"node_modules/left-pad/x.js": "left",
		".git/HEAD":                  "ref: refs/heads/main",
		".DS_Store":                  "mac-junk",
	})
	// A managed copy marker directory must still filter the markers out of hash/copy/digest.
	markedDir := filepath.Join(home, "marked-source")
	writeTestSkillDir(t, markedDir, "---\nname: marked\ndescription: Marked\n---\nbody\n", map[string]string{
		"index.js":           "console.log(2)",
		skillCopyMarker:      "copied from somewhere\nhash deadbeef\n",
		legacyMagpieCopyMark: "legacy marker",
	})

	// hashDir and the discovery digest must agree on exactly the same content set.
	hash, err := hashDir(skillDir)
	if err != nil {
		t.Fatalf("hashDir failed: %v", err)
	}
	digest := computeSkillDirDigest(skillDir)
	if digest.incomplete {
		t.Fatalf("expected complete digest, got incomplete=%v", digest.incomplete)
	}
	if digest.fileCount != 2 {
		t.Fatalf("expected only SKILL.md + index.js counted, got %d (ignored entries leaked)", digest.fileCount)
	}

	// copyDirContents must skip the same ignored entries and stay hash-identical.
	copied := filepath.Join(home, "copied")
	if err := copyDirContents(skillDir, copied); err != nil {
		t.Fatalf("copyDirContents failed: %v", err)
	}
	for _, ignored := range []string{
		filepath.Join("node_modules", "left-pad", "x.js"),
		filepath.Join(".git", "HEAD"),
		".DS_Store",
		skillCopyMarker,
		legacyMagpieCopyMark,
	} {
		if _, statErr := os.Stat(filepath.Join(copied, ignored)); !os.IsNotExist(statErr) {
			t.Fatalf("ignored entry %q was copied into destination", ignored)
		}
	}
	copiedHash, err := hashDir(copied)
	if err != nil {
		t.Fatalf("hashDir(copied) failed: %v", err)
	}
	if copiedHash != hash {
		t.Fatalf("hash mismatch after copy: src=%s dst=%s", hash, copiedHash)
	}
	markedHash, err := hashDir(markedDir)
	if err != nil {
		t.Fatalf("hashDir(marked) failed: %v", err)
	}
	unmarkedDir := filepath.Join(home, "unmarked-source")
	writeTestSkillDir(t, unmarkedDir, "---\nname: marked\ndescription: Marked\n---\nbody\n", map[string]string{
		"index.js": "console.log(2)",
	})
	unmarkedHash, err := hashDir(unmarkedDir)
	if err != nil {
		t.Fatalf("hashDir(unmarked) failed: %v", err)
	}
	if markedHash != unmarkedHash {
		t.Fatalf("hashDir must ignore copy markers: marked=%s unmarked=%s", markedHash, unmarkedHash)
	}
	markedCopy := filepath.Join(home, "marked-copied")
	if err := copyDirContents(markedDir, markedCopy); err != nil {
		t.Fatalf("copyDirContents(marked) failed: %v", err)
	}
	for _, marker := range []string{skillCopyMarker, legacyMagpieCopyMark} {
		if _, statErr := os.Stat(filepath.Join(markedCopy, marker)); !os.IsNotExist(statErr) {
			t.Fatalf("marker %q must not be copied", marker)
		}
	}
	markedDigest := computeSkillDirDigest(markedDir)
	if markedDigest.fileCount != 2 {
		t.Fatalf("expected only SKILL.md + index.js in marked dir, got %d", markedDigest.fileCount)
	}

	// View() must compute the same digest for discovery.
	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var variant DiscoveredSkillVariant
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "bundle-skill" {
			for _, v := range g.Variants {
				if slices.Contains(v.Agents, "claude") {
					variant = v
				}
			}
		}
	}
	if variant.ID != digest.id || variant.FileCount != digest.fileCount || variant.TotalBytes != digest.totalBytes {
		t.Fatalf("discovery digest %s (%d files) disagrees with direct digest %s (%d files)", variant.ID, variant.FileCount, digest.id, digest.fileCount)
	}

	// A directory named .git or node_modules is skipped, while a regular file with those names is kept.
	if !shouldSkipSkillEntry("node_modules", true) || shouldSkipSkillEntry("node_modules", false) {
		t.Fatalf("node_modules must only be skipped as a directory")
	}
	if !shouldSkipSkillEntry(".DS_Store", false) || !shouldSkipSkillEntry(skillCopyMarker, false) || !shouldSkipSkillEntry(legacyMagpieCopyMark, false) {
		t.Fatalf("markers and .DS_Store must be skipped as files")
	}
}

func TestSkillsSyncDoesNotRecopyNodeModulesSkill(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	_ = os.MkdirAll(claudeSkills, 0o755)
	_ = os.MkdirAll(codexSkills, 0o755)
	// Seed an external source outside target skills dirs so import does not trip the unmanaged guard.
	src := filepath.Join(home, "src-with-modules")
	writeTestSkillDir(t, src, "---\nname: with-modules\ndescription: With modules\n---\nbody\n", map[string]string{
		"node_modules/left-pad/index.js": "module.exports = 1;",
		"run.js":                         "console.log(1);",
	})

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	if _, _, err := mgr.ImportSkills(context.Background(), src, []string{"claude"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetSkillMode("copy"); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(claudeSkills, "with-modules")
	if _, err := os.Stat(filepath.Join(target, skillCopyMarker)); err != nil {
		entries, _ := os.ReadDir(target)
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected managed copy with marker, err=%v entries=%v", err, names)
	}
	if _, err := os.Stat(filepath.Join(target, "node_modules")); !os.IsNotExist(err) {
		t.Fatalf("node_modules must not be copied into the managed target, err=%v", err)
	}
	sentinel := filepath.Join(target, "sentinel.txt")
	if err := os.WriteFile(sentinel, []byte("keep-stable-copy"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Second sync must keep the existing managed copy (not delete and re-copy).
	if _, err := mgr.Sync(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatalf("managed copy was re-copied because node_modules made hashes disagree: %v", err)
	}
}

func TestSkillsStampCachesLegalSymlinkAndOversizedSkills(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	skillDir := filepath.Join(claudeSkills, "sym-skill")
	writeTestSkillDir(t, skillDir, "---\nname: sym-skill\ndescription: With link\n---\nbody\n", map[string]string{
		"helper.txt": "helped",
	})
	// A legal internal symlink: points at a file inside the skill root.
	internalTarget := filepath.Join(skillDir, "helper.txt")
	linkPath := filepath.Join(skillDir, "alias.txt")
	symlinkOK := os.Symlink(internalTarget, linkPath) == nil
	if !symlinkOK {
		t.Logf("symlink unavailable on this platform; continuing with oversized cache assertions only")
	}

	// Oversized skill: exceeds maxSkillDigestFiles so the digest is incomplete, but the stamp
	// must still cover all entries so the cache can be reused without hashing every View().
	oversizedDir := filepath.Join(claudeSkills, "oversized-skill")
	extras := map[string]string{}
	for i := 0; i <= maxSkillDigestFiles; i++ {
		extras[fmt.Sprintf("f%03d.txt", i)] = "x"
	}
	writeTestSkillDir(t, oversizedDir, "---\nname: oversized-skill\n---\nbig\n", extras)

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var symVariant, overVariant DiscoveredSkillVariant
	var symGroup, overGroup DiscoveredSkillGroup
	for _, g := range view.DiscoveredSkillGroups {
		switch g.Name {
		case "sym-skill":
			symGroup, symVariant = g, g.Variants[0]
		case "oversized-skill":
			overGroup, overVariant = g, g.Variants[0]
		}
	}
	if overVariant.ID == "" {
		t.Fatalf("expected oversized-skill discovered: %+v", view.DiscoveredSkillGroups)
	}
	if symlinkOK && symVariant.ID == "" {
		t.Fatalf("expected sym-skill discovered: %+v", view.DiscoveredSkillGroups)
	}
	// Both legal symlinks and oversized trees stay conservatively incomplete (safety semantics intact).
	if symlinkOK && (!symGroup.CompareIncomplete || !symVariant.CompareIncomplete) {
		t.Fatalf("internal symlink must remain conservatively incomplete: %+v", symVariant)
	}
	if symlinkOK {
		if _, err := mgr.TakeoverDiscoveredSkill("sym-skill", "claude", symVariant.ID, []string{"claude"}); err == nil {
			t.Fatalf("expected TakeoverDiscoveredSkill to reject incomplete symlink skill")
		}
	}
	if !overGroup.CompareIncomplete || !overVariant.CompareIncomplete {
		t.Fatalf("oversized skill must remain incomplete: %+v", overVariant)
	}

	// Cached digest must be reused on the second View(): entries' stamp equals the fresh stamp.
	firstOver := mgr.skillDigestCache.entries[procutil.PathKey(resolveSkillDirPath(oversizedDir))]
	if firstOver.digest.id == "" {
		t.Fatalf("digest cache not populated: over=%+v", firstOver)
	}
	firstOverStamp := computeSkillTreeStamp(resolveSkillDirPath(oversizedDir))
	if firstOver.stamp.incomplete || firstOverStamp.incomplete || firstOver.stamp.stamp != firstOverStamp.stamp {
		t.Fatalf("oversized stamp mismatch on cache entry: cached=%+v fresh=%+v", firstOver.stamp, firstOverStamp)
	}
	view2, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range view2.DiscoveredSkillGroups {
		if symlinkOK && g.Name == "sym-skill" && g.Variants[0].ID != symVariant.ID {
			t.Fatalf("sym-skill variant changed unexpectedly: %s -> %s", symVariant.ID, g.Variants[0].ID)
		}
		if g.Name == "oversized-skill" && g.Variants[0].ID != overVariant.ID {
			t.Fatalf("oversized-skill variant changed unexpectedly: %s -> %s", overVariant.ID, g.Variants[0].ID)
		}
	}
	// Edit the symlink target: the fresh stamp must invalidate the cached digest.
	if symlinkOK {
		if err := os.WriteFile(internalTarget, []byte("helper changed"), 0o644); err != nil {
			t.Fatal(err)
		}
		view3, err := mgr.View()
		if err != nil {
			t.Fatal(err)
		}
		for _, g := range view3.DiscoveredSkillGroups {
			if g.Name == "sym-skill" && g.Variants[0].ID == symVariant.ID {
				t.Fatalf("view returned stale digest after internal symlink target edit")
			}
		}
	}
}

func TestTakeoverDiscoveredSkillPreservesUnrelatedGlobalProblems(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	claudeSkills := filepath.Join(home, ".claude", "skills")
	codexSkills := filepath.Join(home, ".codex", "skills")
	writeTestSkillDir(t, filepath.Join(claudeSkills, "take-skill"), "---\nname: take-skill\ndescription: v1\n---\nbody\n", nil)
	writeTestSkillDir(t, filepath.Join(codexSkills, "take-skill"), "---\nname: take-skill\ndescription: v2\n---\nbody\n", nil)

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	var claudeVariant string
	for _, g := range view.DiscoveredSkillGroups {
		if g.Name == "take-skill" {
			for _, v := range g.Variants {
				if slices.Contains(v.Agents, "claude") {
					claudeVariant = v.ID
				}
			}
		}
	}
	if claudeVariant == "" {
		t.Fatalf("take-skill variant missing: %+v", view.DiscoveredSkillGroups)
	}

	// Seed a real unmanaged skill conflict on codex so sync produces a reproducible problem,
	// plus non-sync transient alerts (library/save) to verify sync is the sole persistent source.
	var codexTargetDir string
	for _, tgt := range mgr.targets() {
		if tgt.ID == "codex" {
			codexTargetDir = tgt.SkillsDir
			break
		}
	}
	if codexTargetDir == "" {
		t.Fatal("codex target not found")
	}
	// Put an unmanaged directory at codex's resolved skills dir BEFORE ImportSkills so Sync emits a real conflict problem.
	codexConflictDir := filepath.Join(codexTargetDir, "conflict-skill")
	writeTestSkillDir(t, codexConflictDir, "---\nname: conflict-skill\ndescription: local unmanaged\n---\nbody\n", nil)
	srcConflictDir := filepath.Join(home, "src-conflict-skill")
	writeTestSkillDir(t, srcConflictDir, "---\nname: conflict-skill\ndescription: lib version\n---\nbody\n", nil)
	if _, _, err := mgr.ImportSkills(context.Background(), srcConflictDir, []string{"codex"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Sync(); err != nil {
		t.Fatal(err)
	}

	mgr.mu.Lock()
	probsBefore := slices.Clone(mgr.problems)
	hasRealSyncConflict := slices.ContainsFunc(probsBefore, func(p Problem) bool {
		return p.Kind == "skill" && p.Item == "conflict-skill"
	})
	var conflictScope string
	for _, p := range probsBefore {
		if p.Kind == "skill" && p.Item == "conflict-skill" {
			conflictScope = p.Scope
			break
		}
	}
	mgr.problems = append(mgr.problems,
		Problem{Scope: "claude", Kind: "library", Error: "transient library alert"},
		Problem{Scope: "claude", Kind: "library", Item: "save", Error: "transient save warning"},
		Problem{Scope: "claude", Kind: "skill", Item: "take-skill", Error: "stale unmanaged alert"},
	)
	mgr.mu.Unlock()
	if !hasRealSyncConflict {
		t.Fatalf("expected Sync to emit reproducible conflict-skill problem; dir=%s probs=%+v", codexConflictDir, probsBefore)
	}

	res, err := mgr.TakeoverDiscoveredSkill("take-skill", "claude", claudeVariant, []string{"claude"})
	if err != nil {
		t.Fatalf("TakeoverDiscoveredSkill failed: %v", err)
	}
	if len(res.Failed) != 0 {
		t.Fatalf("unexpected takeover failures: %+v", res.Failed)
	}

	// Immediately after takeover, unrelated problems are preserved while the taken-over scope is cleared.
	mgr.mu.Lock()
	got := slices.Clone(mgr.problems)
	mgr.mu.Unlock()
	remaining := map[string]Problem{}
	for _, p := range got {
		key := p.Kind + "\x00" + p.Item + "\x00" + p.Scope
		remaining[key] = p
	}
	for _, key := range []string{
		"skill\x00conflict-skill\x00" + conflictScope,
		"library\x00\x00claude",
		"library\x00save\x00claude",
	} {
		if _, ok := remaining[key]; !ok {
			t.Fatalf("takeover unexpectedly cleared unrelated problem %s; remaining=%+v", key, got)
		}
	}
	if _, ok := remaining["skill\x00take-skill\x00claude"]; ok {
		t.Fatalf("stale scoped alert for taken-over skill was not replaced: %+v", got)
	}

	// On the next Sync, sync is the sole persistent source: the real conflict is rebuilt while
	// transient non-sync alerts (library / save) are replaced by the fresh sync result.
	if _, err := mgr.Sync(); err != nil {
		t.Fatal(err)
	}
	mgr.mu.Lock()
	afterSync := slices.Clone(mgr.problems)
	mgr.mu.Unlock()
	if !slices.ContainsFunc(afterSync, func(p Problem) bool {
		return p.Scope == conflictScope && p.Kind == "skill" && p.Item == "conflict-skill"
	}) {
		t.Fatalf("expected reproducible sync conflict to persist after Sync, got %+v", afterSync)
	}
	if slices.ContainsFunc(afterSync, func(p Problem) bool {
		return p.Kind == "library" && (p.Item == "" || p.Item == "save")
	}) {
		t.Fatalf("expected transient library/save alerts to be replaced by fresh Sync result, got %+v", afterSync)
	}
}

func TestMergeSkillTakeoverProblemsReplacesScopedAndAppendsFreshFailures(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	mgr := NewManager(filepath.Join(home, "lib"), Options{HomeDir: home, DisablePATH: true})
	mgr.problems = []Problem{
		{Scope: "claude", Kind: "instructions", Item: "default", Error: "keep"},
		{Scope: "codex", Kind: "mcp", Item: "m", Error: "keep"},
		{Scope: "claude", Kind: "skill", Item: "take-skill", Error: "stale claude"},
		{Scope: "codex", Kind: "skill", Item: "take-skill", Error: "unselected codex stays"},
		{Scope: "pi", Kind: "skill", Item: "other-skill", Error: "keep"},
	}
	groups := []*skillDirGroup{
		{
			primary: &Target{ID: "claude"},
			members: []*Target{{ID: "claude"}, {ID: "twin"}},
		},
	}
	fresh := []Problem{{Scope: "claude", Kind: "skill", Item: "take-skill", Error: "fresh failure"}}
	mgr.mergeSkillTakeoverProblems("take-skill", groups, fresh)

	var kept, replaced []string
	for _, p := range mgr.problems {
		key := p.Kind + "|" + p.Item + "|" + p.Scope + "|" + p.Error
		if p.Kind == "skill" && p.Item == "take-skill" && p.Scope == "claude" {
			replaced = append(replaced, key)
			continue
		}
		kept = append(kept, key)
	}
	if len(replaced) != 1 || replaced[0] != "skill|take-skill|claude|fresh failure" {
		t.Fatalf("expected single fresh failure for claude, got %v", replaced)
	}
	for _, want := range []string{
		"instructions|default|claude|keep",
		"mcp|m|codex|keep",
		"skill|take-skill|codex|unselected codex stays",
		"skill|other-skill|pi|keep",
	} {
		if !slices.Contains(kept, want) {
			t.Fatalf("scoped merge dropped unrelated problem %q; kept=%v", want, kept)
		}
	}
}

func TestSkillsRootNamedNodeModulesCopied(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	src := filepath.Join(home, "node_modules")
	writeTestSkillDir(t, src, "---\nname: node_modules\ndescription: root named node_modules\n---\nbody\n", map[string]string{
		"helper.txt":                     "keep-me",
		"node_modules/nested/ignored.js": "skip-me",
	})

	h, err := hashDir(src)
	if err != nil {
		t.Fatalf("hashDir failed on root named node_modules: %v", err)
	}
	emptyHash, err := hashDir(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if h == emptyHash {
		t.Fatalf("root skill named node_modules must not hash as empty")
	}

	dst := filepath.Join(home, "copied-skill")
	if err := copyDirContents(src, dst); err != nil {
		t.Fatalf("copyDirContents failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, "SKILL.md")); err != nil {
		t.Fatalf("expected SKILL.md copied: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, "helper.txt")); err != nil {
		t.Fatalf("expected helper.txt copied: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, "node_modules", "nested", "ignored.js")); !os.IsNotExist(err) {
		t.Fatalf("nested node_modules must still be ignored, stat err=%v", err)
	}
}

func TestSkillsDigestSkipsCacheOnIncompleteStamp(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	skillDir := filepath.Join(home, "broken-link-skill")
	writeTestSkillDir(t, skillDir, "---\nname: broken-link-skill\n---\nbody\n", nil)

	missingTarget := filepath.Join(skillDir, "target.txt")
	linkPath := filepath.Join(skillDir, "dangling.txt")
	if err := os.Symlink(missingTarget, linkPath); err != nil {
		t.Logf("symlink unavailable on this platform: %v", err)
		return
	}

	mgr := NewManager(libDir, Options{HomeDir: home, DisablePATH: true})
	stamp := computeSkillTreeStamp(resolveSkillDirPath(skillDir))
	if !stamp.incomplete {
		t.Fatalf("expected dangling symlink stamp to be incomplete")
	}
	_ = mgr.skillDirDigestCached(skillDir)
	key := procutil.PathKey(resolveSkillDirPath(skillDir))
	if _, exists := mgr.skillDigestCache.entries[key]; exists {
		t.Fatalf("incomplete stamp must skip cache writes")
	}

	// Recover the target file: stamp becomes complete and reads fresh content.
	if err := os.WriteFile(missingTarget, []byte("recovered"), 0o644); err != nil {
		t.Fatal(err)
	}
	stampAfter := computeSkillTreeStamp(resolveSkillDirPath(skillDir))
	if stampAfter.incomplete {
		t.Fatalf("expected recovered symlink stamp to be complete")
	}
	d := mgr.skillDirDigestCached(skillDir)
	if !d.incomplete {
		t.Fatalf("expected symlink skill digest to stay conservatively incomplete")
	}
}
