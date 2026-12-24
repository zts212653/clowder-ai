package migration

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

type ProviderPreview struct {
	Name        string `json:"name"`
	Protocol    string `json:"protocol"`
	Host        string `json:"host,omitempty"`
	ModelsCount int    `json:"modelsCount"`
}

type SourceSummary struct {
	Cats             []CatSummary      `json:"cats,omitempty"`
	Skills           []SkillItem       `json:"skills,omitempty"`
	MCPs             []string          `json:"mcps,omitempty"`
	MCPItems         []MCPItem         `json:"mcpItems,omitempty"`
	Providers        []ProviderPreview `json:"providers,omitempty"`
	SkippedProviders []SkippedProvider `json:"skippedProviders,omitempty"`
	MemoryDBs        []string          `json:"memoryDbs,omitempty"`
	HasCapsule       bool              `json:"hasCapsule,omitempty"`
	ProfileFiles     []CatProfileFile  `json:"profileFiles,omitempty"`
}

type Source struct {
	Root    string         `json:"rootDir"`
	Active  string         `json:"activeDir"`
	Cafe    string         `json:"catCafeDir"`
	Kind    string         `json:"kind"`
	Epoch   int            `json:"epoch"`
	Counts  map[string]int `json:"counts"`
	Files   map[string]any `json:"files,omitempty"`
	Summary SourceSummary  `json:"summary,omitempty"`
}

// SlimSource is the lightweight REST view returned to the web UI, omitting
// large arrays, profile text, and local file inventories.
type SlimSource struct {
	Root   string         `json:"rootDir"`
	Active string         `json:"activeDir"`
	Cafe   string         `json:"catCafeDir"`
	Kind   string         `json:"kind"`
	Epoch  int            `json:"epoch"`
	Counts map[string]int `json:"counts"`
}

// SlimForREST returns a lightweight view suitable for REST responses.
func (s Source) SlimForREST() SlimSource {
	return SlimSource{
		Root:   s.Root,
		Active: s.Active,
		Cafe:   s.Cafe,
		Kind:   s.Kind,
		Epoch:  s.Epoch,
		Counts: s.Counts,
	}
}

func read(path string, v any) error {
	b, e := os.ReadFile(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	if e != nil {
		return e
	}
	return json.Unmarshal(b, v)
}

func exists(p string, dir bool) bool {
	f, e := os.Stat(p)
	return e == nil && ((dir && f.IsDir()) || (!dir && f.Mode().IsRegular()))
}

func resolveUserStateRoot(root string) (string, bool) {
	usDir := filepath.Join(root, "user-state")
	if !exists(usDir, true) {
		return root, true
	}
	if u, e := user.Current(); e == nil && u.Uid != "" {
		current := filepath.Join(usDir, u.Uid, "Clowder AI")
		if exists(current, true) {
			return current, true
		}
	}
	// A restored installation may belong to a previous Windows SID.
	entries, err := os.ReadDir(usDir)
	if err != nil {
		return "", false
	}
	var dirs []os.DirEntry
	for _, entry := range entries {
		if entry.IsDir() {
			dirs = append(dirs, entry)
		}
	}
	if len(dirs) != 1 {
		return "", false
	}
	return filepath.Join(usDir, dirs[0].Name(), "Clowder AI"), true
}

func Detect(path string) []Source {
	return DetectWithOptions(path, DetectOptions{})
}

func DetectWithOptions(path string, opts DetectOptions) []Source {
	j := filepath.Join
	roots := []string{path}
	if path == "" {
		home, _ := os.UserHomeDir()
		roots = []string{
			j(home, "Library", "Application Support", "Clowder AI"),
			j(home, ".config", "Clowder AI"),
			j(home, "clowder-workspace"),
			j(home, ".cat-cafe"),
		}
		if app := os.Getenv("LOCALAPPDATA"); app != "" {
			roots = append([]string{j(app, "Clowder AI")}, roots...)
		}
		roots = append(roots, extraDefaultRoots()...)
	}
	out := []Source{}
	seen := map[string]bool{}
	for _, root := range roots {
		root, e := filepath.Abs(root)
		if e != nil {
			continue
		}
		resolved, ok := resolveUserStateRoot(root)
		if !ok {
			continue
		}
		s, ok := scan(resolved, opts)
		if !ok {
			continue
		}
		key := procutil.PathKey(s.Active)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, s)
	}
	return out
}

