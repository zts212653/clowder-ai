package library

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

var (
	skillNameSanitizeRe     = regexp.MustCompile(`[^a-z0-9._-]+`)
	skillGitHubCodeloadBase = "https://codeload.github.com"
)

type stagedSkillCandidate struct {
	Name        string
	Description string
	Source      string
	Subpath     string
	SrcDir      string
}

type rejectedSkillCandidate struct {
	RawName    string
	Sanitized  string
	NameSource string
	Subpath    string
}

// prepareSkillImport fetches/scans the source outside m.mu and returns discovered skills.
func (m *Manager) prepareSkillImport(ctx context.Context, source string) ([]stagedSkillCandidate, func(), error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return nil, nil, errors.New("skill source is required")
	}

	scanRoot, resolvedSource, cleanup, err := m.resolveSkillImportRoot(ctx, source)
	if err != nil {
		return nil, nil, err
	}

	foundDirs := discoverSkillDirs(scanRoot)
	if len(foundDirs) == 0 {
		if cleanup != nil {
			cleanup()
		}
		return nil, nil, fmt.Errorf("no SKILL.md found in %s", source)
	}
	sort.Strings(foundDirs)

	var candidates []stagedSkillCandidate
	var rejected []rejectedSkillCandidate
	for _, dir := range foundDirs {
		metaName, desc, _ := readSkillMeta(dir)
		rawName := filepath.Base(dir)
		nameSource := "directory name"
		if dir == scanRoot && metaName != "" {
			rawName = metaName
			nameSource = `SKILL.md "name"`
		}
		rel, _ := filepath.Rel(scanRoot, dir)
		if rel == "." {
			rel = ""
		}
		skillName := sanitizeSkillName(rawName)
		if err := validateSkillName(skillName); err != nil {
			rejected = append(rejected, rejectedSkillCandidate{
				RawName:    rawName,
				Sanitized:  skillName,
				NameSource: nameSource,
				Subpath:    rel,
			})
			continue
		}
		candidates = append(candidates, stagedSkillCandidate{
			Name:        skillName,
			Description: desc,
			Source:      resolvedSource,
			Subpath:     rel,
			SrcDir:      dir,
		})
	}
	if len(candidates) == 0 {
		if cleanup != nil {
			cleanup()
		}
		return nil, nil, formatRejectedSkillCandidatesError(source, rejected)
	}
	return candidates, cleanup, nil
}

func formatRejectedSkillCandidatesError(source string, rejected []rejectedSkillCandidate) error {
	if len(rejected) == 0 {
		return fmt.Errorf("no valid skills could be imported from %s", source)
	}
	if len(rejected) == 1 {
		r := rejected[0]
		loc := r.NameSource
		if r.Subpath != "" {
			loc = fmt.Sprintf("%s at %q", r.NameSource, filepath.ToSlash(r.Subpath))
		}
		if r.Sanitized == "" {
			return fmt.Errorf("invalid skill name %q (from %s): contains no valid ASCII characters; skill names %s", r.RawName, loc, skillNameRuleHint)
		}
		if r.Sanitized != r.RawName {
			return fmt.Errorf("invalid skill name %q (from %s, sanitized to %q): skill names %s", r.RawName, loc, r.Sanitized, skillNameRuleHint)
		}
		return fmt.Errorf("invalid skill name %q (from %s): skill names %s", r.RawName, loc, skillNameRuleHint)
	}

	const maxDetails = 5
	shown := rejected
	extra := 0
	if len(shown) > maxDetails {
		extra = len(shown) - maxDetails
		shown = shown[:maxDetails]
	}
	parts := make([]string, 0, len(shown))
	for _, r := range shown {
		if r.Subpath != "" {
			parts = append(parts, fmt.Sprintf("%s %q (%s)", r.NameSource, r.RawName, filepath.ToSlash(r.Subpath)))
		} else {
			parts = append(parts, fmt.Sprintf("%s %q", r.NameSource, r.RawName))
		}
	}
	detail := strings.Join(parts, "; ")
	if extra > 0 {
		detail += fmt.Sprintf("; and %d more", extra)
	}
	return fmt.Errorf("no valid skills could be imported from %s: all %d discovered skill(s) have invalid names (%s); skill names %s", source, len(rejected), detail, skillNameRuleHint)
}

func (m *Manager) resolveSkillImportRoot(ctx context.Context, source string) (scanRoot, resolvedSource string, cleanup func(), err error) {
	if procutil.IsUNCOrDevicePath(source) {
		return "", "", nil, fmt.Errorf("UNC, device, and remote file:// paths are not supported: %s", source)
	}
	expanded := expandHome(source, m.homeDir)
	if procutil.IsUNCOrDevicePath(expanded) {
		return "", "", nil, fmt.Errorf("UNC, device, and remote file:// paths are not supported: %s", source)
	}
	if fi, err := libraryPathStat(expanded); err == nil && fi.IsDir() {
		return expanded, expanded, nil, nil
	}
	gitURL := normalizeGitSource(source)
	if gitURL == "" {
		return "", "", nil, fmt.Errorf("source %q not found locally and not a valid git/GitHub repo", source)
	}
	tmpDir, err := os.MkdirTemp("", "clowder-skill-import-*")
	if err != nil {
		return "", "", nil, err
	}
	if err := fetchSkillRepo(ctx, gitURL, tmpDir); err != nil {
		_ = procutil.RemoveAll(tmpDir)
		return "", "", nil, err
	}
	return tmpDir, gitURL, func() { _ = procutil.RemoveAll(tmpDir) }, nil
}

