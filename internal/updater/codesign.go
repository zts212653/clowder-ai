package updater

import (
	"fmt"
	"strings"
)

const (
	// MacCodesignIdentityEnv overrides the macOS codesigning identity used when
	// assembling or installing Clowder AI.app and the standalone clowder CLI.
	// Set to "-" to force ad-hoc signing even when a local certificate exists.
	MacCodesignIdentityEnv = "CLOWDER_CODESIGN_IDENTITY"

	// DefaultMacCodesignIdentity is the conventional self-signed code signing
	// certificate name auto-discovered from the macOS login keychain so local
	// updates keep a stable Designated Requirement and preserve TCC permissions.
	DefaultMacCodesignIdentity = "Clowder AI Local"

	// MacCLIBundleIdentifier is the stable code signing identifier embedded in
	// the macOS clowder CLI binary so TCC attribution survives across upgrades.
	MacCLIBundleIdentifier = "com.clowder-ai.cli"
)

// MacCodesignIdentity describes the resolved macOS codesign identity.
type MacCodesignIdentity struct {
	Value    string // 40-char SHA-1 fingerprint, identity name, or "-"
	Display  string // human-readable summary for logs
	Explicit bool   // true when configured explicitly via CLOWDER_CODESIGN_IDENTITY
}

// IsAdHoc reports whether the resolved identity falls back to ad-hoc ("-").
func (id MacCodesignIdentity) IsAdHoc() bool {
	return strings.TrimSpace(id.Value) == "" || strings.TrimSpace(id.Value) == "-"
}

type codesignIdentityEntry struct {
	Hash   string
	Name   string
	Status string
}

// parseSecurityFindIdentityOutput parses output from
// `security find-identity -p codesigning` (with or without -v).
// When both "Matching identities" and "Valid identities only" sections are
// present, only the first section is scanned so valid identities are not
// duplicated while self-signed (CSSMERR_TP_NOT_TRUSTED) identities are kept.
func parseSecurityFindIdentityOutput(raw string) []codesignIdentityEntry {
	var out []codesignIdentityEntry
	seenMatchingSection := false
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "Matching identities") {
			seenMatchingSection = true
			continue
		}
		if seenMatchingSection && strings.HasPrefix(trimmed, "Valid identities only") {
			break
		}
		entry, ok := parseSecurityFindIdentityLine(trimmed)
		if ok {
			out = append(out, entry)
		}
	}
	return out
}

func parseSecurityFindIdentityLine(line string) (codesignIdentityEntry, bool) {
	// Expected format:
	//   1) 1A905929CDB9168FAA6F57A9BB6097870D7D1144 "Clowder AI Local" (CSSMERR_TP_NOT_TRUSTED)
	//   1) 1A905929CDB9168FAA6F57A9BB6097870D7D1144 "Clowder AI Local"
	parenIdx := strings.Index(line, ")")
	if parenIdx <= 0 {
		return codesignIdentityEntry{}, false
	}
	for _, r := range line[:parenIdx] {
		if r < '0' || r > '9' {
			return codesignIdentityEntry{}, false
		}
	}
	rest := strings.TrimSpace(line[parenIdx+1:])
	spaceIdx := strings.IndexByte(rest, ' ')
	if spaceIdx != 40 {
		return codesignIdentityEntry{}, false
	}
	hash := rest[:40]
	if !isHexString(hash) {
		return codesignIdentityEntry{}, false
	}
	rest = strings.TrimSpace(rest[41:])
	if !strings.HasPrefix(rest, `"`) {
		return codesignIdentityEntry{}, false
	}
	endQuote := strings.IndexByte(rest[1:], '"')
	if endQuote < 0 {
		return codesignIdentityEntry{}, false
	}
	name := rest[1 : 1+endQuote]
	tail := strings.TrimSpace(rest[2+endQuote:])
	status := ""
	if strings.HasPrefix(tail, "(") && strings.HasSuffix(tail, ")") {
		status = strings.TrimSpace(tail[1 : len(tail)-1])
	}
	return codesignIdentityEntry{
		Hash:   strings.ToUpper(hash),
		Name:   name,
		Status: status,
	}, true
}

func isHexString(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isUsableCodesignEntry(e codesignIdentityEntry) bool {
	if e.Hash == "" {
		return false
	}
	st := strings.ToUpper(strings.TrimSpace(e.Status))
	if st == "" {
		return true
	}
	if strings.Contains(st, "EXPIRED") || strings.Contains(st, "REVOKED") || strings.Contains(st, "NOT_VALID_YET") {
		return false
	}
	return st == "CSSMERR_TP_NOT_TRUSTED"
}

func selectCodesignIdentityFromEntries(entries []codesignIdentityEntry, want string) (codesignIdentityEntry, bool) {
	want = strings.TrimSpace(want)
	if want == "" {
		return codesignIdentityEntry{}, false
	}
	var fallback codesignIdentityEntry
	hasFallback := false
	for _, e := range entries {
		if !isUsableCodesignEntry(e) {
			continue
		}
		if e.Name != want && !strings.EqualFold(e.Hash, want) {
			continue
		}
		if strings.TrimSpace(e.Status) == "" {
			return e, true
		}
		if !hasFallback {
			fallback = e
			hasFallback = true
		}
	}
	return fallback, hasFallback
}

func formatCodesignDisplay(e codesignIdentityEntry) string {
	short := e.Hash
	if len(short) > 8 {
		short = short[:8]
	}
	if strings.TrimSpace(e.Name) != "" {
		return fmt.Sprintf("%s (%s)", e.Name, short)
	}
	return short
}

func resolveMacCodesignIdentityFrom(envVal string, lookup func() []codesignIdentityEntry) MacCodesignIdentity {
	trimmed := strings.TrimSpace(envVal)
	if trimmed != "" {
		if trimmed == "-" {
			return MacCodesignIdentity{Value: "-", Display: "ad-hoc (-)", Explicit: true}
		}
		if lookup != nil {
			if e, ok := selectCodesignIdentityFromEntries(lookup(), trimmed); ok {
				return MacCodesignIdentity{
					Value:    e.Hash,
					Display:  formatCodesignDisplay(e),
					Explicit: true,
				}
			}
		}
		return MacCodesignIdentity{Value: trimmed, Display: trimmed, Explicit: true}
	}
	if lookup != nil {
		if e, ok := selectCodesignIdentityFromEntries(lookup(), DefaultMacCodesignIdentity); ok {
			return MacCodesignIdentity{
				Value:    e.Hash,
				Display:  formatCodesignDisplay(e),
				Explicit: false,
			}
		}
	}
	return MacCodesignIdentity{Value: "-", Display: "ad-hoc (-)", Explicit: false}
}

// isAdHocCodesignOutput reports whether `codesign -dvv` output describes an
// unsigned or ad-hoc signed Mach-O/bundle without an official TeamIdentifier.
func isAdHocCodesignOutput(raw string) bool {
	if strings.Contains(raw, "code object is not signed at all") {
		return true
	}
	hasTeam := false
	isAdHoc := false
	for _, line := range strings.Split(raw, "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "TeamIdentifier=") {
			val := strings.TrimSpace(strings.TrimPrefix(t, "TeamIdentifier="))
			if val != "" && !strings.EqualFold(val, "not set") {
				hasTeam = true
			}
		}
		if t == "Signature=adhoc" {
			isAdHoc = true
		}
		if strings.HasPrefix(t, "CodeDirectory ") && strings.Contains(t, "adhoc") {
			isAdHoc = true
		}
	}
	if hasTeam {
		return false
	}
	return isAdHoc
}
