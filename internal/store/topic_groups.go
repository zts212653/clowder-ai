package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"
)

type groupList struct{ dest *[]string }

func (g groupList) Scan(src any) error {
	raw, ok := src.(string)
	if !ok {
		return errors.New("invalid project group list")
	}
	return json.Unmarshal([]byte(raw), g.dest)
}

const NoProjectGroupID = "__none__"
const freeGroupsKey = "unassigned_topic_groups"
const freeGroupsQuery = "SELECT COALESCE((SELECT value FROM settings WHERE key=?), '[]')"

func (s *Store) ListUnassignedTopicGroups(ctx context.Context) ([]string, error) {
	var names []string
	err := s.db.QueryRowContext(ctx, freeGroupsQuery, freeGroupsKey).Scan(groupList{&names})
	return names, err
}

const primaryProject = "(SELECT tp.project_id FROM topic_projects tp JOIN projects p ON p.id=tp.project_id WHERE tp.topic_id=t.id ORDER BY tp.position,tp.added_at,p.name LIMIT 1)"

var ErrInvalidGroupName = errors.New("Invalid group name")
var ErrGroupConflict = errors.New("Group changed or name already exists")

type Assignment struct {
	TopicID   string  `json:"topicId"`
	GroupName string  `json:"groupName"`
	Expected  *string `json:"expectedGroupName,omitempty"`
}
type GroupChanges struct {
	Add           []string     `json:"addGroups,omitempty"`
	Remove        []string     `json:"removeGroups,omitempty"`
	Assignments   []Assignment `json:"assignments,omitempty"`
	Order         []string     `json:"order,omitempty"`
	ExpectedOrder *[]string    `json:"expectedOrder,omitempty"`
}
type GroupResult struct {
	Source   string       `json:"source,omitempty"`
	Project  Project      `json:"project"`
	Updated  []Assignment `json:"updatedTopics"`
	Previous GroupChanges `json:"previous"`
}

// ReplaceGroup is set for rename and dissolution, including archived topics.
type GroupOperation struct {
	GroupChanges
	ReplaceGroup, Replacement string
}

func (s *Store) ChangeGroups(ctx context.Context, id string, op GroupOperation) (GroupResult, error) {
	var out GroupResult
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return out, err
	}
	defer tx.Rollback()

	p := &out.Project
	if id == NoProjectGroupID {
		p.ID = id
		err = tx.QueryRowContext(ctx, freeGroupsQuery, freeGroupsKey).Scan(groupList{&p.TopicGroups})
	} else {
		*p, err = scanGroupProject(tx.QueryRowContext(ctx, groupProjectByID, id))
	}
	if err != nil {
		return out, err
	}

	before := slices.Clone(p.TopicGroups)
	noop, err := applyGroupListOperation(p, &op, &out.Previous, before)
	if err != nil {
		return out, err
	}
	if noop {
		out.Updated = []Assignment{}
		return out, nil
	}

	current, err := loadProjectTopicGroupsTx(ctx, tx, id, &op)
	if err != nil {
		return out, err
	}
	updated, err := resolveGroupAssignments(p.TopicGroups, op, current, &out.Previous)
	if err != nil {
		return out, err
	}
	out.Updated = updated

	if err = s.persistGroupChangesTx(ctx, tx, id, before, p.TopicGroups, out.Updated); err != nil {
		return out, err
	}
	return out, tx.Commit()
}

