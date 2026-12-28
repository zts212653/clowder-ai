package store

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
)

func TestManualGroups(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(t.TempDir(), "groups.db")
	s, err := Open(path)
	must(err)
	p, err := s.EnsureProject(ctx, "A", t.TempDir())
	must(err)
	q, err := s.EnsureProject(ctx, "B", t.TempDir())
	must(err)
	for _, sql := range []string{"ALTER TABLE projects DROP COLUMN topic_groups_json", "ALTER TABLE topics DROP COLUMN group_name"} {
		_, err = s.db.Exec(sql)
		must(err)
	}
	s.Close()
	s, err = Open(path)
	must(err)
	add := GroupOperation{GroupChanges: GroupChanges{Add: []string{" Alpha "}}}
	_, err = s.ChangeGroups(ctx, p.ID, add)
	must(err)
	s.Close()
	s, err = Open(path)
	must(err)
	defer s.Close()
	projects, err := s.ListProjects(ctx)
	must(err)
	if !reflect.DeepEqual(projects[0].TopicGroups, []string{"Alpha"}) {
		t.Fatal(projects)
	}
	if _, err = s.ChangeGroups(ctx, p.ID, add); !errors.Is(err, ErrGroupConflict) {
		t.Fatal(err)
	}
	create := func(topic Topic, pid string) Topic {
		v, err := s.CreateTopic(ctx, topic, []string{pid})
		must(err)
		return v
	}
	a := create(Topic{Title: "a", Pinned: true}, p.ID)
	b := create(Topic{Title: "b", Archived: true}, p.ID)
	daily := create(Topic{Title: "daily", ExternalKey: CompanionTopicExternalKey}, p.ID)
	other := create(Topic{Title: "other"}, q.ID)
	get := func(id string) Topic { v, err := s.GetTopic(ctx, id); must(err); return v }
	apply := func(ids ...string) (GroupResult, error) {
		op := GroupOperation{}
		for _, id := range ids {
			op.Assignments = append(op.Assignments, Assignment{TopicID: id, GroupName: "Alpha"})
		}
		return s.ChangeGroups(ctx, p.ID, op)
	}
	for _, id := range []string{daily.ID, other.ID, "missing"} {
		if _, err = apply(a.ID, id); err == nil || get(a.ID).GroupName != "" {
			t.Fatal("partial move", id)
		}
	}
	moved, err := apply(a.ID, b.ID)
	must(err)
	_, err = s.ChangeGroups(ctx, p.ID, GroupOperation{ReplaceGroup: "Alpha", Replacement: "Release"})
	must(err)
	for _, old := range []Topic{a, b} {
		v := get(old.ID)
		if v.GroupName != "Release" || v.Pinned != old.Pinned || v.Archived != old.Archived || !v.LastActivityAt.Equal(old.LastActivityAt) {
			t.Fatal(v)
		}
	}
	hits, err := s.Search(ctx, SearchOptions{Query: "Release"})
	must(err)
	if len(hits.Topics) != 2 {
		t.Fatal(hits)
	}
	if _, err = s.ChangeGroups(ctx, p.ID, GroupOperation{GroupChanges: moved.Previous}); !errors.Is(err, ErrGroupConflict) {
		t.Fatal(err)
	}
	dissolved, err := s.ChangeGroups(ctx, p.ID, GroupOperation{ReplaceGroup: "Release"})
	must(err)
	if get(b.ID).GroupName != "" {
		t.Fatal("archived group retained")
	}
	_, err = s.ChangeGroups(ctx, p.ID, GroupOperation{GroupChanges: dissolved.Previous})
	must(err)
	for _, ids := range [][]string{{p.ID, q.ID}, {q.ID, p.ID}} {
		v, err := s.SetTopicProjects(ctx, a.ID, ids)
		must(err)
		if (v.GroupName == "Release") != (ids[0] == p.ID) {
			t.Fatal(v)
		}
	}
	free, err := s.CreateTopic(ctx, Topic{Title: "Free", Archived: true}, nil)
	must(err)
	change := func(op GroupOperation) GroupResult {
		t.Helper()
		r, err := s.ChangeGroups(ctx, NoProjectGroupID, op)
		must(err)
		return r
	}
	change(GroupOperation{GroupChanges: GroupChanges{Add: []string{"A", "B"}, Assignments: []Assignment{{TopicID: free.ID, GroupName: "A"}}}})
	change(GroupOperation{GroupChanges: GroupChanges{Order: []string{"B", "A"}}})
	change(GroupOperation{ReplaceGroup: "A", Replacement: "C"})
	names, err := s.ListUnassignedTopicGroups(ctx)
	must(err)
	if !reflect.DeepEqual(names, []string{"B", "C"}) || get(free.ID).GroupName != "C" {
		t.Fatal(names)
	}
	for _, key := range []string{CompanionTopicExternalKey, "clowder:friend:peer", "clowder:friend-thread:thread", "clowder:group:group", ""} {
		id := b.ID
		if key == CompanionTopicExternalKey {
			_, err = s.SetTopicProjects(ctx, daily.ID, nil)
			must(err)
			id = daily.ID
		} else if key != "" {
			v, err := s.CreateTopic(ctx, Topic{Title: key, ExternalKey: key}, nil)
			must(err)
			id = v.ID
		}
		_, err = s.ChangeGroups(ctx, NoProjectGroupID, GroupOperation{GroupChanges: GroupChanges{Assignments: []Assignment{{TopicID: id, GroupName: "C"}}}})
		if !errors.Is(err, ErrGroupConflict) {
			t.Fatal(key, err)
		}
	}
	undo := change(GroupOperation{ReplaceGroup: "C"})
	if get(free.ID).GroupName != "" {
		t.Fatal("archived free topic retained group")
	}
	change(GroupOperation{GroupChanges: undo.Previous})
	v, err := s.SetTopicProjects(ctx, free.ID, []string{p.ID})
	must(err)
	if v.GroupName != "" {
		t.Fatal(v)
	}
	v, err = s.SetTopicProjects(ctx, a.ID, nil)
	must(err)
	if v.GroupName != "" {
		t.Fatal(v)
	}
	must(s.DeleteProject(ctx, p.ID))
	if get(b.ID).GroupName != "" {
		t.Fatal("deleted project retained")
	}
}
