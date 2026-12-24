package engine

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

const (
	maxReferencedExtraDirs     = 16
	maxReferencedInlineImages  = 4
	maxReferencedInlineImgSize = 4 * 1024 * 1024 // 4 MB, aligned with Claude inline image cap
)

var (
	reFencedCodeBlock = regexp.MustCompile("(?s)```.*?```")
	reInlineBacktick  = regexp.MustCompile("`([^`\r\n]{2,512})`")
	reRefLineRange    = regexp.MustCompile(`:(\d+)-(\d+)$`)
	reRefLineCol      = regexp.MustCompile(`:(\d+):(\d+)$`)
	reRefLineOnly     = regexp.MustCompile(`:(\d+)$`)
	reRefHashLines    = regexp.MustCompile(`(?i)#L?(\d+)(?:-L?(\d+))?$`)
	reWinDrivePrefix  = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
)

func referencedImageMIME(ext string) string {
	switch strings.ToLower(ext) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	default:
		return ""
	}
}

// extractReferencedLocalPaths inspects backtick-wrapped local paths in a user message
// (outside fenced code blocks) and returns:
//   - extraDirs: parent directories (or the directory itself) outside cwd/existingDirs so
//     sandboxed CLIs receive `--add-dir` read access automatically;
//   - extraImages: existing small raster images referenced by path so multimodal CLIs can
//     view them directly without duplicating the file into `.attachments/`.
func extractReferencedLocalPaths(
	content string,
	cwd string,
	existingDirs []string,
	existingAtts []runtime.Attachment,
) (extraDirs []string, extraImages []runtime.Attachment) {
	if strings.TrimSpace(content) == "" || !strings.Contains(content, "`") {
		return nil, nil
	}

	stripped := reFencedCodeBlock.ReplaceAllString(content, "")
	matches := reInlineBacktick.FindAllStringSubmatch(stripped, -1)
	if len(matches) == 0 {
		return nil, nil
	}

	coveredRoots := make([]string, 0, 1+len(existingDirs))
	if strings.TrimSpace(cwd) != "" {
		coveredRoots = append(coveredRoots, filepath.Clean(cwd))
	}
	for _, d := range existingDirs {
		if strings.TrimSpace(d) != "" {
			coveredRoots = append(coveredRoots, filepath.Clean(d))
		}
	}

	seenDirs := make(map[string]bool)
	seenImgs := make(map[string]bool)
	for _, att := range existingAtts {
		if strings.TrimSpace(att.Path) != "" {
			seenImgs[procutil.PathKey(filepath.Clean(att.Path))] = true
		}
	}

	isCoveredByExisting := func(dir string) bool {
		for _, root := range coveredRoots {
			if procutil.SamePath(dir, root) || procutil.HasPathPrefix(dir, root) {
				return true
			}
		}
		return false
	}

	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		resolved, ok := resolveExplicitExistingLocalPath(m[1])
		if !ok {
			continue
		}
		info, err := os.Stat(resolved)
		if err != nil {
			continue
		}

		dir := resolved
		if !info.IsDir() {
			dir = filepath.Dir(resolved)
		}
		dirKey := procutil.PathKey(dir)
		if len(extraDirs) < maxReferencedExtraDirs && !seenDirs[dirKey] && !isCoveredByExisting(dir) {
			seenDirs[dirKey] = true
			extraDirs = append(extraDirs, dir)
		}

		if !info.IsDir() && info.Size() > 0 && info.Size() <= maxReferencedInlineImgSize && len(extraImages) < maxReferencedInlineImages {
			if mime := referencedImageMIME(filepath.Ext(resolved)); mime != "" {
				imgKey := procutil.PathKey(resolved)
				if !seenImgs[imgKey] {
					seenImgs[imgKey] = true
					extraImages = append(extraImages, runtime.Attachment{
						Name:     filepath.Base(resolved),
						MimeType: mime,
						Size:     info.Size(),
						Path:     resolved,
						IsImage:  true,
					})
				}
			}
		}
	}
	return extraDirs, extraImages
}

func resolveExplicitExistingLocalPath(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsRune(s, 0) || procutil.IsUNCOrDevicePath(s) {
		return "", false
	}

	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		localPath, _, ok := procutil.ParseLocalFileURI(s)
		if !ok {
			return "", false
		}
		s = localPath
	} else {
		if loc := reRefHashLines.FindStringIndex(s); loc != nil {
			s = s[:loc[0]]
		}
	}

	// Strip trailing :start-end, :line:col, or :line without breaking Windows drive letters (C:\...).
	if loc := reRefLineRange.FindStringIndex(s); loc != nil && loc[0] > 1 {
		s = s[:loc[0]]
	} else if loc := reRefLineCol.FindStringIndex(s); loc != nil && loc[0] > 1 {
		s = s[:loc[0]]
	} else if loc := reRefLineOnly.FindStringIndex(s); loc != nil && loc[0] > 1 {
		s = s[:loc[0]]
	}

	if strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", false
		}
		s = filepath.Join(home, s[2:])
	}

	if !filepath.IsAbs(s) || procutil.IsUNCOrDevicePath(s) {
		return "", false
	}
	clean := filepath.Clean(s)
	if procutil.IsUNCOrDevicePath(clean) {
		return "", false
	}
	// Avoid treating root "/" or bare drive root as an implicit grant.
	if clean == "/" || clean == `\` || (len(clean) <= 3 && reWinDrivePrefix.MatchString(clean)) {
		return "", false
	}
	return clean, true
}
