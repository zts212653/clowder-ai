package updater

import (
	"strconv"
	"strings"
)

const (
	mandatoryRIDLowMax    = 0x1FFF // strictly below Medium (0x2000)
	mandatoryRIDMediumMax = 0x2000 // Medium (0x2000) or lower
)

// hasLowMandatoryLabel reports whether a Windows SDDL string carries a SACL
// Mandatory Label (ML) ACE with an integrity level strictly below Medium (0x2000),
// such as Low (LW / S-1-16-4096) or Untrusted (UN / S-1-16-0).
func hasLowMandatoryLabel(sddl string) bool {
	return hasMandatoryLabelAtMost(sddl, mandatoryRIDLowMax)
}

// hasCappingMandatoryLabel reports whether a Windows SDDL string carries a SACL
// Mandatory Label (ML) ACE at or below Medium (0x2000), which caps process
// integrity below elevated hosts (e.g. High-IL explorer.exe) and breaks UIPI.
func hasCappingMandatoryLabel(sddl string) bool {
	return hasMandatoryLabelAtMost(sddl, mandatoryRIDMediumMax)
}

func hasMandatoryLabelAtMost(sddl string, maxRID uint64) bool {
	sacl := extractSACLSection(sddl)
	if sacl == "" {
		return false
	}
	for i := 0; i < len(sacl); i++ {
		if sacl[i] != '(' {
			continue
		}
		end := strings.IndexByte(sacl[i+1:], ')')
		if end < 0 {
			break
		}
		ace := sacl[i+1 : i+1+end]
		i += end + 1

		fields := strings.Split(ace, ";")
		if len(fields) < 6 || !strings.EqualFold(strings.TrimSpace(fields[0]), "ML") {
			continue
		}
		if rid, ok := mandatoryTrusteeRID(fields[5]); ok && rid <= maxRID {
			return true
		}
	}
	return false
}

func extractSACLSection(sddl string) string {
	start := -1
	depth := 0
	for i := 0; i < len(sddl); i++ {
		switch sddl[i] {
		case '(':
			depth++
			continue
		case ')':
			if depth > 0 {
				depth--
			}
			continue
		}
		if depth != 0 || i+1 >= len(sddl) || sddl[i+1] != ':' {
			continue
		}
		tag := sddl[i]
		if tag >= 'a' && tag <= 'z' {
			tag -= 'a' - 'A'
		}
		if start < 0 {
			if tag == 'S' {
				start = i + 2
				i++
			}
			continue
		}
		if tag == 'O' || tag == 'G' || tag == 'D' || tag == 'S' {
			return sddl[start:i]
		}
	}
	if start >= 0 {
		return sddl[start:]
	}
	return ""
}

func mandatoryTrusteeRID(raw string) (uint64, bool) {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "UN":
		return 0x0000, true
	case "LW":
		return 0x1000, true
	case "ME":
		return 0x2000, true
	case "HI":
		return 0x3000, true
	case "SI":
		return 0x4000, true
	default:
		trustee := strings.ToUpper(strings.TrimSpace(raw))
		if strings.HasPrefix(trustee, "S-1-16-") {
			rid, err := strconv.ParseUint(strings.TrimPrefix(trustee, "S-1-16-"), 10, 32)
			return rid, err == nil
		}
		return 0, false
	}
}