func applyGroupListOperation(p *Project, op *GroupOperation, prev *GroupChanges, before []string) (bool, error) {
	if op.ExpectedOrder != nil && !slices.Equal(before, *op.ExpectedOrder) {
		return false, ErrGroupConflict
	}
	if op.ReplaceGroup != "" {
		if op.ReplaceGroup == op.Replacement {
			if !slices.Contains(before, op.ReplaceGroup) {
				return false, ErrGroupConflict
			}
			return true, nil
		}
		op.Remove = []string{op.ReplaceGroup}
		if op.Replacement != "" {
			op.Add = []string{op.Replacement}
			op.Order = slices.Clone(before)
			if i := slices.Index(before, op.ReplaceGroup); i >= 0 {
				op.Order[i] = op.Replacement
			}
		}
	}
	for _, name := range op.Remove {
		i := slices.Index(p.TopicGroups, name)
		if i < 0 {
			return false, ErrGroupConflict
		}
		p.TopicGroups = slices.Delete(p.TopicGroups, i, i+1)
		prev.Add = append(prev.Add, name)
	}
	for _, raw := range op.Add {
		name := strings.TrimSpace(raw)
		if name == "" || utf8.RuneCountInString(name) > 60 {
			return false, ErrInvalidGroupName
		}
		if slices.Contains(p.TopicGroups, name) {
			return false, ErrGroupConflict
		}
		p.TopicGroups = append(p.TopicGroups, name)
		prev.Remove = append(prev.Remove, name)
	}
	if op.Order != nil {
		if len(op.Order) != len(p.TopicGroups) {
			return false, ErrGroupConflict
		}
		for _, n := range p.TopicGroups {
			if !slices.Contains(op.Order, n) {
				return false, ErrGroupConflict
			}
		}
		p.TopicGroups = op.Order
	}
	if !slices.Equal(before, p.TopicGroups) {
		prev.Order = before
		prev.ExpectedOrder = &p.TopicGroups
	}
	return false, nil
}

func loadProjectTopicGroupsTx(ctx context.Context, tx *sql.Tx, projectID string, op *GroupOperation) (map[string]string, error) {
	var primary any = projectID
	if projectID == NoProjectGroupID {
		primary = nil
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,group_name,external_key FROM topics t WHERE "+primaryProject+" IS ?", primary)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	current := map[string]string{}
	for rows.Next() {
		var tid, name, key string
		if err = rows.Scan(&tid, &name, &key); err != nil {
			return nil, err
		}
		if key == CompanionTopicExternalKey || (projectID == NoProjectGroupID && IsExternalPeerTopicKey(key)) {
			continue
		}
		current[tid] = name
		if op.ReplaceGroup != "" && name == op.ReplaceGroup {
			op.Assignments = append(op.Assignments, Assignment{TopicID: tid, GroupName: op.Replacement})
		}
	}
	return current, rows.Err()
}

func resolveGroupAssignments(validGroups []string, op GroupOperation, current map[string]string, prev *GroupChanges) ([]Assignment, error) {
	updated := []Assignment{}
	for _, a := range op.Assignments {
		old, ok := current[a.TopicID]
		if !ok || a.Expected != nil && old != *a.Expected {
			return nil, ErrGroupConflict
		}
		delete(current, a.TopicID)
		a.GroupName = strings.TrimSpace(a.GroupName)
		if a.GroupName != "" && !slices.Contains(validGroups, a.GroupName) {
			return nil, ErrGroupConflict
		}
		if old == a.GroupName {
			continue
		}
		prev.Assignments = append(prev.Assignments, Assignment{a.TopicID, old, &a.GroupName})
		a.Expected = nil
		updated = append(updated, a)
	}
	for _, n := range current {
		if slices.Contains(op.Remove, n) {
			return nil, ErrGroupConflict
		}
	}
	return updated, nil
}

func (s *Store) persistGroupChangesTx(ctx context.Context, tx *sql.Tx, projectID string, before, after []string, updated []Assignment) error {
	if !slices.Equal(before, after) {
		data, err := json.Marshal(after)
		if err != nil {
			return err
		}
		if projectID == NoProjectGroupID {
			_, err = tx.ExecContext(ctx, upsertSettingSQL, freeGroupsKey, string(data), formatSortableTimestamp(s.nowUTC()))
		} else {
			_, err = tx.ExecContext(ctx, "UPDATE projects SET topic_groups_json=? WHERE id=?", string(data), projectID)
		}
		if err != nil {
			return err
		}
	}
	for _, a := range updated {
		if _, err := tx.ExecContext(ctx, "UPDATE topics SET group_name=? WHERE id=?", a.GroupName, a.TopicID); err != nil {
			return err
		}
	}
	return nil
}
