package migration

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	profileSummaryMaxRunes     = 40
	profileStrengthsMaxRunes   = 160
	profileCautionsMaxRunes    = 160
	profilePersonalityMaxRunes = 120
	profileExcerptMaxRunes     = 400
)

type DetectOptions struct {
	IncludeProfiles bool
}

type CatProfileSlots struct {
	Summary     string   `json:"summary,omitempty"`
	Strengths   string   `json:"strengths,omitempty"`
	Cautions    string   `json:"cautions,omitempty"`
	Personality string   `json:"personality,omitempty"`
	Moments     string   `json:"moments,omitempty"`
	Truncated   []string `json:"truncated,omitempty"`
}

type CatProfileFile struct {
	Kind    string `json:"kind"`
	Owner   string `json:"owner,omitempty"`
	Path    string `json:"path,omitempty"`
	Size    int64  `json:"size"`
	Excerpt string `json:"excerpt,omitempty"`
}

type CatSummary struct {
	ID              string           `json:"id,omitempty"`
	BreedID         string           `json:"breedId,omitempty"`
	VariantID       string           `json:"variantId,omitempty"`
	CatID           string           `json:"catId,omitempty"`
	RelationshipKey string           `json:"relationshipKey,omitempty"`
	Name            string           `json:"name,omitempty"`
	DisplayName     string           `json:"displayName,omitempty"`
	Nickname        string           `json:"nickname,omitempty"`
	NicknameCleared bool             `json:"nicknameCleared,omitempty"`
	ClientID        string           `json:"clientId,omitempty"`
	Model           string           `json:"model,omitempty"`
	Color           string           `json:"color,omitempty"`
	Role            string           `json:"role,omitempty"`
	Evaluation      string           `json:"evaluation,omitempty"`
	Avatar          string           `json:"avatar,omitempty"`
	AvatarStatus    string           `json:"avatarStatus,omitempty"`
	AvatarRaw       string           `json:"-"`
	AvatarHint      string           `json:"avatarHint,omitempty"`
	Profile         *CatProfileSlots `json:"profile,omitempty"`
	ProfileFiles    []CatProfileFile `json:"profileFiles,omitempty"`
}

type rawCatalog struct {
	MemberInitialization      string                     `json:"memberInitialization"`
	TemplateVariantTombstones map[string]json.RawMessage `json:"templateVariantTombstones"`
	Breeds                    []rawBreed                 `json:"breeds"`
	Roster                    rawRoster                  `json:"roster"`
}

type rawBreed struct {
	ID               string          `json:"id"`
	CatID            string          `json:"catId"`
	RelationshipKey  string          `json:"relationshipKey"`
	DefaultVariantID string          `json:"defaultVariantId"`
	Name             string          `json:"name"`
	DisplayName      string          `json:"displayName"`
	Nickname         json.RawMessage `json:"nickname"`
	Avatar           string          `json:"avatar"`
	Color            json.RawMessage `json:"color"`
	MentionPatterns  []string        `json:"mentionPatterns"`
	RoleDescription  string          `json:"roleDescription"`
	Personality      string          `json:"personality"`
	Strengths        []string        `json:"strengths"`
	TeamStrengths    string          `json:"teamStrengths"`
	Caution          json.RawMessage `json:"caution"`
	Restrictions     json.RawMessage `json:"restrictions"`
	Variants         []rawVariant    `json:"variants"`
}

type rawVariant struct {
	ID              string          `json:"id"`
	CatID           string          `json:"catId"`
	RelationshipKey string          `json:"relationshipKey"`
	VariantLabel    string          `json:"variantLabel"`
	Name            string          `json:"name"`
	DisplayName     string          `json:"displayName"`
	Nickname        json.RawMessage `json:"nickname"`
	Avatar          string          `json:"avatar"`
	Color           json.RawMessage `json:"color"`
	MentionPatterns []string        `json:"mentionPatterns"`
	ClientID        string          `json:"clientId"`
	DefaultModel    string          `json:"defaultModel"`
	Model           string          `json:"model"`
	RoleDescription string          `json:"roleDescription"`
	Personality     string          `json:"personality"`
	Strengths       []string        `json:"strengths"`
	TeamStrengths   string          `json:"teamStrengths"`
	Caution         json.RawMessage `json:"caution"`
	Restrictions    json.RawMessage `json:"restrictions"`
}