func scan(root string, opts DetectOptions) (Source, bool) {
	s, ok := resolveLegacySourcePaths(root)
	if !ok {
		return s, false
	}
	catalog := existingFile(s.Cafe, "cat-catalog.json")
	prefs := existingFile(s.Cafe, "user-preferences.json")
	capFile := existingFile(s.Cafe, "capabilities.json")
	mcpResolvedFile := existingFile(s.Cafe, "mcp-resolved.json")

	catCount, catSummaries, profileFiles := parseCatsWithSource(s, catalog, opts)
	mcps, mcpItems, mcpRec, mcpOpt, mcpSkip := parseClassifiedMCPs(capFile, mcpResolvedFile)
	acc, db, skills, transcripts, nt := discoverLegacySourceAssets(s.Active, s.Cafe)
	skillItems, skillRec, skillOpt, skillSkip := classifySkills(s.Active, skills)
	if catalog == "" && prefs == "" && len(acc)+len(db)+len(skillItems)+len(mcpItems) == 0 && transcripts == "" {
		return s, false
	}

	provs, skippedProvs, _ := InspectProviders(s.Cafe, false)
	provPreviews := buildProviderPreviews(provs)
	hasCapsule := false
	for _, pf := range profileFiles {
		if pf.Kind == "capsule" || pf.Kind == "operator-capsule" {
			hasCapsule = true
			break
		}
	}
	s.Counts = map[string]int{
		"cats":           catCount,
		"providers":      len(provs),
		"memories":       len(db),
		"skills":         skillRec,
		"skillsOptional": skillOpt,
		"skillsSkipped":  skillSkip,
		"mcps":           mcpRec,
		"mcpsOptional":   mcpOpt,
		"mcpsSkipped":    mcpSkip,
		"transcripts":    nt,
	}
	s.Files = map[string]any{
		"catCatalog":      catalog,
		"accounts":        acc,
		"userPreferences": prefs,
		"capabilities":    capFile,
		"mcpResolved":     mcpResolvedFile,
		"memoryDbs":       db,
		"skillsDirs":      skills,
		"transcriptsDir":  transcripts,
	}
	s.Summary = SourceSummary{
		Cats:             catSummaries,
		Skills:           skillItems,
		MCPs:             mcps,
		MCPItems:         mcpItems,
		Providers:        provPreviews,
		SkippedProviders: skippedProvs,
		MemoryDBs:        db,
		HasCapsule:       hasCapsule,
		ProfileFiles:     profileFiles,
	}
	return s, true
}

func resolveLegacySourcePaths(root string) (Source, bool) {
	j := filepath.Join
	s := Source{Root: root, Active: root, Kind: "workspace", Epoch: 1}
	var ptr struct {
		ActiveEpoch        int
		ActiveRelativeRoot string
	}
	pointer := j(root, "storage-epoch.json")
	if exists(pointer, false) {
		if read(pointer, &ptr) != nil || ptr.ActiveEpoch < 1 {
			return s, false
		}
		s.Epoch = ptr.ActiveEpoch
		slot := "epochs/v" + strconv.Itoa(s.Epoch)
		rel := ptr.ActiveRelativeRoot
		if rel == "" {
			rel = "."
			if s.Epoch > 1 {
				rel = slot
			}
		}
		if rel != "." && rel != slot {
			return s, false
		}
		s.Active = j(root, rel)
	}
	a := s.Active
	c := j(a, ".cat-cafe")
	if filepath.Base(a) == ".cat-cafe" {
		c = a
		s.Kind = "global"
	} else if exists(j(a, "project", ".cat-cafe"), true) {
		c = j(a, "project", ".cat-cafe")
		s.Kind = "desktop"
	}
	s.Cafe = c
	return s, true
}

func existingFile(dir, name string) string {
	p := filepath.Join(dir, name)
	if exists(p, false) {
		return p
	}
	return ""
}

func discoverLegacySourceAssets(active, cafe string) (acc, db, skills []string, transcripts string, transcriptCount int) {
	j := filepath.Join
	acc, db, skills = []string{}, []string{}, []string{}
	for _, name := range []string{"accounts.json", "provider-profiles.json"} {
		if p := existingFile(cafe, name); p != "" {
			acc = append(acc, p)
		}
	}
	for _, d := range []string{active, j(active, "global"), j(cafe, "plugin-host", "memory"), cafe} {
		for _, name := range []string{"evidence.sqlite", "event-memory.sqlite", "global_knowledge.sqlite"} {
			p := j(d, name)
			if exists(p, false) && !slices.Contains(db, p) {
				db = append(db, p)
			}
		}
	}
	for _, p := range []string{j(active, "cat-cafe-skills"), j(active, "project", "cat-cafe-skills"), j(cafe, "skills")} {
		if exists(p, true) {
			skills = append(skills, p)
		}
	}
	if p := j(active, "data", "transcripts"); exists(p, true) {
		transcripts = p
		entries, _ := os.ReadDir(p)
		transcriptCount = len(entries)
	}
	return acc, db, skills, transcripts, transcriptCount
}

func buildProviderPreviews(provs []ImportedProvider) []ProviderPreview {
	provPreviews := make([]ProviderPreview, 0, len(provs))
	for _, p := range provs {
		host := ""
		if u, err := url.Parse(strings.TrimSpace(p.BaseURL)); err == nil && u.Scheme != "" && u.Host != "" {
			host = fmt.Sprintf("%s://%s", u.Scheme, u.Host)
		}
		provPreviews = append(provPreviews, ProviderPreview{
			Name:        p.Name,
			Protocol:    p.Protocol,
			Host:        host,
			ModelsCount: len(p.Models),
		})
	}
	return provPreviews
}