func discoverSkillDirs(scanRoot string) []string {
	if strings.TrimSpace(scanRoot) == "" || procutil.IsUNCOrDevicePath(scanRoot) {
		return nil
	}
	if _, err := os.Stat(filepath.Join(scanRoot, "SKILL.md")); err == nil {
		return []string{scanRoot}
	}
	var foundDirs []string
	_ = filepath.WalkDir(scanRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			base := d.Name()
			if base == ".git" || base == "node_modules" || strings.HasPrefix(base, ".") && p != scanRoot {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() == "SKILL.md" {
			foundDirs = append(foundDirs, filepath.Dir(p))
		}
		return nil
	})
	return foundDirs
}

func parseGitHubRepoURL(raw string) (owner, repo string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.User != nil {
		return "", "", false
	}
	if !strings.EqualFold(u.Scheme, "https") && !strings.EqualFold(u.Scheme, "http") {
		return "", "", false
	}
	if !strings.EqualFold(u.Host, "github.com") {
		return "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) != 2 {
		return "", "", false
	}
	owner = strings.TrimSpace(parts[0])
	repo = strings.TrimSuffix(strings.TrimSpace(parts[1]), ".git")
	if owner == "" || repo == "" || strings.Contains(owner, "..") || strings.Contains(repo, "..") {
		return "", "", false
	}
	return owner, repo, true
}

func fetchSkillRepo(ctx context.Context, gitURL, destDir string) error {
	if owner, repo, ok := parseGitHubRepoURL(gitURL); ok {
		httpErr := downloadGitHubTarballForSkill(ctx, owner, repo, destDir)
		if httpErr == nil {
			return nil
		}
		_ = procutil.RemoveAll(destDir)
		_ = os.MkdirAll(destDir, 0o755)
		if _, lookErr := exec.LookPath("git"); lookErr != nil {
			return fmt.Errorf("download %s: %w (git not installed for fallback)", gitURL, httpErr)
		}
		if gitErr := gitCloneSkillRepo(ctx, gitURL, destDir); gitErr != nil {
			return fmt.Errorf("download %s failed (http: %v; git fallback: %v)", gitURL, httpErr, gitErr)
		}
		return nil
	}
	return gitCloneSkillRepo(ctx, gitURL, destDir)
}

func newSkillGitCloneCmd(ctx context.Context, gitURL, destDir string) *exec.Cmd {
	cmd := procutil.CommandContextTree(ctx, "git", procutil.NonInteractiveGitArgs("clone", "--depth", "1", gitURL, destDir)...)
	env := os.Environ()
	if strings.HasPrefix(strings.ToLower(gitURL), "http://") || strings.HasPrefix(strings.ToLower(gitURL), "https://") {
		env = netproxy.ApplyProxyEnv(env, gitURL)
	}
	cmd.Env = procutil.WithNonInteractiveGitEnv(env)
	return cmd
}

func gitCloneSkillRepo(ctx context.Context, gitURL, destDir string) error {
	cloneCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := newSkillGitCloneCmd(cloneCtx, gitURL, destDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git clone %s: %v (%s)", gitURL, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func downloadGitHubTarballForSkill(ctx context.Context, owner, repo, destDir string) error {
	tctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	tarURL := strings.TrimRight(skillGitHubCodeloadBase, "/") + "/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/tar.gz/HEAD"
	client := netproxy.NewHTTPClient(60 * time.Second)
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, tarURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	gr, err := gzip.NewReader(io.LimitReader(resp.Body, 64*1024*1024))
	if err != nil {
		return err
	}
	defer gr.Close()
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gr)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		target := filepath.Join(absDest, filepath.FromSlash(hdr.Name))
		if !procutil.HasPathPrefix(target, absDest) {
			return fmt.Errorf("tar path escapes destination: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode)&0o755|0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, 32*1024*1024))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
	}
	entries, err := os.ReadDir(absDest)
	if err == nil && len(entries) == 1 && entries[0].IsDir() {
		inner := filepath.Join(absDest, entries[0].Name())
		tmpInner := filepath.Join(absDest, fmt.Sprintf(".clowder-unwrap-%d", time.Now().UnixNano()))
		if procutil.RenameWithRetry(inner, tmpInner) == nil {
			inner = tmpInner
		}
		subEntries, _ := os.ReadDir(inner)
		for _, se := range subEntries {
			_ = procutil.RenameWithRetry(filepath.Join(inner, se.Name()), filepath.Join(absDest, se.Name()))
		}
		_ = procutil.RemoveAll(inner)
	}
	return nil
}

func normalizeGitSource(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "git@") || strings.HasPrefix(s, "ssh://") {
		return s
	}
	if strings.HasPrefix(s, "github:") {
		s = strings.TrimPrefix(s, "github:")
	}
	// owner/repo shorthand
	if regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`).MatchString(s) {
		return "https://github.com/" + s + ".git"
	}
	return ""
}

func sanitizeSkillName(s string) string {
	s = strings.TrimSpace(strings.ToLower(s))
	s = skillNameSanitizeRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-.")
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

func expandHome(p, homeDir string) string {
	if p == "~" {
		return homeDir
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(homeDir, p[2:])
	}
	return p
}
