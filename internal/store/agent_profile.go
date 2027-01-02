package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// ErrAgentProfileLocked is returned when an agent attempts to overwrite a locked member profile.
var ErrAgentProfileLocked = errors.New("该成员画像已锁定，仅人类可修改")

// ErrAgentProfileConflict signals an optimistic-lock version mismatch (HTTP 409).
var ErrAgentProfileConflict = errors.New("成员画像已被更新，请重新加载后再保存")

// ErrAgentProfileBadRequest signals malformed or missing restore parameters (HTTP 400).
var ErrAgentProfileBadRequest = errors.New("invalid profile request")

// ProfileSnapshot is one prior content version of a member profile stored inline
// in agents.profile_json (no extra table).
type ProfileSnapshot struct {
	Version     int64    `json:"version"`
	SavedAt     string   `json:"savedAt"`
	Reason      string   `json:"reason,omitempty"`
	Source      string   `json:"source,omitempty"`
	Summary     string   `json:"summary"`
	Strengths   string   `json:"strengths"`
	Cautions    string   `json:"cautions"`
	Personality string   `json:"personality,omitempty"`
	Moments     string   `json:"moments,omitempty"`
	Sources     []string `json:"sources"`
}

// DefaultAgentProfile returns an empty profile with auto-update enabled.
func DefaultAgentProfile() AgentProfile {
	return AgentProfile{
		AutoUpdate: true,
		Sources:    []string{},
	}
}

func isZeroAgentProfile(p AgentProfile) bool {
	return p.Summary == "" &&
		p.Strengths == "" &&
		p.Cautions == "" &&
		p.Personality == "" &&
		p.Moments == "" &&
		!p.AutoUpdate &&
		p.Sources == nil &&
		p.UpdatedAt == "" &&
		p.Version == 0 &&
		len(p.PinnedFields) == 0
}

// NormalizePinnedFields validates and deduplicates pinned field keys.
// Unknown keys are rejected so callers cannot silently pin nothing.
func NormalizePinnedFields(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	for _, raw := range in {
		key := strings.ToLower(strings.TrimSpace(raw))
		if !IsProfileFieldKey(key) {
			return nil, fmt.Errorf("%w: unknown profile field %q", ErrAgentProfileBadRequest, raw)
		}
		if !slices.Contains(out, key) {
			out = append(out, key)
		}
	}
	return out, nil
}

// IsProfileFieldKey reports whether key is one of the five profile text fields.
func IsProfileFieldKey(key string) bool { return slices.Contains(ProfileFieldKeys, key) }

func ProfileFieldValue(p AgentProfile, key string) string {
	switch key {
	case "summary":
		return p.Summary
	case "strengths":
		return p.Strengths
	case "cautions":
		return p.Cautions
	case "personality":
		return p.Personality
	case "moments":
		return p.Moments
	}
	return ""
}

func setProfileField(p *AgentProfile, key, val string) {
	switch key {
	case "summary":
		p.Summary = val
	case "strengths":
		p.Strengths = val
	case "cautions":
		p.Cautions = val
	case "personality":
		p.Personality = val
	case "moments":
		p.Moments = val
	}
}

func profileContentEqual(a, b AgentProfile) bool {
	return a.Summary == b.Summary &&
		a.Strengths == b.Strengths &&
		a.Cautions == b.Cautions &&
		a.Personality == b.Personality &&
		a.Moments == b.Moments &&
		slices.Equal(a.Sources, b.Sources)
}

func snapshotFromProfile(p AgentProfile) ProfileSnapshot {
	return ProfileSnapshot{
		Version:     p.Version,
		SavedAt:     p.UpdatedAt,
		Summary:     p.Summary,
		Strengths:   p.Strengths,
		Cautions:    p.Cautions,
		Personality: p.Personality,
		Moments:     p.Moments,
		Sources:     append([]string{}, p.Sources...),
		Source:      profileSourceLabel(p.AutoSourced),
	}
}

func normalizeProfileHistory(in []ProfileSnapshot) []ProfileSnapshot {
	if len(in) == 0 {
		return nil
	}
	out := make([]ProfileSnapshot, 0, len(in))
	for _, s := range in {
		s.SavedAt = strings.TrimSpace(s.SavedAt)
		s.Reason = strings.TrimSpace(s.Reason)
		s.Source = normalizeProfileSource(s.Source)
		if s.Sources == nil {
			s.Sources = []string{}
		}
		out = append(out, s)
	}
	out = trimProfileHistory(out, AgentProfileHistoryLimit)
	return out
}

