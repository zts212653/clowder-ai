package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestAutoGroupSettingsAndStaleBatch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(filepath.Join(t.TempDir(), "groups.db"))
	must(err)
	defer s.Close()
	p, err := s.EnsureProject(ctx, "A", t.TempDir())
	must(err)
	q, err := s.EnsureProject(ctx, "B", t.TempDir())
	must(err)
	cfg, err := s.GetAutoGroup(ctx, p.ID)
	must(err)
	if cfg.Enabled {
		t.Fatal(cfg)
	}
	cfg = AutoGroupConfig{Enabled: true, AgentID: "agent"}
	must(s.SetAutoGroup(ctx, p.ID, cfg))
	got, err := s.GetAutoGroup(ctx, p.ID)
	must(err)
	if got != cfg {
		t.Fatal(got)
	}
	projects, err := s.ListProjects(ctx)
	must(err)
	if !projects[0].AutoGroupEnabled || projects[1].AutoGroupEnabled {
		t.Fatal(projects)
	}
	_, err = s.ChangeGroups(ctx, p.ID, GroupOperation{GroupChanges: GroupChanges{Add: []string{"A", "B"}}})
	must(err)
	var assignments []Assignment
	titles := map[string]string{}
	add := func(project string, topic Topic) string {
		v, err := s.CreateTopic(ctx, topic, []string{project})
		must(err)
		titles[v.ID] = v.Title
		assignments = append(assignments, Assignment{TopicID: v.ID, GroupName: "A"})
		return v.ID
	}
	parent, err := s.CreateTopic(ctx, Topic{Title: "parent"}, []string{p.ID})
	must(err)
	child := add(p.ID, Topic{Title: "child", SourceTopicID: parent.ID})
	valid := add(p.ID, Topic{Title: "valid"})
	candidates, err := s.AutoGroupCandidates(ctx, p.ID, []string{valid, child})
	must(err)
	if len(candidates) != 1 || candidates[0].ID != valid {
		t.Fatal(candidates)
	}
	add(p.ID, Topic{Title: "archived", Archived: true})
	add(p.ID, Topic{Title: "companion", ExternalKey: CompanionTopicExternalKey})
	add(q.ID, Topic{Title: "moved"})
	changed := add(p.ID, Topic{Title: "changed"})
	titles[changed] = "old"
	manual := add(p.ID, Topic{Title: "manual"})
	_, err = s.ChangeGroups(ctx, p.ID, GroupOperation{GroupChanges: GroupChanges{Assignments: []Assignment{{TopicID: manual, GroupName: "B"}}}})
	must(err)
	add(p.ID, Topic{Title: "removed"})
	assignments[len(assignments)-1].GroupName = "removed"
	out, err := s.ApplyAutoGroups(ctx, p.ID, assignments, titles)
	must(err)
	if out.Source != "auto" || len(out.Updated) != 1 || out.Updated[0].TopicID != valid {
		t.Fatal(out)
	}
	undo, err := s.ChangeGroups(ctx, p.ID, GroupOperation{GroupChanges: out.Previous})
	must(err)
	if len(undo.Updated) != 1 || undo.Updated[0].GroupName != "" {
		t.Fatal(undo)
	}
	v, err := s.GetTopic(ctx, manual)
	must(err)
	if v.GroupName != "B" {
		t.Fatal(v)
	}
	checkRemoved := func() {
		raw, err := s.GetSetting(ctx, "topic_auto_group:"+p.ID)
		must(err)
		if raw != "" {
			t.Fatal(raw)
		}
	}
	must(s.SetAutoGroup(ctx, p.ID, AutoGroupConfig{}))
	checkRemoved()
	must(s.SetAutoGroup(ctx, p.ID, cfg))
	must(s.DeleteProject(ctx, p.ID))
	checkRemoved()
	if err := s.SetAutoGroup(ctx, p.ID, cfg); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
