package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

const autoGroupPrefix = "topic_auto_group:"

// The settings primary key keeps the project list and group SSE snapshots in one query.
const groupProjectColumns = `p.id,p.name,p.path,p.created_at,p.topic_groups_json,COALESCE(json_extract(CASE WHEN json_valid(s.value) THEN s.value END,'$.enabled'),0)`
const groupProjectFrom = ` FROM projects p LEFT JOIN settings s ON s.key='` + autoGroupPrefix + `'||p.id`
const groupProjectByID = "SELECT " + groupProjectColumns + groupProjectFrom + " WHERE p.id=?"

func scanGroupProject(row scanner) (Project, error) {
	var p Project
	var created string
	err := row.Scan(&p.ID, &p.Name, &p.Path, &created, groupList{&p.TopicGroups}, &p.AutoGroupEnabled)
	if errors.Is(err, sql.ErrNoRows) {
		return p, ErrNotFound
	}
	p.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	return p, err
}

func (s *Store) AutoGroupProject(ctx context.Context, id string) (Project, error) {
	return scanGroupProject(s.db.QueryRowContext(ctx, groupProjectByID, id))
}

type AutoGroupConfig struct {
	Enabled bool   `json:"enabled"`
	AgentID string `json:"agentId"`
}

func (s *Store) GetAutoGroup(ctx context.Context, id string) (AutoGroupConfig, error) {
	var c AutoGroupConfig
	var raw string
	err := s.db.QueryRowContext(ctx, "SELECT COALESCE(s.value,'{}')"+groupProjectFrom+" WHERE p.id=?", id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return c, ErrNotFound
	}
	if err != nil {
		return c, err
	}
	err = json.Unmarshal([]byte(raw), &c)
	return c, err
}

func (s *Store) SetAutoGroup(ctx context.Context, id string, c AutoGroupConfig) error {
	if !c.Enabled {
		if _, err := s.AutoGroupProject(ctx, id); err != nil {
			return err
		}
		return s.DeleteSetting(ctx, autoGroupPrefix+id)
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at)
SELECT ?,?,? FROM projects WHERE id=?
ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, autoGroupPrefix+id, string(raw), formatSortableTimestamp(time.Now()), id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n == 0 {
		return ErrNotFound
	}
	return err
}

func (s *Store) AutoGroupCandidates(ctx context.Context, id string, ids []string) ([]Topic, error) {
	return autoCandidates(ctx, s.db, id, ids)
}

func autoCandidates(ctx context.Context, q queryRunner, id string, ids []string) ([]Topic, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(ids)+1)
	for _, tid := range ids {
		args = append(args, tid)
	}
	rows, err := q.QueryContext(ctx, `SELECT id,title,title_source FROM topics t WHERE id IN (`+placeholders(len(ids))+`)
AND archived_at='' AND group_name='' AND external_key='' AND schedule_id='' AND NOT `+subtopicPredicateSQL+` AND `+primaryProject+"=?", append(args, id)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Topic
	for rows.Next() {
		var t Topic
		if err := rows.Scan(&t.ID, &t.Title, &t.TitleSource); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ApplyAutoGroups drops stale suggestions individually, preserving strict manual conflict handling.
func (s *Store) ApplyAutoGroups(ctx context.Context, id string, assignments []Assignment, titles map[string]string) (GroupResult, error) {
	out := GroupResult{Source: "auto", Updated: []Assignment{}}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	out.Project, err = scanGroupProject(tx.QueryRowContext(ctx, groupProjectByID, id))
	if err != nil || !out.Project.AutoGroupEnabled {
		return out, err
	}
	ids := make([]string, 0, len(assignments))
	for _, a := range assignments {
		ids = append(ids, a.TopicID)
	}
	topics, err := autoCandidates(ctx, tx, id, ids)
	if err != nil {
		return out, err
	}
	valid := map[string]bool{}
	for _, t := range topics {
		if title, ok := titles[t.ID]; ok && title == t.Title {
			valid[t.ID] = true
		}
	}
	groups := out.Project.TopicGroups
	existing := make(map[string]bool, len(groups))
	for _, group := range groups {
		existing[group] = true
	}
	for _, a := range assignments {
		if !valid[a.TopicID] || !existing[a.GroupName] {
			continue
		}
		delete(valid, a.TopicID)
		out.Updated = append(out.Updated, Assignment{TopicID: a.TopicID, GroupName: a.GroupName})
		out.Previous.Assignments = append(out.Previous.Assignments, Assignment{TopicID: a.TopicID, Expected: &a.GroupName})
	}
	if err := s.persistGroupChangesTx(ctx, tx, id, groups, groups, out.Updated); err != nil {
		return out, err
	}
	return out, tx.Commit()
}
