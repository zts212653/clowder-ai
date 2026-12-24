package library

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func sameCanonicalProjectPath(a, b string) bool {
	ka := procutil.CanonicalPathKey(a)
	kb := procutil.CanonicalPathKey(b)
	return ka != "" && ka == kb
}

func dedupeProjects(projects []*Project) []*Project {
	return dedupeProjectsWithKey(projects, procutil.CanonicalPathKey)
}

func dedupeProjectsWithKey(projects []*Project, keyFn func(string) string) []*Project {
	if len(projects) == 0 {
		return []*Project{}
	}
	merged := make([]*Project, 0, len(projects))
	byKey := make(map[string]*Project, len(projects))
	for _, p := range projects {
		if p == nil {
			continue
		}
		key := keyFn(p.Dir)
		if key == "" {
			merged = append(merged, p)
			continue
		}
		if existing, ok := byKey[key]; ok {
			mergeDuplicateProject(existing, p, keyFn)
			continue
		}
		byKey[key] = p
		merged = append(merged, p)
	}
	return merged
}

func mergeDuplicateProject(dst, dup *Project, keyFn func(string) string) {
	dst.Copy = dst.Copy || dup.Copy

	dstInstr := strings.TrimSpace(dst.Instr)
	dupInstr := strings.TrimSpace(dup.Instr)
	switch {
	case dstInstr == "" && dupInstr != "":
		dst.Instr = dup.Instr
	case dstInstr != "" && dupInstr != "" && dstInstr != dupInstr:
		dst.Instr = strings.TrimRight(dst.Instr, "\n") + "\n\n" + strings.TrimLeft(dup.Instr, "\n")
	}

	if len(dst.InstrAgents) > 0 || len(dup.InstrAgents) > 0 {
		dst.InstrAgents = uniqueSortedStrings(append(dst.InstrAgents, dup.InstrAgents...))
	}

	if len(dup.InstrFiles) > 0 {
		idxByKey := make(map[string]int, len(dst.InstrFiles))
		for i, f := range dst.InstrFiles {
			k := keyFn(f.Rel)
			if k == "" {
				k = f.Rel
			}
			idxByKey[k] = i
		}
		for _, f := range dup.InstrFiles {
			k := keyFn(f.Rel)
			if k == "" {
				k = f.Rel
			}
			if i, ok := idxByKey[k]; ok {
				dst.InstrFiles[i].Created = dst.InstrFiles[i].Created || f.Created
				if dst.InstrFiles[i].LastHash == "" {
					dst.InstrFiles[i].LastHash = f.LastHash
				}
			} else {
				idxByKey[k] = len(dst.InstrFiles)
				dst.InstrFiles = append(dst.InstrFiles, f)
			}
		}
	}

	dst.Skills = mergeStringSliceMap(dst.Skills, dup.Skills)
	dst.Servers = mergeStringSliceMap(dst.Servers, dup.Servers)
	dst.WroteMCP = mergeStringSliceMap(dst.WroteMCP, dup.WroteMCP)

	if len(dst.Placed) > 0 || len(dup.Placed) > 0 {
		dst.Placed = uniqueSortedStrings(append(dst.Placed, dup.Placed...))
	}
	if len(dst.MadeDirs) > 0 || len(dup.MadeDirs) > 0 {
		dst.MadeDirs = uniqueSortedStrings(append(dst.MadeDirs, dup.MadeDirs...))
	}
	if len(dst.MadeFiles) > 0 || len(dup.MadeFiles) > 0 {
		dst.MadeFiles = uniqueSortedStrings(append(dst.MadeFiles, dup.MadeFiles...))
	}
}

func mergeStringSliceMap(dst, src map[string][]string) map[string][]string {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string][]string, len(src))
	}
	for k, v := range src {
		dst[k] = uniqueSortedStrings(append(dst[k], v...))
	}
	return dst
}
