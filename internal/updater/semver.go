package updater

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// NormalizeVersionTag trims whitespace and a leading "v"/"V".
func NormalizeVersionTag(v string) string {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "v")
	v = strings.TrimPrefix(v, "V")
	return v
}

// IsReleaseSemver reports whether v looks like a release semver (e.g. v2.0.1 or 2.1.0-rc.1).
func IsReleaseSemver(v string) bool {
	_, ok := parseSemver(v)
	return ok
}

// IsPrereleaseVersion reports whether v is a prerelease semver tag (e.g. v2.1.0-beta.1),
// ignoring local git-describe distance/dirty suffixes.
func IsPrereleaseVersion(v string) bool {
	norm := describeSuffix.ReplaceAllString(NormalizeVersionTag(v), "")
	sv, ok := parseSemver(norm)
	return ok && sv.pre != ""
}

// git describe --tags --always --dirty appends commit distance and hash.
// Compare against the base tag so a local build ahead of a release does
// not look like a prerelease of that same release.
var describeSuffix = regexp.MustCompile(`(-[0-9]+-g[0-9a-f]+(-dirty)?|-dirty)$`)

// IsNewerVersion returns true when latest is strictly newer than current.
// If current is not a semver (e.g. "dev" or a git commit SHA), it returns true
// whenever latest is a valid semver and differs from current.
func IsNewerVersion(current, latest string) bool {
	curNorm := describeSuffix.ReplaceAllString(NormalizeVersionTag(current), "")
	latNorm := NormalizeVersionTag(latest)
	if latNorm == "" || curNorm == latNorm {
		return false
	}
	latSV, latOK := parseSemver(latNorm)
	if !latOK {
		return curNorm != latNorm
	}
	curSV, curOK := parseSemver(curNorm)
	if !curOK {
		return true
	}
	if curSV.major != latSV.major {
		return latSV.major > curSV.major
	}
	if curSV.minor != latSV.minor {
		return latSV.minor > curSV.minor
	}
	if curSV.patch != latSV.patch {
		return latSV.patch > curSV.patch
	}
	// Stable release > prerelease of same x.y.z
	if curSV.pre != "" && latSV.pre == "" {
		return true
	}
	if curSV.pre == "" && latSV.pre != "" {
		return false
	}
	return comparePrerelease(curSV.pre, latSV.pre) < 0
}

// comparePrerelease compares two SemVer 2.0.0 pre-release strings (e.g. "beta.2" vs "beta.10").
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func comparePrerelease(a, b string) int {
	if a == b {
		return 0
	}
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	n := len(pa)
	if len(pb) < n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		if pa[i] == pb[i] {
			continue
		}
		na, aNum := parseNonNegInt(pa[i])
		nb, bNum := parseNonNegInt(pb[i])
		switch {
		case aNum && bNum:
			if na < nb {
				return -1
			}
			return 1
		case aNum && !bNum:
			// SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric.
			return -1
		case !aNum && bNum:
			return 1
		default:
			if pa[i] < pb[i] {
				return -1
			}
			return 1
		}
	}
	if len(pa) < len(pb) {
		return -1
	}
	return 1
}

func parseNonNegInt(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return v, true
}

type semver struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemver(raw string) (semver, bool) {
	s := NormalizeVersionTag(raw)
	if s == "" {
		return semver{}, false
	}
	// Strip build metadata (+...)
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return semver{}, false
	}
	maj, err := strconv.Atoi(parts[0])
	if err != nil {
		return semver{}, false
	}
	min, err := strconv.Atoi(parts[1])
	if err != nil {
		return semver{}, false
	}
	pat := 0
	if len(parts) == 3 {
		pat, err = strconv.Atoi(parts[2])
		if err != nil {
			return semver{}, false
		}
	}
	return semver{major: maj, minor: min, patch: pat, pre: pre}, true
}

// ExtractNumericVersion extracts X.Y.Z from a tag or falls back to "2.0.0".
func ExtractNumericVersion(v string) string {
	sv, ok := parseSemver(v)
	if !ok {
		return "2.0.0"
	}
	return fmt.Sprintf("%d.%d.%d", sv.major, sv.minor, sv.patch)
}
