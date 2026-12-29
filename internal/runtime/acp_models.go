package runtime

import (
	"encoding/json"
	"strings"
)

var acpModelEffortSuffixes = []string{
	"-persistent", "-minimal", "-medium", "-xhigh", "-ultra", "-high", "-none", "-low", "-max", "-off",
}

func matchACPModelID(ids []string, requested string) (string, bool) {
	req := strings.TrimSpace(requested)
	if req == "" || len(ids) == 0 {
		return requested, false
	}
	var ciMatches, slugMatches []string
	reqSlug := normalizeACPModelSlug(req)
	reqHasSlash := strings.Contains(req, "/")
	reqSuffix := "/" + strings.ToLower(req)
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if id == req {
			return id, true
		}
		if strings.EqualFold(id, req) {
			ciMatches = append(ciMatches, id)
			continue
		}
		if strings.HasPrefix(id, "[") || reqSlug == "" {
			continue
		}
		if normalizeACPModelSlug(id) == reqSlug && (!reqHasSlash || !strings.Contains(id, "/") || strings.HasSuffix(strings.ToLower(id), reqSuffix)) {
			slugMatches = append(slugMatches, id)
		}
	}
	if len(ciMatches) == 1 {
		return ciMatches[0], true
	}
	if len(slugMatches) == 1 {
		return slugMatches[0], true
	}
	return requested, false
}

func resolveACPFlatModelID(available []acpFlatModel, requested string) string {
	ids := make([]string, 0, len(available))
	for _, m := range available {
		if id := firstNonEmptyStr(m.ModelID, m.ID); id != "" {
			ids = append(ids, id)
		}
	}
	matched, _ := matchACPModelID(ids, requested)
	return matched
}

func resolveACPModelOption(opt *acpConfigOption, requested string) (model string, inferredEffort string) {
	choices := opt.flatChoices()
	if len(choices) == 0 {
		return requested, ""
	}
	ids := make([]string, 0, len(choices))
	for _, o := range choices {
		if o.Value == requested {
			return requested, ""
		}
		ids = append(ids, o.Value)
	}
	// Support matching bare model IDs (or "provider/model") against JSON-tuple
	// ACP model values such as DeepSeek DSH's `["deepseek-official","deepseek-v4-flash"]`
	// when the match is unambiguous.
	var tupleMatches []string
	for _, o := range choices {
		var pair []string
		if json.Unmarshal([]byte(o.Value), &pair) == nil && len(pair) == 2 {
			if pair[1] == requested || pair[0]+"/"+pair[1] == requested {
				tupleMatches = append(tupleMatches, o.Value)
			}
		}
	}
	if len(tupleMatches) == 1 {
		return tupleMatches[0], ""
	}
	if matched, ok := matchACPModelID(ids, requested); ok {
		return matched, ""
	}
	// Legacy Antigravity model IDs combined model + effort (e.g. "gemini-4-hydrogen-high").
	// When the ACP catalog exposes base models + separate thought_level, split cleanly.
	for _, suffix := range []string{"xhigh", "high", "medium", "low", "minimal", "none", "max"} {
		dash := "-" + suffix
		if strings.HasSuffix(requested, dash) {
			base := strings.TrimSuffix(requested, dash)
			for _, o := range choices {
				if o.Value == base {
					return base, suffix
				}
			}
		}
	}
	return requested, ""
}

func normalizeACPModelSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

func stripACPModelDateSuffix(slug string) (string, bool) {
	if len(slug) > 9 && slug[len(slug)-9] == '-' {
		tail := slug[len(slug)-8:]
		if tail[0] == '2' && tail[1] == '0' {
			allDigits := true
			for i := 2; i < 8; i++ {
				if tail[i] < '0' || tail[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				return slug[:len(slug)-9], true
			}
		}
	}
	return slug, false
}

func stripACPModelEffortSuffix(slug string) (string, bool) {
	for _, suffix := range acpModelEffortSuffixes {
		if len(slug) > len(suffix) && strings.HasSuffix(slug, suffix) {
			return slug[:len(slug)-len(suffix)], true
		}
	}
	return slug, false
}

// acpResponseModelMatchesRequested reports whether a backend-returned response model
// represents the same underlying model as the requested model ID.
// Tolerates provider prefixes, `-YYYYMMDD` date snapshot suffixes, and an effort suffix
// present on one side only (e.g. requested `gemini-4-neon-high` vs response `gemini-4-neon`),
// while still treating canary/variant suffixes (e.g. `gemini-4-neon-r`, `gemini-4-neon-d`,
// `gemini-4-hydrogen-tiered-high`) and effort mismatches as distinct models.
func acpResponseModelMatchesRequested(requested, actual string) bool {
	reqSlug := normalizeACPModelSlug(requested)
	actSlug := normalizeACPModelSlug(actual)
	if reqSlug == "" || actSlug == "" {
		return true
	}
	if reqSlug == actSlug {
		return true
	}
	reqNoDate, reqHasDate := stripACPModelDateSuffix(reqSlug)
	actNoDate, actHasDate := stripACPModelDateSuffix(actSlug)
	if (reqHasDate || actHasDate) && reqNoDate == actNoDate {
		return true
	}
	reqNoEffort, reqHasEffort := stripACPModelEffortSuffix(reqNoDate)
	actNoEffort, actHasEffort := stripACPModelEffortSuffix(actNoDate)
	if reqHasEffort != actHasEffort && reqNoEffort == actNoEffort {
		return true
	}
	return false
}
