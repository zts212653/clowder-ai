package memory

import (
	"context"
	"database/sql"
	"errors"
	"testing"
)

func TestManualArchiveRestore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	save := func() Memory {
		m, err := svc.Save(ctx, Actor{}, Input{Scope: ScopeGlobal, Kind: KindFact, Text: "SQLite archive example"})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := save()
	if err := svc.Archive(ctx, m.ID, m.Version); err != nil {
		t.Fatal(err)
	}
	active, err := svc.Search(ctx, Actor{}, Query{Query: "SQLite"})
	must(t, err == nil && len(active) == 0, "search %v %v", active, err)
	archived, err := svc.ListArchived(ctx, "SQLite", ScopeGlobal)
	must(t, err == nil && len(archived) == 1 && archived[0].ID == m.ID, "archive %v %v", archived, err)
	err = svc.Restore(ctx, m.ID, m.Version)
	must(t, errors.Is(err, ErrVersionConflict), "stale restore %v", err)
	if err := svc.Restore(ctx, m.ID, archived[0].Version); err != nil {
		t.Fatal(err)
	}
	items, err := svc.ListItems(ctx, "SQLite", "")
	must(t, err == nil && len(items) == 1 && items[0].Text == m.Text, "restore %v %v", items, err)
	if err := svc.Archive(ctx, m.ID, items[0].Version); err != nil {
		t.Fatal(err)
	}
	other := save()
	if err := svc.DeleteItem(ctx, other.ID); err != nil {
		t.Fatal(err)
	}
	err = svc.Restore(ctx, other.ID, other.Version+1)
	must(t, errors.Is(err, ErrNotFound), "forgotten %v", err)
	err = svc.Restore(ctx, m.ID, items[0].Version+1)
	must(t, errors.Is(err, ErrDenied), "fence %v", err)
}
func TestRollbackDreamVersion(t *testing.T) {
	t.Parallel()
	for _, tc := range []string{"unchanged", "edited", "unversioned"} {
		t.Run(tc, func(t *testing.T) {
			ctx := context.Background()
			svc := openSvc(t, t.TempDir())
			before, err := svc.Save(ctx, Actor{}, Input{Scope: ScopeGlobal, Kind: KindFact, Text: "Original SQLite preference"})
			if err != nil {
				t.Fatal(err)
			}
			var run DreamRunView
			after := before
			after.Text = "Consolidated SQLite preference"
			err = svc.write(ctx, func(tx *sql.Tx) error {
				if err := svc.put(ctx, tx, &after); err != nil {
					return err
				}
				if tc == "unversioned" {
					after.Version = 0
				}
				var e error
				run, e = svc.recordDream(ctx, tx, before.Scope, before.Owner, "manual", "", []dreamChange{{Before: before, After: after}})
				return e
			})
			if err != nil {
				t.Fatal(err)
			}
			want, skip := after.Text, 1
			if tc == "edited" {
				want = "Human SQLite correction"
				if err := svc.UpdateItem(ctx, before.ID, want, before.Kind); err != nil {
					t.Fatal(err)
				}
			} else if tc == "unchanged" {
				want, skip = before.Text, 0
			}
			runs, err := svc.ListDreams(ctx)
			must(t, err == nil && len(runs) == 1 && runs[0].RestorableCount == 1-skip, "list %+v %v", runs, err)
			detail, err := svc.GetDreamDetail(ctx, run.ID)
			must(t, err == nil && len(detail.Changes) == 1 && detail.Changes[0].Restorable == (skip == 0) && (skip == 0 || detail.Changes[0].Unavailable == "modified"), "detail %+v %v", detail, err)
			res, err := svc.RollbackDream(ctx, run.ID)
			must(t, err == nil && res.Skipped == skip && res.Restored == 1-skip, "rollback %+v %v", res, err)
			items, err := svc.ListItems(ctx, "", "")
			must(t, err == nil && len(items) == 1 && items[0].Text == want, "items %+v %v", items, err)
		})
	}
}

func TestProjectMixedDreamRollback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := openSvc(t, t.TempDir())
	actor := Actor{Project: t.TempDir()}
	var changes []dreamChange
	for _, text := range []string{"SQLite project", "Redis project"} {
		m, err := svc.Save(ctx, actor, Input{Scope: ScopeProject, Kind: KindFact, Text: text})
		if err != nil {
			t.Fatal(err)
		}
		changes = append(changes, dreamChange{Before: m, After: m})
	}
	var run DreamRunView
	err := svc.write(ctx, func(tx *sql.Tx) error {
		for i := range changes {
			after := &changes[i].After
			after.Text += " condensed"
			if err := svc.put(ctx, tx, after); err != nil {
				return err
			}
		}
		var e error
		run, e = svc.recordDream(ctx, tx, ScopeProject, changes[0].Before.Owner, "manual", "", changes)
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.UpdateItem(ctx, changes[1].Before.ID, "Human Redis edit", KindFact); err != nil {
		t.Fatal(err)
	}
	runs, err := svc.ListDreams(ctx)
	must(t, err == nil && len(runs) == 1 && runs[0].RestorableCount == 1, "mixed list %+v %v", runs, err)
	res, err := svc.RollbackDream(ctx, run.ID)
	must(t, err == nil && res.Restored == 1 && res.Skipped == 1, "mixed rollback %+v %v", res, err)
	items, err := svc.ListVisibleItems(ctx, "", ScopeProject, actor)
	got := map[string]string{}
	for _, item := range items {
		got[item.ID] = item.Text
	}
	must(t, err == nil && got[changes[0].Before.ID] == "SQLite project" && got[changes[1].Before.ID] == "Human Redis edit", "project %+v %v", items, err)
}
