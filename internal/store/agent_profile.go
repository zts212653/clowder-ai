package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

// ErrAgentProfileLocked is returned when an agent attempts to overwrite a locked member profile.
var ErrAgentProfileLocked = errors.New("该成员画像已锁定，仅人类可修改")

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
		p.UpdatedAt == ""
}

func truncateProfileRunes(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	r := []rune(s)
	return strings.TrimSpace(string(r[:maxRunes]))
}

func normalizeSingleLine(s string, maxRunes int) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.Join(strings.Fields(s), " ")
	return truncateProfileRunes(s, maxRunes)
}

func normalizeMultiline(s string, maxRunes int) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	lines := strings.Split(s, "\n")
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		if t := strings.TrimSpace(line); t != "" {
			kept = append(kept, t)
		}
	}
	return truncateProfileRunes(strings.Join(kept, "\n"), maxRunes)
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
	return p
}

func unmarshalAgentProfile(raw string) AgentProfile {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "{}" || raw == "null" {
		return DefaultAgentProfile()
	}
	var wire struct {
		Summary     string   `json:"summary"`
		Strengths   string   `json:"strengths"`
		Cautions    string   `json:"cautions"`
		Personality string   `json:"personality"`
		Moments     string   `json:"moments"`
		AutoUpdate  *bool    `json:"autoUpdate"`
		Sources     []string `json:"sources"`
		UpdatedAt   string   `json:"updatedAt"`
	}
	if err := json.Unmarshal([]byte(raw), &wire); err != nil {
		return DefaultAgentProfile()
	}
	auto := true
	if wire.AutoUpdate != nil {
		auto = *wire.AutoUpdate
	}
	return NormalizeAgentProfile(AgentProfile{
		Summary:     wire.Summary,
		Strengths:   wire.Strengths,
		Cautions:    wire.Cautions,
		Personality: wire.Personality,
		Moments:     wire.Moments,
		AutoUpdate:  auto,
		Sources:     wire.Sources,
		UpdatedAt:   wire.UpdatedAt,
	})
}

func marshalAgentProfile(p AgentProfile) string {
	p = NormalizeAgentProfile(p)
	b, err := json.Marshal(p)
	if err != nil {
		return "{}"
	}
	return string(b)
}

// UpdateAgentProfile applies a selective patch to an agent's collaboration profile.
// Agent writes (patch.ByAgent == true) are rejected with ErrAgentProfileLocked when AutoUpdate is false.
func (s *Store) UpdateAgentProfile(ctx context.Context, id string, patch AgentProfilePatch) (Agent, error) {
	existing, err := s.GetAgent(ctx, id)
	if err != nil {
		return Agent{}, err
	}
	cur := existing.Profile
	if patch.ByAgent && !cur.AutoUpdate {
		return Agent{}, ErrAgentProfileLocked
	}

	next := cur
	contentChanged := false

	if patch.Clear {
		if !patch.ByAgent {
			next.Summary = ""
		}
		next.Strengths = ""
		next.Cautions = ""
		next.Personality = ""
		next.Moments = ""
		next.Sources = []string{}
		if !next.HasContent() {
			next.UpdatedAt = ""
		} else if cur.Strengths != "" || cur.Cautions != "" || cur.Personality != "" || cur.Moments != "" || len(cur.Sources) > 0 {
			next.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		}
	} else {
		if patch.Summary != nil {
			// Protect an existing role summary during agent auto-updates so
			// human-defined team roles stay intact while dynamic traits evolve.
			if !patch.ByAgent || next.Summary == "" {
				val := normalizeSingleLine(*patch.Summary, AgentProfileSummaryMaxRunes)
				if val != next.Summary {
					next.Summary = val
					contentChanged = true
				}
			}
		}
		if patch.Strengths != nil {
			val := normalizeMultiline(*patch.Strengths, AgentProfileStrengthsMaxRunes)
			if val != next.Strengths {
				next.Strengths = val
				contentChanged = true
			}
		}
		if patch.Cautions != nil {
			val := normalizeMultiline(*patch.Cautions, AgentProfileCautionsMaxRunes)
			if val != next.Cautions {
				next.Cautions = val
				contentChanged = true
			}
		}
		if patch.Personality != nil {
			val := normalizeMultiline(*patch.Personality, AgentProfilePersonalityMaxRunes)
			if val != next.Personality {
				next.Personality = val
				contentChanged = true
			}
		}
		if patch.Moments != nil {
			val := normalizeMultiline(*patch.Moments, AgentProfileMomentsMaxRunes)
			if val != next.Moments {
				next.Moments = val
				contentChanged = true
			}
		}
		if patch.Sources != nil {
			next.Sources = normalizeProfileSources(*patch.Sources)
			contentChanged = true
		}
		if contentChanged {
			if next.HasContent() {
				next.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			} else {
				next.Sources = []string{}
				next.UpdatedAt = ""
			}
		}
	}

	if patch.AutoUpdate != nil && !patch.ByAgent {
		next.AutoUpdate = *patch.AutoUpdate
	}

	next = NormalizeAgentProfile(next)
	now := time.Now().UTC()
	_, err = s.db.ExecContext(ctx, `
		UPDATE agents SET profile_json = ?, updated_at = ?
		WHERE id = ?`,
		marshalAgentProfile(next), formatSortableTimestamp(now), existing.ID,
	)
	if err != nil {
		return Agent{}, err
	}
	existing.Profile = next
	existing.UpdatedAt = now
	return existing, nil
}
