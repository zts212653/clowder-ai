package scheduler

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

type paseoScheduleFile struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Prompt  string `json:"prompt"`
	Status  string `json:"status"`
	Cadence struct {
		Type       string `json:"type"`
		Expression string `json:"expression"`
		Timezone   string `json:"timezone"`
	} `json:"cadence"`
	Target struct {
		Type   string `json:"type"`
		Config struct {
			Provider string `json:"provider"`
			Cwd      string `json:"cwd"`
		} `json:"config"`
	} `json:"target"`
}

// PaseoSchedulePreview describes a schedule discovered in ~/.paseo/schedules/*.json.
type PaseoSchedulePreview struct {
	PaseoID         string   `json:"paseoId"`
	Name            string   `json:"name"`
	CronExpr        string   `json:"cronExpr"`
	Timezone        string   `json:"timezone"`
	Prompt          string   `json:"prompt"`
	ProjectPaths    []string `json:"projectPaths"`
	AgentIDs        []string `json:"agentIds"`
	Enabled         bool     `json:"enabled"`
	AlreadyImported bool     `json:"alreadyImported"`
}

func DefaultPaseoSchedulesDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".paseo", "schedules")
}

func matchAgentForProvider(provider string, agents []store.Agent) string {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p == "" {
		return ""
	}
	for _, a := range agents {
		if strings.ToLower(a.ID) == p || strings.ToLower(a.Adapter) == p {
			return a.ID
		}
	}
	return ""
}

// ScanPaseoSchedules reads ~/.paseo/schedules/*.json without mutating them.
func ScanPaseoSchedules(ctx context.Context, st *store.Store, dir string) ([]PaseoSchedulePreview, error) {
	if strings.TrimSpace(dir) == "" {
		dir = DefaultPaseoSchedulesDir()
	}
	if dir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	existingNames := map[string]bool{}
	if existing, lErr := st.ListSchedules(ctx); lErr == nil {
		for _, sc := range existing {
			existingNames[strings.TrimSpace(sc.Name)] = true
		}
	}
	agents, _ := st.ListAgents(ctx)

	var out []PaseoSchedulePreview
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		raw, rErr := os.ReadFile(filepath.Join(dir, entry.Name()))
		if rErr != nil {
			continue
		}
		var pf paseoScheduleFile
		if jErr := json.Unmarshal(raw, &pf); jErr != nil {
			continue
		}
		if strings.ToLower(strings.TrimSpace(pf.Cadence.Type)) != "cron" {
			continue
		}
		if _, cErr := ParseCron(pf.Cadence.Expression); cErr != nil {
			continue
		}
		name := strings.TrimSpace(pf.Name)
		if name == "" {
			name = strings.TrimSuffix(entry.Name(), ".json")
		}
		tz := strings.TrimSpace(pf.Cadence.Timezone)
		if tz == "" {
			tz = "Asia/Shanghai"
		}
		var paths []string
		if cwd := strings.TrimSpace(pf.Target.Config.Cwd); cwd != "" {
			paths = []string{cwd}
		}
		var agentIDs []string
		if aid := matchAgentForProvider(pf.Target.Config.Provider, agents); aid != "" {
			agentIDs = []string{aid}
		}
		out = append(out, PaseoSchedulePreview{
			PaseoID:         pf.ID,
			Name:            name,
			CronExpr:        strings.TrimSpace(pf.Cadence.Expression),
			Timezone:        tz,
			Prompt:          strings.TrimSpace(pf.Prompt),
			ProjectPaths:    paths,
			AgentIDs:        agentIDs,
			Enabled:         strings.ToLower(strings.TrimSpace(pf.Status)) != "paused",
			AlreadyImported: existingNames[name],
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// ImportPaseoSchedules imports any un-imported Paseo cron schedules into Clowder's schedules table.
func ImportPaseoSchedules(ctx context.Context, st *store.Store, dir string) ([]store.Schedule, int, error) {
	previews, err := ScanPaseoSchedules(ctx, st, dir)
	if err != nil {
		return nil, 0, err
	}
	now := time.Now().UTC()
	var imported []store.Schedule
	skipped := 0
	for _, p := range previews {
		if p.AlreadyImported {
			skipped++
			continue
		}
		var nextPtr *time.Time
		if p.Enabled {
			if next, nErr := ComputeNextRun(p.CronExpr, p.Timezone, now); nErr == nil && !next.IsZero() {
				nextPtr = &next
			}
		}
		created, cErr := st.CreateSchedule(ctx, store.Schedule{
			Name:         p.Name,
			CronExpr:     p.CronExpr,
			Timezone:     p.Timezone,
			Prompt:       p.Prompt,
			AgentIDs:     p.AgentIDs,
			ProjectPaths: p.ProjectPaths,
			TopicMode:    store.ScheduleTopicReuse,
			FreshSession: true,
			Enabled:      p.Enabled,
			NextRunAt:    nextPtr,
		})
		if cErr != nil {
			return imported, skipped, cErr
		}
		imported = append(imported, created)
	}
	return imported, skipped, nil
}