const (
	agentProfileSourceManual = "manual"
	agentProfileSourceAuto   = "auto"
)

func normalizeProfileSource(source string) string {
	if source == agentProfileSourceAuto {
		return agentProfileSourceAuto
	}
	return agentProfileSourceManual
}

func profileSourceLabel(auto bool) string {
	if auto {
		return agentProfileSourceAuto
	}
	return agentProfileSourceManual
}

func trimProfileHistory(hist []ProfileSnapshot, limit int) []ProfileSnapshot {
	if len(hist) <= limit {
		return hist
	}
	out := append([]ProfileSnapshot(nil), hist...)
	for len(out) > limit {
		keep, drop := -1, -1
		for i := range out {
			if out[i].Source == agentProfileSourceManual {
				keep = i
			}
		}
		for i := range out {
			if i != keep && i != len(out)-1 {
				drop = i
				break
			}
		}
		if drop < 0 {
			drop = 0
		}
		out = append(out[:drop], out[drop+1:]...)
	}
	return out
}

func truncateProfileRunes(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	r := []rune(s)
	return strings.TrimSpace(string(r[:maxRunes]))
}

// normalizeSingleLineText collapses line breaks and whitespace without enforcing length limits.
func normalizeSingleLineText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return strings.Join(strings.Fields(s), " ")
}

// normalizeMultilineText trims each non-empty line without enforcing length limits.
func normalizeMultilineText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	lines := strings.Split(s, "\n")
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		if t := strings.TrimSpace(line); t != "" {
			kept = append(kept, t)
		}
	}
	return strings.Join(kept, "\n")
}

func normalizeSingleLine(s string, maxRunes int) string {
	return truncateProfileRunes(normalizeSingleLineText(s), maxRunes)
}

func normalizeMultiline(s string, maxRunes int) string {
	return truncateProfileRunes(normalizeMultilineText(s), maxRunes)
}