type rawRoster map[string]struct {
	Family     string `json:"family"`
	Evaluation string `json:"evaluation"`
}

type optString struct {
	set   bool
	isNil bool
	val   string
}

func parseOptString(raw json.RawMessage) optString {
	if len(raw) == 0 {
		return optString{}
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return optString{}
	}
	if trimmed == "null" {
		return optString{set: true, isNil: true}
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return optString{set: true, val: strings.TrimSpace(s)}
	}
	return optString{}
}

func parseOptStringList(raw json.RawMessage) (set bool, items []string) {
	if len(raw) == 0 {
		return false, nil
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return false, nil
	}
	if trimmed == "null" {
		return true, nil
	}
	var list []string
	if json.Unmarshal(raw, &list) == nil {
		out := make([]string, 0, len(list))
		for _, item := range list {
			if s := strings.TrimSpace(item); s != "" {
				out = append(out, s)
			}
		}
		return true, out
	}
	return false, nil
}

func parseColorPrimary(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var obj struct {
		Primary string `json:"primary"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		return strings.TrimSpace(obj.Primary)
	}
	return ""
}

func isUserSelectedCatalog(initMode string) bool {
	return strings.HasPrefix(strings.TrimSpace(initMode), "user_selected_")
}

func tombstoneKey(breedID, variantID, catID string) string {
	return breedID + "\x1f" + variantID + "\x1f" + catID
}

func isTemplateVariantTombstoned(tombstones map[string]json.RawMessage, breedID, variantID, catID string) bool {
	if len(tombstones) == 0 {
		return false
	}
	_, ok := tombstones[tombstoneKey(breedID, variantID, catID)]
	return ok
}

func resolveVariantMentionPatterns(breed rawBreed, variant rawVariant, catID string) []string {
	if len(variant.MentionPatterns) > 0 {
		return variant.MentionPatterns
	}
	if strings.TrimSpace(variant.ID) == strings.TrimSpace(breed.DefaultVariantID) && len(breed.MentionPatterns) > 0 {
		return breed.MentionPatterns
	}
	if catID != "" {
		return []string{"@" + catID}
	}
	return nil
}

func hasOccupiedAlias(patterns []string, occupiedAliases map[string]bool) bool {
	for _, p := range patterns {
		if key := strings.ToLower(strings.TrimSpace(p)); key != "" && occupiedAliases[key] {
			return true
		}
	}
	return false
}

func mergeRawBreed(base, over rawBreed, cat rawCatalog, occupiedCatIDs, occupiedAliases map[string]bool) rawBreed {
	out := base
	out.ID = firstNonEmpty(over.ID, base.ID)
	out.CatID = firstNonEmpty(over.CatID, base.CatID)
	out.RelationshipKey = firstNonEmpty(over.RelationshipKey, base.RelationshipKey)
	out.DefaultVariantID = firstNonEmpty(over.DefaultVariantID, base.DefaultVariantID)
	out.Name = firstNonEmpty(over.Name, base.Name)
	out.DisplayName = firstNonEmpty(over.DisplayName, base.DisplayName)
	if len(over.Nickname) > 0 {
		out.Nickname = over.Nickname
	}
	out.Avatar = firstNonEmpty(over.Avatar, base.Avatar)
	if len(over.Color) > 0 {
		out.Color = over.Color
	}
	if len(over.MentionPatterns) > 0 {
		out.MentionPatterns = over.MentionPatterns
	}
	out.RoleDescription = firstNonEmpty(over.RoleDescription, base.RoleDescription)
	out.Personality = firstNonEmpty(over.Personality, base.Personality)
	if len(over.Strengths) > 0 {
		out.Strengths = over.Strengths
	}
	out.TeamStrengths = firstNonEmpty(over.TeamStrengths, base.TeamStrengths)
	if len(over.Caution) > 0 {
		out.Caution = over.Caution
	}
	if len(over.Restrictions) > 0 {
		out.Restrictions = over.Restrictions
	}
	out.Variants = mergeVariants(out, base.Variants, over.Variants, cat, occupiedCatIDs, occupiedAliases)
	return out
}

func mergeVariants(breed rawBreed, baseVars, overVars []rawVariant, cat rawCatalog, occupiedCatIDs, occupiedAliases map[string]bool) []rawVariant {
	baseByID := make(map[string]rawVariant, len(baseVars))
	for _, v := range baseVars {
		if id := strings.TrimSpace(v.ID); id != "" {
			baseByID[id] = v
		}
	}
	seen := make(map[string]bool, len(overVars))
	out := make([]rawVariant, 0, len(overVars))
	for _, ov := range overVars {
		id := strings.TrimSpace(ov.ID)
		if id != "" {
			seen[id] = true
		}
		if bv, ok := baseByID[id]; ok {
			out = append(out, mergeRawVariant(bv, ov))
		} else {
			out = append(out, ov)
		}
	}
	// New user-selected catalogs must never backfill unselected template variants.
	if isUserSelectedCatalog(cat.MemberInitialization) {
		return out
	}
	// Backfill template-only variants ONLY when catalog top-level roster[catId].family == breed.id,
	// not tombstoned, and neither catId nor mention alias is already occupied.
	for _, bv := range baseVars {
		id := strings.TrimSpace(bv.ID)
		if id == "" || seen[id] {
			continue
		}
		catID := firstNonEmpty(bv.CatID, breed.CatID)
		if catID == "" {
			continue
		}
		if isTemplateVariantTombstoned(cat.TemplateVariantTombstones, breed.ID, id, catID) {
			continue
		}
		patterns := resolveVariantMentionPatterns(breed, bv, catID)
		if occupiedCatIDs[catID] || hasOccupiedAlias(patterns, occupiedAliases) {
			continue
		}
		entry, ok := cat.Roster[catID]
		if !ok || strings.TrimSpace(entry.Family) != strings.TrimSpace(breed.ID) {
			continue
		}
		out = append(out, bv)
		occupiedCatIDs[catID] = true
		for _, p := range patterns {
			if key := strings.ToLower(strings.TrimSpace(p)); key != "" {
				occupiedAliases[key] = true
			}
		}
	}
	return out
}

func mergeRawVariant(base, over rawVariant) rawVariant {
	out := base
	out.ID = firstNonEmpty(over.ID, base.ID)
	out.CatID = firstNonEmpty(over.CatID, base.CatID)
	out.RelationshipKey = firstNonEmpty(over.RelationshipKey, base.RelationshipKey)
	out.VariantLabel = firstNonEmpty(over.VariantLabel, base.VariantLabel)
	out.Name = firstNonEmpty(over.Name, base.Name)
	out.DisplayName = firstNonEmpty(over.DisplayName, base.DisplayName)
	if len(over.Nickname) > 0 {
		out.Nickname = over.Nickname
	}
	out.Avatar = firstNonEmpty(over.Avatar, base.Avatar)
	if len(over.Color) > 0 {
		out.Color = over.Color
	}
	if len(over.MentionPatterns) > 0 {
		out.MentionPatterns = over.MentionPatterns
	}
	out.ClientID = firstNonEmpty(over.ClientID, base.ClientID)
	out.DefaultModel = firstNonEmpty(over.DefaultModel, base.DefaultModel)
	out.Model = firstNonEmpty(over.Model, base.Model)
	out.RoleDescription = firstNonEmpty(over.RoleDescription, base.RoleDescription)
	out.Personality = firstNonEmpty(over.Personality, base.Personality)
	if len(over.Strengths) > 0 {
		out.Strengths = over.Strengths
	}
	out.TeamStrengths = firstNonEmpty(over.TeamStrengths, base.TeamStrengths)
	if len(over.Caution) > 0 {
		out.Caution = over.Caution
	}
	if len(over.Restrictions) > 0 {
		out.Restrictions = over.Restrictions
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func templatePathForCafe(cafeDir string) string {
	if cafeDir == "" {
		return ""
	}
	return existingFile(filepath.Dir(cafeDir), "cat-template.json")
}

func profilesRootForSource(s Source) string {
	if s.Active != "" {
		desktopProfiles := filepath.Join(s.Active, "data", "profiles")
		if s.Kind == "desktop" || exists(desktopProfiles, true) {
			return desktopProfiles
		}
	}
	if s.Cafe != "" {
		return filepath.Join(s.Cafe, "profiles")
	}
	return ""
}

func parseCatsWithSource(s Source, catalogPath string, opts DetectOptions) (int, []CatSummary, []CatProfileFile) {
	profileFiles := scanProfileFiles(profilesRootForSource(s), opts.IncludeProfiles)
	if catalogPath == "" {
		// Template-only installs have NO user cats.
		return 0, nil, profileFiles
	}
	var cat rawCatalog
	if read(catalogPath, &cat) != nil {
		return 0, nil, profileFiles
	}
	// Real legacy schema stores roster at the top level of cat-catalog.json.
	roster := cat.Roster

	var tpl rawCatalog
	if tp := templatePathForCafe(s.Cafe); tp != "" {
		_ = read(tp, &tpl)
	}
	tplByID := make(map[string]rawBreed, len(tpl.Breeds))
	for _, tb := range tpl.Breeds {
		if id := strings.TrimSpace(tb.ID); id != "" {
			tplByID[id] = tb
		}
	}

	occupiedCatIDs := make(map[string]bool)
	occupiedAliases := make(map[string]bool)
	for _, ub := range cat.Breeds {
		effBreed := ub
		if tb, ok := tplByID[strings.TrimSpace(ub.ID)]; ok {
			effBreed.DefaultVariantID = firstNonEmpty(ub.DefaultVariantID, tb.DefaultVariantID)
			if len(effBreed.MentionPatterns) == 0 {
				effBreed.MentionPatterns = tb.MentionPatterns
			}
		}
		for _, uv := range ub.Variants {
			cid := firstNonEmpty(uv.CatID, ub.CatID)
			if cid != "" {
				occupiedCatIDs[cid] = true
			}
			for _, p := range resolveVariantMentionPatterns(effBreed, uv, cid) {
				if key := strings.ToLower(strings.TrimSpace(p)); key != "" {
					occupiedAliases[key] = true
				}
			}
		}
	}

	var summaries []CatSummary
	for _, ub := range cat.Breeds {
		b := ub
		if tb, ok := tplByID[strings.TrimSpace(ub.ID)]; ok {
			b = mergeRawBreed(tb, ub, cat, occupiedCatIDs, occupiedAliases)
		}
		defVar := findDefaultVariant(b)
		for _, v := range b.Variants {
			summaries = append(summaries, buildCatSummary(s, b, v, defVar, roster, profileFiles))
		}
	}
	return len(summaries), summaries, profileFiles
}

func findDefaultVariant(b rawBreed) rawVariant {
	defID := strings.TrimSpace(b.DefaultVariantID)
	if defID != "" {
		for _, v := range b.Variants {
			if strings.TrimSpace(v.ID) == defID {
				return v
			}
		}
	}
	if len(b.Variants) > 0 {
		return b.Variants[0]
	}
	return rawVariant{}
}

func buildCatSummary(s Source, b rawBreed, v, defVar rawVariant, roster rawRoster, allProfileFiles []CatProfileFile) CatSummary {
	// Per legacy role-projection.ts:92-93:
	//   name = variant.name ?? variant.displayName ?? breed.name
	//   displayName = variant.displayName ?? breed.displayName
	name := firstNonEmpty(v.Name, v.DisplayName, b.Name)
	displayName := firstNonEmpty(v.DisplayName, b.DisplayName)
	bNick := parseOptString(b.Nickname)
	vNick := parseOptString(v.Nickname)
	nick := ""
	nickCleared := false
	if vNick.set {
		if vNick.isNil {
			nickCleared = true
		} else {
			nick = vNick.val
		}
	} else if bNick.set && !bNick.isNil {
		nick = bNick.val
	}

	color := parseColorPrimary(v.Color)
	if color == "" {
		color = parseColorPrimary(b.Color)
	}

	catID := firstNonEmpty(v.CatID, b.CatID)
	eval := ""
	if catID != "" {
		if r, ok := roster[catID]; ok {
			eval = strings.TrimSpace(r.Evaluation)
		}
	}
	rawAvatar := firstNonEmpty(v.Avatar, b.Avatar)
	avatarMapped, avatarStatus, avatarHint := resolveCatAvatar(s, rawAvatar)
	profile := buildCatProfileSlots(b, v, defVar)
	// Legacy role-projection priority: variant.relationshipKey ?? breed.relationshipKey ?? breed.id
	relKey := firstNonEmpty(v.RelationshipKey, b.RelationshipKey, b.ID)
	matchedProfiles := filterProfilesForCat(allProfileFiles, catID, b.ID, relKey)

	return CatSummary{
		ID:              strings.TrimSpace(v.ID),
		BreedID:         strings.TrimSpace(b.ID),
		VariantID:       strings.TrimSpace(v.ID),
		CatID:           catID,
		RelationshipKey: relKey,
		Name:            name,
		DisplayName:     displayName,
		Nickname:        nick,
		NicknameCleared: nickCleared,
		ClientID:        strings.TrimSpace(v.ClientID),
		Model:           firstNonEmpty(v.DefaultModel, v.Model),
		Color:           color,
		Role:            firstNonEmpty(v.RoleDescription, b.RoleDescription),
		Evaluation:      eval,
		Avatar:          avatarMapped,
		AvatarStatus:    avatarStatus,
		AvatarRaw:       rawAvatar,
		AvatarHint:      avatarHint,
		Profile:         profile,
		ProfileFiles:    matchedProfiles,
	}
}

func buildCatProfileSlots(b rawBreed, v, defVar rawVariant) *CatProfileSlots {
	summaryRaw := firstNonEmpty(v.RoleDescription, b.RoleDescription)
	personalityRaw := firstNonEmpty(v.Personality, defVar.Personality)
	// Per legacy role-projection.ts:66,131: teamStrengths falls back variant -> breed (not defaultVariant),
	// and strengths belong strictly to the variant itself.
	teamStrengths := firstNonEmpty(v.TeamStrengths, b.TeamStrengths)
	strengthsList := v.Strengths
	var strengthParts []string
	if teamStrengths != "" {
		strengthParts = append(strengthParts, teamStrengths)
	}
	if len(strengthsList) > 0 {
		strengthParts = append(strengthParts, strings.Join(strengthsList, "、"))
	}
	strengthsRaw := strings.Join(strengthParts, "；")

	bCaution := parseOptString(b.Caution)
	vCaution := parseOptString(v.Caution)
	cautionVal := ""
	if vCaution.set {
		if !vCaution.isNil {
			cautionVal = vCaution.val
		}
	} else if bCaution.set && !bCaution.isNil {
		cautionVal = bCaution.val
	}
	vRestSet, vRest := parseOptStringList(v.Restrictions)
	_, bRest := parseOptStringList(b.Restrictions)
	rest := bRest
	if vRestSet {
		rest = vRest
	}
	// Preserve hard restrictions ahead of caution so truncation never drops restrictions first.
	var cautionParts []string
	if len(rest) > 0 {
		cautionParts = append(cautionParts, "限制："+strings.Join(rest, "、"))
	}
	if cautionVal != "" {
		cautionParts = append(cautionParts, cautionVal)
	}
	cautionsRaw := strings.Join(cautionParts, "；")

	var truncated []string
	truncate := func(field, val string, max int) string {
		if utf8.RuneCountInString(val) <= max {
			return val
		}
		truncated = append(truncated, field)
		r := []rune(val)
		return string(r[:max])
	}

	slots := &CatProfileSlots{
		Summary:     truncate("summary", summaryRaw, profileSummaryMaxRunes),
		Strengths:   truncate("strengths", strengthsRaw, profileStrengthsMaxRunes),
		Cautions:    truncate("cautions", cautionsRaw, profileCautionsMaxRunes),
		Personality: truncate("personality", personalityRaw, profilePersonalityMaxRunes),
		Truncated:   truncated,
	}
	if slots.Summary == "" && slots.Strengths == "" && slots.Cautions == "" && slots.Personality == "" && slots.Moments == "" {
		return nil
	}
	return slots
}

var secretLinePattern = regexp.MustCompile(`(?i)(api[_-]?key|secret|token|password|authorization|bearer\s+[a-z0-9._-]+|sk-[a-z0-9_-]{8,})`)

func sanitizeProfileExcerpt(raw string) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var kept []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || secretLinePattern.MatchString(trimmed) {
			continue
		}
		kept = append(kept, trimmed)
		if utf8.RuneCountInString(strings.Join(kept, "\n")) >= profileExcerptMaxRunes {
			break
		}
	}
	out := strings.Join(kept, "\n")
	if utf8.RuneCountInString(out) > profileExcerptMaxRunes {
		r := []rune(out)
		return string(r[:profileExcerptMaxRunes])
	}
	return out
}

func scanProfileFiles(profilesDir string, includeExcerpts bool) []CatProfileFile {
	if profilesDir == "" {
		return nil
	}
	entries, err := os.ReadDir(profilesDir)
	if err != nil {
		return nil
	}
	var out []CatProfileFile
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		owner := entry.Name()
		ownerDir := filepath.Join(profilesDir, owner)
		// Canonical capsule.md takes precedence; never resurrect legacy operator-capsule.md alongside it.
		canonCapsule := filepath.Join(ownerDir, "capsule.md")
		if info, err := os.Stat(canonCapsule); err == nil && info.Mode().IsRegular() {
			out = append(out, makeProfileFile("capsule", owner, canonCapsule, info.Size(), includeExcerpts))
		} else {
			opCapsule := filepath.Join(ownerDir, "operator-capsule.md")
			if info, err := os.Stat(opCapsule); err == nil && info.Mode().IsRegular() {
				out = append(out, makeProfileFile("operator-capsule", owner, opCapsule, info.Size(), includeExcerpts))
			}
		}
		relDir := filepath.Join(ownerDir, "relationship")
		if relEntries, err := os.ReadDir(relDir); err == nil {
			for _, re := range relEntries {
				if re.IsDir() || !strings.HasSuffix(re.Name(), "-primer.md") {
					continue
				}
				p := filepath.Join(relDir, re.Name())
				if info, err := os.Stat(p); err == nil && info.Mode().IsRegular() {
					out = append(out, makeProfileFile("primer", owner, p, info.Size(), includeExcerpts))
				}
			}
		}
	}
	slices.SortFunc(out, func(a, b CatProfileFile) int {
		if a.Owner != b.Owner {
			return strings.Compare(a.Owner, b.Owner)
		}
		return strings.Compare(a.Path, b.Path)
	})
	return out
}

func makeProfileFile(kind, owner, path string, size int64, includeExcerpts bool) CatProfileFile {
	pf := CatProfileFile{
		Kind:  kind,
		Owner: owner,
		Path:  path,
		Size:  size,
	}
	if includeExcerpts && size <= 1<<20 {
		if data, err := os.ReadFile(path); err == nil {
			pf.Excerpt = sanitizeProfileExcerpt(string(data))
		}
	}
	return pf
}

func filterProfilesForCat(all []CatProfileFile, _, _, relationshipKey string) []CatProfileFile {
	if len(all) == 0 {
		return nil
	}
	distinctOwners := map[string]bool{}
	for _, pf := range all {
		distinctOwners[pf.Owner] = true
	}
	// User owner IDs and cat IDs are NOT equivalent: when multiple owners exist,
	// only expose top-level metadata rather than binding a same-named user's profile to a cat.
	if len(distinctOwners) != 1 {
		return nil
	}
	var out []CatProfileFile
	for _, pf := range all {
		if pf.Kind == "capsule" || pf.Kind == "operator-capsule" {
			out = append(out, pf)
			continue
		}
		if pf.Kind == "primer" && relationshipKey != "" {
			base := strings.TrimSuffix(filepath.Base(pf.Path), "-primer.md")
			if base == relationshipKey {
				out = append(out, pf)
			}
		}
	}
	return out
}