// validateAgentProfile enforces per-field rune limits after whitespace/line normalization.
// Write paths reject oversized input atomically instead of silently truncating it.
func validateAgentProfile(p AgentProfile) error {
	if _, err := NormalizePinnedFields(p.PinnedFields); err != nil {
		return err
	}
	if err := CheckMaxRunes("summary", normalizeSingleLineText(p.Summary), AgentProfileSummaryMaxRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("strengths", normalizeMultilineText(p.Strengths), AgentProfileStrengthsMaxRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("cautions", normalizeMultilineText(p.Cautions), AgentProfileCautionsMaxRunes); err != nil {
		return err
	}
	if err := CheckMaxRunes("personality", normalizeMultilineText(p.Personality), AgentProfilePersonalityMaxRunes); err != nil {
		return err
	}
	return CheckMaxRunes("moments", normalizeMultilineText(p.Moments), AgentProfileMomentsMaxRunes)
}

func normalizeProfileSources(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, raw := range in {
		item := normalizeSingleLine(raw, 40)
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
		if len(out) >= AgentProfileMaxSources {
			break
		}
	}
	return out
}

// NormalizeAgentProfile sanitizes field lengths, whitespace, and source lists.
func NormalizeAgentProfile(p AgentProfile) AgentProfile {
	p.Summary = normalizeSingleLine(p.Summary, AgentProfileSummaryMaxRunes)
	p.Strengths = normalizeMultiline(p.Strengths, AgentProfileStrengthsMaxRunes)
	p.Cautions = normalizeMultiline(p.Cautions, AgentProfileCautionsMaxRunes)
	p.Personality = normalizeMultiline(p.Personality, AgentProfilePersonalityMaxRunes)
	p.Moments = normalizeMultiline(p.Moments, AgentProfileMomentsMaxRunes)
	p.Sources = normalizeProfileSources(p.Sources)
	p.UpdatedAt = strings.TrimSpace(p.UpdatedAt)
	if len(p.PinnedFields) > 0 {
		pinned, err := NormalizePinnedFields(p.PinnedFields)
		if err == nil && len(pinned) > 0 {
			p.PinnedFields = pinned
		}
	}
	if len(p.PinnedFields) == 0 {
		p.PinnedFields = nil
	}
	if len(p.History) > 0 {
		p.History = normalizeProfileHistory(p.History)
	}
	return p
}

func scanAgent(r scanner) (Agent, error) {
	a, _, err := scanAgentWithRaw(r)
	return a, err
}

func scanAgentWithRaw(r scanner) (Agent, string, error) {
	var a Agent
	var routesRaw, aliasesRaw, profRaw, createdRaw, updatedRaw string
	var customName, avail int
	err := r.Scan(
		&a.ID, &a.Name, &a.DisplayName, &customName, &a.Avatar, &a.Color, &a.Adapter, &a.AccountID, &a.Model, &a.ReasoningEffort, &a.CodexServiceTier, &a.ClaudeCacheTTL,
		&routesRaw, &a.RoutePolicy, &aliasesRaw, &profRaw, &avail, &a.SortOrder, &createdRaw, &updatedRaw,
	)
	if err != nil {
		return Agent{}, "", err
	}
	a.CustomName = customName != 0
	a.Routes = unmarshalAgentRoutes(routesRaw)
	a.RoutePolicy = NormalizeAgentRoutePolicy(a.RoutePolicy)
	if len(a.Routes) > 1 {
		primary := a.Routes[0]
		a.Adapter = primary.Adapter
		a.AccountID = primary.AccountID
		a.Model = primary.Model
		a.ReasoningEffort = primary.ReasoningEffort
		a.CodexServiceTier = primary.CodexServiceTier
		a.ClaudeCacheTTL = primary.ClaudeCacheTTL
	}
	a.Aliases = []string{}
	unmarshalJSON(aliasesRaw, &a.Aliases)
	a.Profile = unmarshalAgentProfile(profRaw)
	a.Available = avail != 0
	a.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	a.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return a, profRaw, nil
}

func (s *Store) getAgentWithRawProfile(ctx context.Context, id string) (Agent, string, error) {
	a, raw, err := scanAgentWithRaw(s.db.QueryRowContext(ctx, `
		SELECT id, name, display_name, custom_name, avatar, color, adapter, account_id, model, reasoning_effort, codex_service_tier, claude_cache_ttl,
		       routes_json, route_policy, aliases_json, profile_json, available, sort_order, created_at, updated_at
		FROM agents WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Agent{}, "", ErrNotFound
	}
	if err != nil {
		return Agent{}, "", err
	}
	a.Profile.History = decodeProfileHistory(raw)
	return a, raw, nil
}

// ProfileHistoryView is the dedicated history payload for one agent.
type ProfileHistoryView struct {
	AgentID      string            `json:"agentId"`
	Version      int64             `json:"version"`
	PinnedFields []string          `json:"pinnedFields,omitempty"`
	History      []ProfileSnapshot `json:"history"`
}

// GetAgentProfileHistory returns the stored history snapshots for an agent.
func (s *Store) GetAgentProfileHistory(ctx context.Context, id string) (ProfileHistoryView, error) {
	ag, _, err := s.getAgentWithRawProfile(ctx, id)
	if err != nil {
		return ProfileHistoryView{}, err
	}
	hist := ag.Profile.History
	if hist == nil {
		hist = []ProfileSnapshot{}
	}
	return ProfileHistoryView{AgentID: ag.ID, Version: ag.Profile.Version, PinnedFields: ag.Profile.PinnedFields, History: hist}, nil
}

func unmarshalAgentProfile(raw string) AgentProfile {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "{}" || raw == "null" {
		return DefaultAgentProfile()
	}
	var wire struct {
		Summary      string   `json:"summary"`
		Strengths    string   `json:"strengths"`
		Cautions     string   `json:"cautions"`
		Personality  string   `json:"personality"`
		Moments      string   `json:"moments"`
		AutoUpdate   *bool    `json:"autoUpdate"`
		Sources      []string `json:"sources"`
		UpdatedAt    string   `json:"updatedAt"`
		Version      int64    `json:"version"`
		PinnedFields []string `json:"pinnedFields"`
		Source       string   `json:"source"`
	}
	if err := json.Unmarshal([]byte(raw), &wire); err != nil {
		return DefaultAgentProfile()
	}
	auto := true
	if wire.AutoUpdate != nil {
		auto = *wire.AutoUpdate
	}
	return NormalizeAgentProfile(AgentProfile{
		Summary:      wire.Summary,
		Strengths:    wire.Strengths,
		Cautions:     wire.Cautions,
		Personality:  wire.Personality,
		Moments:      wire.Moments,
		AutoUpdate:   auto,
		Sources:      wire.Sources,
		UpdatedAt:    wire.UpdatedAt,
		Version:      wire.Version,
		PinnedFields: wire.PinnedFields,
		AutoSourced:  wire.Source == agentProfileSourceAuto,
	})
}

func decodeProfileHistory(raw string) []ProfileSnapshot {
	var wire struct {
		History []ProfileSnapshot `json:"history"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &wire); err != nil {
		return nil
	}
	return normalizeProfileHistory(wire.History)
}

func marshalAgentProfile(p AgentProfile) string {
	p = NormalizeAgentProfile(p)
	sourceLabel := ""
	if p.AutoSourced {
		sourceLabel = agentProfileSourceAuto
	}
	b, err := json.Marshal(struct {
		Summary      string            `json:"summary"`
		Strengths    string            `json:"strengths"`
		Cautions     string            `json:"cautions"`
		Personality  string            `json:"personality,omitempty"`
		Moments      string            `json:"moments,omitempty"`
		AutoUpdate   bool              `json:"autoUpdate"`
		Sources      []string          `json:"sources"`
		UpdatedAt    string            `json:"updatedAt,omitempty"`
		Version      int64             `json:"version,omitempty"`
		PinnedFields []string          `json:"pinnedFields,omitempty"`
		Source       string            `json:"source,omitempty"`
		History      []ProfileSnapshot `json:"history,omitempty"`
	}{
		Summary:      p.Summary,
		Strengths:    p.Strengths,
		Cautions:     p.Cautions,
		Personality:  p.Personality,
		Moments:      p.Moments,
		AutoUpdate:   p.AutoUpdate,
		Sources:      p.Sources,
		UpdatedAt:    p.UpdatedAt,
		Version:      p.Version,
		PinnedFields: p.PinnedFields,
		Source:       sourceLabel,
		History:      p.History,
	})
	if err != nil {
		return "{}"
	}
	return string(b)
}

func (p AgentProfile) ProtectedField(field string) bool {
	return !p.AutoUpdate || slices.Contains(p.PinnedFields, field) || field == "summary" && p.Summary != ""
}

// pinnedProfileError reports whether any touched field is pinned.
func pinnedProfileError(curr AgentProfile, touched []string) error {
	var blocked []string
	for _, k := range touched {
		if slices.Contains(curr.PinnedFields, k) {
			blocked = append(blocked, k)
		}
	}
	if len(blocked) > 0 {
		return fmt.Errorf("%w (%s)", ErrAgentProfileLocked, strings.Join(blocked, ","))
	}
	return nil
}

func applyAgentProfilePatch(cur AgentProfile, patch AgentProfilePatch) (next AgentProfile, changed bool, err error) {
	next = cur
	if patch.Clear {
		var touched []string
		for _, k := range ProfileFieldKeys {
			// Agents clearing a profile must preserve a human-defined summary.
			if ProfileFieldValue(cur, k) != "" && !(patch.ByAgent && k == "summary") {
				touched = append(touched, k)
			}
		}
		if patch.ByAgent {
			if err := pinnedProfileError(cur, touched); err != nil {
				return next, false, err
			}
		}
		next.Summary, next.Strengths, next.Cautions, next.Personality, next.Moments = "", "", "", "", ""
		if patch.ByAgent {
			next.Summary = cur.Summary
		}
		next.Sources = []string{}
		if !next.HasContent() {
			next.UpdatedAt = ""
		} else if cur.Strengths != "" || cur.Cautions != "" || cur.Personality != "" || cur.Moments != "" || len(cur.Sources) > 0 {
			next.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		}
		return next, !profileContentEqual(cur, next), nil
	}
	for _, spec := range []struct {
		key  string
		val  *string
		norm func(string) string
		max  int
	}{
		{"summary", patch.Summary, normalizeSingleLineText, AgentProfileSummaryMaxRunes},
		{"strengths", patch.Strengths, normalizeMultilineText, AgentProfileStrengthsMaxRunes},
		{"cautions", patch.Cautions, normalizeMultilineText, AgentProfileCautionsMaxRunes},
		{"personality", patch.Personality, normalizeMultilineText, AgentProfilePersonalityMaxRunes},
		{"moments", patch.Moments, normalizeMultilineText, AgentProfileMomentsMaxRunes},
	} {
		if spec.val == nil {
			continue
		}
		if spec.key == "summary" && patch.ByAgent && cur.Summary != "" {
			continue
		}
		val := spec.norm(*spec.val)
		if patch.ByAgent {
			for _, pinned := range cur.PinnedFields {
				if pinned == spec.key {
					return next, false, fmt.Errorf("%w (%s)", ErrAgentProfileLocked, spec.key)
				}
			}
		}
		if err := CheckMaxRunes(spec.key, val, spec.max); err != nil {
			return next, false, err
		}
		if val != ProfileFieldValue(next, spec.key) {
			setProfileField(&next, spec.key, val)
			changed = true
		}
	}
	if patch.Sources != nil {
		if srcs := normalizeProfileSources(*patch.Sources); !slices.Equal(next.Sources, srcs) {
			next.Sources = srcs
			changed = true
		}
	}
	if changed {
		if next.HasContent() {
			next.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		} else {
			next.Sources = []string{}
			next.UpdatedAt = ""
		}
	}
	return next, changed, nil
}

// UpdateAgentProfile applies a selective patch to an agent's collaboration profile
// using an optimistic lock and a CAS UPDATE on the raw profile_json.
func (s *Store) UpdateAgentProfile(ctx context.Context, id string, patch AgentProfilePatch) (Agent, error) {
	existing, rawProfile, err := s.getAgentWithRawProfile(ctx, id)
	if err != nil {
		return Agent{}, err
	}
	cur := existing.Profile
	if patch.ExpectedVersion != nil && *patch.ExpectedVersion != cur.Version {
		return existing, fmt.Errorf("%w: expected v%d, current v%d", ErrAgentProfileConflict, *patch.ExpectedVersion, cur.Version)
	}
	if patch.ByAgent {
		if !cur.AutoUpdate || patch.AutoUpdate != nil || patch.PinnedFields != nil {
			return existing, ErrAgentProfileLocked
		}
		if patch.Clear {
			return existing, ErrAgentProfileLocked
		}
		if patch.Summary != nil && strings.TrimSpace(*patch.Summary) == "" && strings.TrimSpace(cur.Summary) != "" {
			return existing, ErrAgentProfileLocked
		}
		if patch.Sources != nil {
			merged := append(append([]string{}, cur.Sources...), normalizeProfileSources(*patch.Sources)...)
			patch.Sources = &merged
		}
	}
	next, changed, err := applyAgentProfilePatch(cur, patch)
	if err != nil {
		return existing, err
	}
	if patch.AutoUpdate != nil && !patch.ByAgent {
		next.AutoUpdate = *patch.AutoUpdate
	}
	if patch.PinnedFields != nil {
		pinned, err := NormalizePinnedFields(*patch.PinnedFields)
		if err != nil {
			return existing, err
		}
		next.PinnedFields = pinned
	}
	metaChanged := cur.AutoUpdate != next.AutoUpdate || !slices.Equal(cur.PinnedFields, next.PinnedFields)
	if !changed && !metaChanged {
		return existing, nil
	}
	if changed {
		next.AutoSourced = patch.ByAgent
	}
	reason := "manual"
	if patch.ByAgent {
		reason = "agent"
	}
	return s.commitProfileCAS(ctx, &existing, rawProfile, cur, next, reason, changed)
}

// ProfileRestoreRequest restores selected fields (or all when Field is empty)
// from a prior snapshot identified by server-side version.
type ProfileRestoreRequest struct {
	SnapshotVersion *int64 `json:"snapshotVersion"`
	ExpectedVersion int64  `json:"expectedVersion"`
	Field           string `json:"field,omitempty"`
	Reason          string `json:"reason,omitempty"`
	ByAgent         bool   `json:"byAgent,omitempty"`
}

// RestoreAgentProfile restores selected fields (or all when field is empty) from the
// historical profile snapshot identified by req.SnapshotVersion. The current content
// is snapshotted before the restore, so a manual edit made after the snapshot is
// never lost. Locking state (AutoUpdate, PinnedFields) is never changed.
func (s *Store) RestoreAgentProfile(ctx context.Context, id string, req ProfileRestoreRequest) (Agent, error) {
	if req.ByAgent {
		return Agent{}, ErrAgentProfileLocked
	}
	if req.SnapshotVersion == nil || *req.SnapshotVersion < 0 || req.ExpectedVersion <= 0 {
		return Agent{}, fmt.Errorf("%w: snapshotVersion (>=0) and expectedVersion (>0) are required", ErrAgentProfileBadRequest)
	}
	snapshotVersion := *req.SnapshotVersion
	field := strings.ToLower(strings.TrimSpace(req.Field))
	if field != "" && !IsProfileFieldKey(field) {
		return Agent{}, fmt.Errorf("%w: unknown profile field %q", ErrAgentProfileBadRequest, field)
	}
	existing, rawProfile, err := s.getAgentWithRawProfile(ctx, id)
	if err != nil {
		return Agent{}, err
	}
	cur := existing.Profile
	var snap *ProfileSnapshot
	for i := range cur.History {
		if cur.History[i].Version == snapshotVersion {
			snap = &cur.History[i]
			break
		}
	}
	if snap == nil {
		return Agent{}, fmt.Errorf("%w: profile snapshot v%d", ErrNotFound, snapshotVersion)
	}
	if cur.Version != req.ExpectedVersion {
		return Agent{}, fmt.Errorf("%w: expected v%d, current v%d", ErrAgentProfileConflict, req.ExpectedVersion, cur.Version)
	}
	next := cur
	snapProfile := AgentProfile{
		Summary: snap.Summary, Strengths: snap.Strengths, Cautions: snap.Cautions,
		Personality: snap.Personality, Moments: snap.Moments,
	}
	if field == "" {
		next.Summary = snap.Summary
		next.Strengths = snap.Strengths
		next.Cautions = snap.Cautions
		next.Personality = snap.Personality
		next.Moments = snap.Moments
		next.Sources = append([]string{}, snap.Sources...)
	} else {
		setProfileField(&next, field, ProfileFieldValue(snapProfile, field))
	}
	next.AutoSourced = snap.Source == agentProfileSourceAuto
	next.UpdatedAt = ""
	if next.HasContent() {
		next.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	reason := req.Reason
	if reason == "" {
		reason = "restore"
	}
	return s.finishProfileWrite(ctx, &existing, rawProfile, cur, next, true, reason)
}

func (s *Store) finishProfileWrite(ctx context.Context, existing *Agent, rawProfile string, cur, next AgentProfile, changed bool, reason string) (Agent, error) {
	next = NormalizeAgentProfile(next)
	return s.commitProfileCAS(ctx, existing, rawProfile, cur, next, reason, changed)
}

// commitProfileCAS writes next via UPDATE ... WHERE id=? AND profile_json=?,
// bumps Version, and records the previous content in History when it changed.
func (s *Store) commitProfileCAS(ctx context.Context, existing *Agent, rawProfile string, cur, next AgentProfile, reason string, recordHistory bool) (Agent, error) {
	now := time.Now().UTC()
	if recordHistory && !profileContentEqual(cur, next) && (cur.HasContent() || len(cur.Sources) > 0) {
		snap := snapshotFromProfile(cur)
		snap.Reason = reason
		next.History = append(next.History, snap)
		next.History = trimProfileHistory(next.History, AgentProfileHistoryLimit)
	}
	next.Version = cur.Version + 1
	if next.HasContent() && next.UpdatedAt == "" {
		next.UpdatedAt = now.Format(time.RFC3339)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE agents SET profile_json = ?, updated_at = ?
		WHERE id = ? AND profile_json = ?`,
		marshalAgentProfile(next), formatSortableTimestamp(now), existing.ID, rawProfile,
	)
	if err != nil {
		return *existing, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		fresh, ferr := s.ReloadAgentProfile(ctx, existing.ID)
		if ferr == nil {
			return fresh, fmt.Errorf("%w: expected v%d, current v%d", ErrAgentProfileConflict, cur.Version, fresh.Profile.Version)
		}
		return *existing, ErrAgentProfileConflict
	}
	existing.Profile = next
	existing.UpdatedAt = now
	return *existing, nil
}

// ReloadAgentProfile returns the current persisted profile and its expected version.
func (s *Store) ReloadAgentProfile(ctx context.Context, id string) (Agent, error) {
	ag, _, err := s.getAgentWithRawProfile(ctx, id)
	return ag, err
}

// ValidateProfileFieldValue normalizes and validates one profile text field value.
func ValidateProfileFieldValue(field, value string) (string, error) {
	norm, max := normalizeMultilineText, AgentProfileStrengthsMaxRunes
	switch field {
	case "summary":
		norm, max = normalizeSingleLineText, AgentProfileSummaryMaxRunes
	case "strengths":
	case "cautions":
		max = AgentProfileCautionsMaxRunes
	case "personality":
		max = AgentProfilePersonalityMaxRunes
	case "moments":
		max = AgentProfileMomentsMaxRunes
	default:
		return "", fmt.Errorf("%w: profile field %q", ErrAgentProfileBadRequest, field)
	}
	v := norm(value)
	if err := CheckMaxRunes(field, v, max); err != nil {
		return "", err
	}
	return v, nil
}
