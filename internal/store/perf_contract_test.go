package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type sqlQueryRecord struct {
	query string
	args  []any
}

type sqlQueryLog struct {
	mu      sync.Mutex
	records []sqlQueryRecord
}

func (l *sqlQueryLog) record(q string, args []any) {
	l.mu.Lock()
	var cp []any
	if len(args) > 0 {
		cp = make([]any, len(args))
		copy(cp, args)
	}
	l.records = append(l.records, sqlQueryRecord{query: q, args: cp})
	l.mu.Unlock()
}

func (l *sqlQueryLog) reset() {
	l.mu.Lock()
	l.records = nil
	l.mu.Unlock()
}

func (l *sqlQueryLog) snapshot() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]string, len(l.records))
	for i, r := range l.records {
		out[i] = r.query
	}
	return out
}

func (l *sqlQueryLog) snapshotRecords() []sqlQueryRecord {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]sqlQueryRecord, len(l.records))
	copy(out, l.records)
	return out
}

func namedValuesToAny(args []driver.NamedValue) []any {
	if len(args) == 0 {
		return nil
	}
	out := make([]any, len(args))
	for i, nv := range args {
		out[i] = nv.Value
	}
	return out
}

type countingDriver struct {
	base driver.Driver
	log  *sqlQueryLog
}

func (d *countingDriver) Open(name string) (driver.Conn, error) {
	c, err := d.base.Open(name)
	if err != nil {
		return nil, err
	}
	return &countingConn{Conn: c, log: d.log}, nil
}

type countingConn struct {
	driver.Conn
	log *sqlQueryLog
}

func (c *countingConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.log.record(query, namedValuesToAny(args))
	if qc, ok := c.Conn.(driver.QueryerContext); ok {
		return qc.QueryContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

func (c *countingConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	c.log.record(query, nil)
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, query)
	}
	return c.Conn.Prepare(query)
}

var countingDriverSeq atomic.Int64

func wrapStoreWithQueryCounter(t *testing.T, s *Store) *sqlQueryLog {
	t.Helper()
	log := &sqlQueryLog{}
	drvName := fmt.Sprintf("sqlite-count-%d", countingDriverSeq.Add(1))
	sql.Register(drvName, &countingDriver{base: s.db.Driver(), log: log})
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)", filepath.ToSlash(s.path))
	db, err := sql.Open(drvName, dsn)
	if err != nil {
		t.Fatalf("open counting sqlite: %v", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	oldDB := s.db
	s.db = db
	t.Cleanup(func() {
		_ = db.Close()
		_ = oldDB.Close()
		s.db = oldDB
	})
	return log
}

func explainQueryPlan(t *testing.T, s *Store, query string, args ...any) string {
	t.Helper()
	rows, err := s.db.QueryContext(context.Background(), "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN failed: %v\nquery: %s", err, query)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("scan query plan: %v", err)
		}
		lines = append(lines, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows err: %v", err)
	}
	return strings.Join(lines, "\n")
}

func TestListTopicsAndAttentionTopicsNoNPlusOneAndIndexPlan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "scale-200.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	if _, err := st.db.ExecContext(ctx, `PRAGMA synchronous = OFF`); err != nil {
		t.Fatalf("pragma sync off: %v", err)
	}

	// Create 5 projects.
	projs := make([]Project, 5)
	for i := range projs {
		p, err := st.EnsureProject(ctx, fmt.Sprintf("proj-%d", i), t.TempDir())
		if err != nil {
			t.Fatalf("ensure project %d: %v", i, err)
		}
		projs[i] = p
	}

	// Seed 200 active topics (197 idle, 2 needs_reply, 1 error) + 5 archived needs_reply topics.
	const activeCount = 200
	attentionIDs := make([]string, 0, 3)
	for i := 0; i < activeCount; i++ {
		status := TopicIdle
		switch i {
		case 17, 109:
			status = TopicNeedsReply
		case 188:
			status = TopicError
		}
		pIDs := []string{projs[i%len(projs)].ID}
		if i%3 == 0 {
			pIDs = append(pIDs, projs[(i+1)%len(projs)].ID)
		}
		tp, err := st.CreateTopic(ctx, Topic{
			Title:             fmt.Sprintf("Topic %03d", i),
			Status:            status,
			LeadAgentID:       "antigravity",
			PreferredAgentIDs: []string{"codex"},
		}, pIDs)
		if err != nil {
			t.Fatalf("create active topic %d: %v", i, err)
		}
		if status == TopicNeedsReply || status == TopicError {
			attentionIDs = append(attentionIDs, tp.ID)
		}
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    tp.ID,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    "antigravity",
			Content:    fmt.Sprintf("reply %d", i),
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
	}
	for i := 0; i < 5; i++ {
		if _, err := st.CreateTopic(ctx, Topic{
			Title:    fmt.Sprintf("Archived Attention %d", i),
			Status:   TopicNeedsReply,
			Archived: true,
		}, []string{projs[0].ID}); err != nil {
			t.Fatalf("create archived topic %d: %v", i, err)
		}
	}
	if _, err := st.db.ExecContext(ctx, `PRAGMA synchronous = NORMAL`); err != nil {
		t.Fatalf("pragma sync normal: %v", err)
	}

	// Verify EXPLAIN QUERY PLAN uses the indexed paths (no full table scan on topics for attention query,
	// no temp B-tree sort for ListMessagesPage).
	attPlan := explainQueryPlan(
		t, st,
		`SELECT `+topicSelectCols+` FROM topics t WHERE t.archived_at = '' AND t.status IN ('needs_reply', 'error') AND t.external_key NOT LIKE ? `+topicActiveOrderClause,
		GroupTopicExternalKeyPrefix+"%",
	)
	if !strings.Contains(attPlan, "idx_topics_archived_status") {
		t.Fatalf("expected ListAttentionTopics query plan to use idx_topics_archived_status, got:\n%s", attPlan)
	}

	pagePlan := explainQueryPlan(
		t, st,
		`SELECT `+st.messageSelectSQL()+` FROM messages WHERE topic_id = ? AND seq < ? AND channel != ? ORDER BY seq DESC LIMIT ?`,
		attentionIDs[0], int64(50), string(ChannelDM), 21,
	)
	if !strings.Contains(pagePlan, "idx_messages_topic_seq") && !strings.Contains(pagePlan, "sqlite_autoindex_messages") {
		t.Fatalf("expected ListMessagesPage query plan to use topic_id/seq index, got:\n%s", pagePlan)
	}
	if strings.Contains(strings.ToUpper(pagePlan), "USE TEMP B-TREE FOR ORDER BY") {
		t.Fatalf("expected ListMessagesPage to avoid temp B-tree sort, got:\n%s", pagePlan)
	}

	// Explain the statements emitted by the production methods, including the single-ID batch.
	qlog := wrapStoreWithQueryCounter(t, st)
	checkParticipantPlan := func(err error, ids []string) {
		t.Helper()
		queries := qlog.snapshot()
		if err != nil || len(queries) != 1 {
			t.Fatalf("participant lookup for %d IDs: queries=%v err=%v", len(ids), queries, err)
		}
		args := make([]any, len(ids))
		for i, id := range ids {
			args[i] = id
		}
		plan := explainQueryPlan(t, st, queries[0], args...)
		if !strings.Contains(plan, "topic_id=?") || strings.Contains(plan, "idx_messages_sender_created") {
			t.Errorf("participant lookup for %d IDs must use topic_id index:\n%s\n%s", len(ids), queries[0], plan)
		}
	}
	_, err = st.listTopicMessageAgents(ctx, attentionIDs[0])
	checkParticipantPlan(err, attentionIDs[:1])
	for _, n := range []int{1, 2, 3, 200, 500} {
		ids := make([]string, n)
		for i := range ids {
			ids[i] = fmt.Sprintf("topic-%03d", i)
		}
		qlog.reset()
		_, err = st.listTopicMessageAgentsByIDs(ctx, ids)
		checkParticipantPlan(err, ids)
	}

	// Verify GetTopicPublicCompletionActivity uses idx_messages_topic_seq without full-table scans
	// or temp B-tree GROUP BY across single, multi-topic, and multi-batch inputs.
	checkTopicActivityPlan := func(ids []string, wantQueries int) {
		t.Helper()
		qlog.reset()
		_, err := st.GetTopicPublicCompletionActivity(ctx, ids)
		queries := qlog.snapshot()
		if err != nil {
			t.Fatalf("GetTopicPublicCompletionActivity(%d IDs): %v", len(ids), err)
		}
		if len(queries) != wantQueries {
			t.Fatalf("GetTopicPublicCompletionActivity(%d IDs): got %d queries, want %d", len(ids), len(queries), wantQueries)
		}
		for qi, q := range queries {
			start := qi * topicActivityQueryBatchSize
			end := min(start+topicActivityQueryBatchSize, len(ids))
			args := make([]any, 0, (end-start)+len(externalContextTopicKeyPrefixes))
			for _, id := range ids[start:end] {
				args = append(args, id)
			}
			args = append(args, topicScopeFilterArgs()...)
			plan := explainQueryPlan(t, st, q, args...)
			upper := strings.ToUpper(plan)
			if !strings.Contains(plan, "topic_id=?") {
				t.Errorf("GetTopicPublicCompletionActivity(%d IDs, batch %d) must seek messages by topic_id index:\n%s\n%s", len(ids), qi, q, plan)
			}
			for _, bad := range []string{"SCAN M", "SCAN MESSAGES", "IDX_MESSAGES_SENDER_CREATED", "USE TEMP B-TREE FOR GROUP BY"} {
				if strings.Contains(upper, bad) {
					t.Errorf("GetTopicPublicCompletionActivity(%d IDs, batch %d) plan contains forbidden %q:\n%s\n%s", len(ids), qi, bad, q, plan)
				}
			}
		}
	}
	checkTopicActivityPlan(attentionIDs[:1], 1)
	checkTopicActivityPlan(attentionIDs[:3], 1)
	batchIDs := make([]string, 250)
	for i := range batchIDs {
		batchIDs[i] = fmt.Sprintf("probe-topic-%03d", i)
	}
	checkTopicActivityPlan(batchIDs, 2)

	// 1. ListTopics at 200-topic scale must execute constant O(1) queries (3 queries total, 1 topic_projects query).
	qlog.reset()
	allTopics, err := st.ListTopics(ctx)
	if err != nil {
		t.Fatalf("ListTopics: %v", err)
	}
	listQueries := qlog.snapshot()
	if len(allTopics) != activeCount {
		t.Fatalf("expected %d active topics, got %d", activeCount, len(allTopics))
	}
	if len(listQueries) > 4 {
		t.Fatalf("N+1 regression in ListTopics for %d topics: executed %d queries (expected <= 4)", activeCount, len(listQueries))
	}
	topicProjQueries := 0
	for _, q := range listQueries {
		if strings.Contains(q, "topic_projects") {
			topicProjQueries++
		}
	}
	if topicProjQueries != 1 {
		t.Fatalf("expected exactly 1 batched topic_projects query for %d topics, got %d", activeCount, topicProjQueries)
	}
	// Spot-check hydrated projects, unread count, and participants.
	for _, tp := range allTopics {
		if len(tp.Projects) == 0 {
			t.Fatalf("topic %s missing hydrated projects", tp.ID)
		}
		if tp.UnreadCount != 1 {
			t.Fatalf("topic %s expected unreadCount=1, got %d", tp.ID, tp.UnreadCount)
		}
		if len(tp.ParticipantAgentIDs) < 2 {
			t.Fatalf("topic %s expected merged participants, got %v", tp.ID, tp.ParticipantAgentIDs)
		}
	}

	// 2. ListAttentionTopics returns exact same records/order as filtering ListTopics, without full-table message scan.
	expectedAttention := make([]Topic, 0, 3)
	for _, tp := range allTopics {
		if tp.Status == TopicNeedsReply || tp.Status == TopicError {
			expectedAttention = append(expectedAttention, tp)
		}
	}
	qlog.reset()
	gotAttention, err := st.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatalf("ListAttentionTopics: %v", err)
	}
	attQueries := qlog.snapshot()
	if len(gotAttention) != 3 {
		t.Fatalf("expected 3 attention topics, got %d", len(gotAttention))
	}
	if !reflect.DeepEqual(gotAttention, expectedAttention) {
		t.Fatalf("ListAttentionTopics mismatch with ListTopics filter:\ngot=%+v\nwant=%+v", gotAttention, expectedAttention)
	}
	if len(attQueries) > 4 {
		t.Fatalf("ListAttentionTopics executed too many queries: %d", len(attQueries))
	}
	for _, q := range attQueries {
		if strings.Contains(q, "FROM messages") && !strings.Contains(q, "topic_id IN (") && !strings.Contains(q, "m.topic_id = t.id") {
			t.Fatalf("ListAttentionTopics performed unscoped messages query:\n%s", q)
		}
	}

	// 3. When 0 topics need attention, ListAttentionTopics runs only 1 SQL query and never touches messages/topic_projects separately.
	for _, id := range attentionIDs {
		tp, err := st.GetTopic(ctx, id)
		if err != nil {
			t.Fatalf("get topic %s: %v", id, err)
		}
		tp.Status = TopicIdle
		if _, err := st.UpdateTopic(ctx, tp); err != nil {
			t.Fatalf("reset topic %s: %v", id, err)
		}
	}
	qlog.reset()
	emptyAttention, err := st.ListAttentionTopics(ctx)
	if err != nil {
		t.Fatalf("ListAttentionTopics (empty): %v", err)
	}
	emptyQueries := qlog.snapshot()
	if emptyAttention == nil || len(emptyAttention) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", emptyAttention)
	}
	if len(emptyQueries) != 1 {
		t.Fatalf("expected exactly 1 SQL query when 0 attention topics exist, got %d:\n%v", len(emptyQueries), emptyQueries)
	}
}

func TestListTopicsPageSQLPushdownAndCountArchivedIndexPlan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "topics-page.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	proj, err := st.EnsureProject(ctx, "proj-a", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}
	for i := 0; i < 25; i++ {
		tp, err := st.CreateTopic(ctx, Topic{
			Title:       fmt.Sprintf("Active %02d", i),
			LeadAgentID: "codex",
		}, []string{proj.ID})
		if err != nil {
			t.Fatalf("create active %d: %v", i, err)
		}
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    tp.ID,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    "antigravity",
			Content:    "hi",
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
	}
	for i := 0; i < 6; i++ {
		if _, err := st.CreateTopic(ctx, Topic{
			Title:    fmt.Sprintf("Archived %02d", i),
			Archived: true,
		}, []string{proj.ID}); err != nil {
			t.Fatalf("create archived %d: %v", i, err)
		}
	}

	// CountArchivedTopics must use the covering idx_topics_archived_status index without table scan.
	countPlan := explainQueryPlan(t, st, `SELECT COUNT(*) FROM topics WHERE archived_at > ''`)
	if !strings.Contains(countPlan, "idx_topics_archived_status") {
		t.Fatalf("expected CountArchivedTopics to use idx_topics_archived_status, got:\n%s", countPlan)
	}
	if !strings.Contains(strings.ToUpper(countPlan), "COVERING INDEX") {
		t.Fatalf("expected CountArchivedTopics to use covering index, got:\n%s", countPlan)
	}
	archivedCount, err := st.CountArchivedTopics(ctx)
	if err != nil || archivedCount != 6 {
		t.Fatalf("CountArchivedTopics() = (%d, %v), want (6, nil)", archivedCount, err)
	}

	allActive, err := st.ListTopics(ctx)
	if err != nil || len(allActive) != 25 {
		t.Fatalf("ListTopics() len=%d err=%v", len(allActive), err)
	}
	allArchived, err := st.ListArchivedTopics(ctx)
	if err != nil || len(allArchived) != 6 {
		t.Fatalf("ListArchivedTopics() len=%d err=%v", len(allArchived), err)
	}

	qlog := wrapStoreWithQueryCounter(t, st)
	page, err := st.ListTopicsPage(ctx, "", TopicListOptions{Limit: 5, Offset: 3})
	if err != nil {
		t.Fatalf("ListTopicsPage active: %v", err)
	}
	queries := qlog.snapshot()
	if len(page) != 5 {
		t.Fatalf("expected 5 topics, got %d", len(page))
	}
	if !reflect.DeepEqual(page, allActive[3:8]) {
		t.Fatalf("paged active topics mismatch:\ngot=%+v\nwant=%+v", page, allActive[3:8])
	}
	if len(queries) > 4 {
		t.Fatalf("expected <= 4 queries for paged topics, got %d:\n%v", len(queries), queries)
	}
	if !strings.Contains(queries[0], "LIMIT ? OFFSET ?") {
		t.Fatalf("expected SQL LIMIT/OFFSET pushdown in primary query, got:\n%s", queries[0])
	}
	// Hydration IN-clauses must only touch the 5 paged topic IDs, never all 25.
	for _, q := range queries[1:] {
		if gotPlaceholders := strings.Count(q, "?"); gotPlaceholders != 5 {
			t.Fatalf("expected hydration query to bind only 5 page IDs, got %d placeholders:\n%s", gotPlaceholders, q)
		}
	}

	// Offset-only query uses LIMIT -1 OFFSET ? in SQL.
	qlog.reset()
	tail, err := st.ListTopicsPage(ctx, "", TopicListOptions{Offset: 22})
	if err != nil {
		t.Fatalf("ListTopicsPage offset-only: %v", err)
	}
	if !reflect.DeepEqual(tail, allActive[22:]) {
		t.Fatalf("offset-only slice mismatch: got %d want %d", len(tail), len(allActive[22:]))
	}
	if qs := qlog.snapshot(); len(qs) == 0 || !strings.Contains(qs[0], "LIMIT -1 OFFSET ?") {
		t.Fatalf("expected LIMIT -1 OFFSET ? for offset-only query, got:\n%v", qs)
	}

	// Out-of-range offset executes only 1 query and skips hydration.
	qlog.reset()
	emptyPage, err := st.ListTopicsPage(ctx, "", TopicListOptions{Limit: 10, Offset: 100})
	if err != nil {
		t.Fatalf("ListTopicsPage out-of-range: %v", err)
	}
	if emptyPage == nil || len(emptyPage) != 0 {
		t.Fatalf("expected empty non-nil slice, got %#v", emptyPage)
	}
	if qs := qlog.snapshot(); len(qs) != 1 {
		t.Fatalf("expected 1 SQL query for empty page, got %d:\n%v", len(qs), qs)
	}

	// Archived pagination matches ListArchivedTopics slice.
	archPage, err := st.ListTopicsPage(ctx, "only", TopicListOptions{Limit: 2, Offset: 2})
	if err != nil {
		t.Fatalf("ListTopicsPage archived: %v", err)
	}
	if !reflect.DeepEqual(archPage, allArchived[2:4]) {
		t.Fatalf("archived page mismatch:\ngot=%+v\nwant=%+v", archPage, allArchived[2:4])
	}
}

func TestListMessagesPageContract(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "messages-page.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tp, err := st.CreateTopic(ctx, Topic{Title: "Pagination Contract"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	// Seed 10 interleaved messages:
	// DM:     seq 1, 3, 5, 6, 9
	// Public: seq 2, 4, 7, 8, 10
	channels := []MessageChannel{
		ChannelDM, ChannelPublic, ChannelDM, ChannelPublic, ChannelDM,
		ChannelDM, ChannelPublic, ChannelPublic, ChannelDM, ChannelPublic,
	}
	for i, ch := range channels {
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    tp.ID,
			Channel:    ch,
			SenderType: SenderAgent,
			AgentID:    "antigravity",
			Content:    fmt.Sprintf("msg-%d-%s", i+1, ch),
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("create msg %d: %v", i+1, err)
		}
	}

	seqsOf := func(msgs []Message) []int64 {
		out := make([]int64, len(msgs))
		for i, m := range msgs {
			out[i] = m.Seq
		}
		return out
	}

	qlog := wrapStoreWithQueryCounter(t, st)

	// 1. ExcludeDM + Limit=2: must filter DM in SQL BEFORE LIMIT so page has full 2 public messages [8, 10].
	qlog.reset()
	p1, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{Limit: 2, ExcludeDM: true})
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(p1.Messages), []int64{8, 10}) || !p1.HasMore {
		t.Fatalf("page1 unexpected: seqs=%v hasMore=%v", seqsOf(p1.Messages), p1.HasMore)
	}
	qs := qlog.snapshot()
	if len(qs) != 1 || !strings.Contains(qs[0], "ORDER BY seq DESC LIMIT ?") || !strings.Contains(qs[0], "channel != ?") {
		t.Fatalf("expected single SQL DESC LIMIT query with DM predicate, got %v", qs)
	}

	// 2. Older page beforeSeq=8, Limit=2, ExcludeDM=true -> [4, 7], hasMore=true (seq 2 remains).
	p2, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{BeforeSeq: 8, Limit: 2, ExcludeDM: true})
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(p2.Messages), []int64{4, 7}) || !p2.HasMore {
		t.Fatalf("page2 unexpected: seqs=%v hasMore=%v", seqsOf(p2.Messages), p2.HasMore)
	}

	// 3. Final older page beforeSeq=4, Limit=2, ExcludeDM=true -> [2], hasMore=false
	// even though seq 1 is an older DM!
	p3, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{BeforeSeq: 4, Limit: 2, ExcludeDM: true})
	if err != nil {
		t.Fatalf("page3: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(p3.Messages), []int64{2}) || p3.HasMore {
		t.Fatalf("page3 unexpected (older DM must not cause hasMore=true): seqs=%v hasMore=%v", seqsOf(p3.Messages), p3.HasMore)
	}

	// 4. Exact-fit boundary: 5 total public messages, Limit=5 -> hasMore=false (despite seq 1 DM).
	exact, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{Limit: 5, ExcludeDM: true})
	if err != nil {
		t.Fatalf("exact page: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(exact.Messages), []int64{2, 4, 7, 8, 10}) || exact.HasMore {
		t.Fatalf("exact boundary unexpected: seqs=%v hasMore=%v", seqsOf(exact.Messages), exact.HasMore)
	}

	// 5. One-over boundary: Limit=4 -> [4, 7, 8, 10], hasMore=true.
	over, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{Limit: 4, ExcludeDM: true})
	if err != nil {
		t.Fatalf("over page: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(over.Messages), []int64{4, 7, 8, 10}) || !over.HasMore {
		t.Fatalf("over boundary unexpected: seqs=%v hasMore=%v", seqsOf(over.Messages), over.HasMore)
	}

	// 6. Include DM (ExcludeDM=false): Limit=3 -> [8, 9, 10], hasMore=true; beforeSeq=8, Limit=3 -> [5, 6, 7], hasMore=true.
	allP1, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{Limit: 3})
	if err != nil {
		t.Fatalf("allP1: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(allP1.Messages), []int64{8, 9, 10}) || !allP1.HasMore {
		t.Fatalf("allP1 unexpected: seqs=%v hasMore=%v", seqsOf(allP1.Messages), allP1.HasMore)
	}
	allP2, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{BeforeSeq: 8, Limit: 3})
	if err != nil {
		t.Fatalf("allP2: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(allP2.Messages), []int64{5, 6, 7}) || !allP2.HasMore {
		t.Fatalf("allP2 unexpected: seqs=%v hasMore=%v", seqsOf(allP2.Messages), allP2.HasMore)
	}

	// 7. AfterSeq + Limit: only considers rows strictly > AfterSeq.
	afterMore, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{AfterSeq: 4, Limit: 2, ExcludeDM: true})
	if err != nil {
		t.Fatalf("afterMore: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(afterMore.Messages), []int64{8, 10}) || !afterMore.HasMore {
		t.Fatalf("afterMore unexpected: seqs=%v hasMore=%v", seqsOf(afterMore.Messages), afterMore.HasMore)
	}
	afterExact, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{AfterSeq: 7, Limit: 2, ExcludeDM: true})
	if err != nil {
		t.Fatalf("afterExact: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(afterExact.Messages), []int64{8, 10}) || afterExact.HasMore {
		t.Fatalf("afterExact unexpected: seqs=%v hasMore=%v", seqsOf(afterExact.Messages), afterExact.HasMore)
	}

	// 8. Backward compatibility when Limit == 0: returns all matching messages in ascending seq order, hasMore=false.
	fullAll, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{})
	if err != nil {
		t.Fatalf("fullAll: %v", err)
	}
	if len(fullAll.Messages) != 10 || fullAll.HasMore || fullAll.Messages[0].Seq != 1 || fullAll.Messages[9].Seq != 10 {
		t.Fatalf("fullAll unexpected: len=%d hasMore=%v", len(fullAll.Messages), fullAll.HasMore)
	}
	fullPub, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{ExcludeDM: true})
	if err != nil {
		t.Fatalf("fullPub: %v", err)
	}
	if !reflect.DeepEqual(seqsOf(fullPub.Messages), []int64{2, 4, 7, 8, 10}) || fullPub.HasMore {
		t.Fatalf("fullPub unexpected: seqs=%v hasMore=%v", seqsOf(fullPub.Messages), fullPub.HasMore)
	}

	// 9. Empty range returns non-nil empty slice and hasMore=false.
	empty, err := st.ListMessagesPage(ctx, tp.ID, MessagePageOptions{AfterSeq: 8, BeforeSeq: 5, Limit: 10})
	if err != nil {
		t.Fatalf("empty range: %v", err)
	}
	if empty.Messages == nil || len(empty.Messages) != 0 || empty.HasMore {
		t.Fatalf("empty range unexpected: %#v", empty)
	}
}

func TestLegacyDBWithoutArchivedAtColumnUpgradesCleanly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy-no-archived-at.db")

	// 1. Fresh DB must create idx_topics_archived_status cleanly.
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("open fresh store: %v", err)
	}
	created, err := st.CreateTopic(ctx, Topic{Title: "Legacy Topic", Status: TopicNeedsReply, NeedsReplyNote: "请确认"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}
	assertIndexExists := func(s *Store, name string) {
		t.Helper()
		var cnt int
		if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&cnt); err != nil {
			t.Fatalf("check index %s: %v", name, err)
		}
		if cnt != 1 {
			t.Fatalf("expected index %s to exist, count=%d", name, cnt)
		}
	}
	assertIndexExists(st, "idx_topics_archived_status")

	// 2. Simulate pre-archived_at legacy database by dropping index and archived_at column.
	if _, err := st.db.ExecContext(ctx, `DROP INDEX IF EXISTS idx_topics_archived_status`); err != nil {
		t.Fatalf("drop index: %v", err)
	}
	if _, err := st.db.ExecContext(ctx, `ALTER TABLE topics DROP COLUMN archived_at`); err != nil {
		t.Fatalf("drop archived_at: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close legacy db: %v", err)
	}

	// 3. Reopening legacy DB must migrate archived_at before creating idx_topics_archived_status and preserve existing topic.
	upgraded, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen legacy DB without archived_at failed: %v", err)
	}
	assertIndexExists(upgraded, "idx_topics_archived_status")
	got, err := upgraded.GetTopic(ctx, created.ID)
	if err != nil || got.Title != "Legacy Topic" || got.Archived {
		t.Fatalf("read legacy topic after upgrade: got=%+v err=%v", got, err)
	}
	att, err := upgraded.ListAttentionTopics(ctx)
	if err != nil || len(att) != 1 || att[0].ID != created.ID {
		t.Fatalf("ListAttentionTopics after upgrade: att=%+v err=%v", att, err)
	}
	if err := upgraded.Close(); err != nil {
		t.Fatalf("close upgraded db: %v", err)
	}

	// 4. Second reopen must remain idempotent.
	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen upgraded DB: %v", err)
	}
	defer reopened.Close()
	assertIndexExists(reopened, "idx_topics_archived_status")
}

type scaleFixture struct {
	store          *Store
	qlog           *sqlQueryLog
	hotTopicID     string
	hotProjectID   string
	expectedTopics int
}

func seedScaleFixture(t *testing.T, count int) scaleFixture {
	t.Helper()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), fmt.Sprintf("scale-%d.db", count)))
	if err != nil {
		t.Fatalf("open store (n=%d): %v", count, err)
	}
	t.Cleanup(func() { _ = st.Close() })
	// Disable per-commit fsync only while seeding the fixture, then restore NORMAL before probing.
	if _, err := st.db.ExecContext(ctx, `PRAGMA synchronous = OFF`); err != nil {
		t.Fatalf("pragma sync off: %v", err)
	}

	// Seed count projects and count agents so ListProjects/ListAgents scale linearly with count.
	projs := make([]Project, count)
	projRoot := t.TempDir()
	for i := 0; i < count; i++ {
		pDir := filepath.Join(projRoot, fmt.Sprintf("p%03d", i))
		if err := os.MkdirAll(pDir, 0o755); err != nil {
			t.Fatalf("mkdir project %d: %v", i, err)
		}
		p, err := st.EnsureProject(ctx, fmt.Sprintf("proj-%03d", i), pDir)
		if err != nil {
			t.Fatalf("ensure project %d: %v", i, err)
		}
		projs[i] = p
		if _, err := st.CreateAgent(ctx, Agent{
			ID:      fmt.Sprintf("agent-%03d", i),
			Name:    fmt.Sprintf("Agent %03d", i),
			Adapter: "mock",
			Model:   "mock-1",
		}); err != nil {
			t.Fatalf("create agent %d: %v", i, err)
		}
	}

	var hotTopicID string
	for i := 0; i < count; i++ {
		status := TopicIdle
		if i%10 == 0 {
			status = TopicNeedsReply
		}
		archived := i%10 == 9
		tp, err := st.CreateTopic(ctx, Topic{
			Title:       fmt.Sprintf("Scale Topic %03d needle", i),
			Status:      status,
			Archived:    archived,
			LeadAgentID: fmt.Sprintf("agent-%03d", i),
		}, []string{projs[i].ID})
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		if i == 0 {
			hotTopicID = tp.ID
		}
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    tp.ID,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    fmt.Sprintf("agent-%03d", i),
			Content:    fmt.Sprintf("scale_token body for topic %d", i),
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("create msg %d: %v", i, err)
		}
		if _, _, err := st.PublishWork(ctx, PublishWorkParams{
			Slug:        fmt.Sprintf("work-%03d", i),
			Title:       fmt.Sprintf("Work %03d", i),
			Kind:        WorkKindHTML,
			TopicID:     tp.ID,
			TopicTitle:  tp.Title,
			ProjectName: projs[i].Name,
			AgentID:     fmt.Sprintf("agent-%03d", i),
			AgentName:   fmt.Sprintf("Agent %03d", i),
			FileName:    "index.html",
			MimeType:    "text/html; charset=utf-8",
		}, func(workID string, version int) (string, int64, error) {
			return fmt.Sprintf("%s/v%d/index.html", workID, version), 64, nil
		}); err != nil {
			t.Fatalf("publish work %d: %v", i, err)
		}
		aprStatus := ApprovalPending
		if i%2 == 1 {
			aprStatus = ApprovalApproved
		}
		if _, err := st.CreateApproval(ctx, Approval{
			TopicID:    tp.ID,
			TopicTitle: tp.Title,
			AgentID:    fmt.Sprintf("agent-%03d", i),
			AgentName:  fmt.Sprintf("Agent %03d", i),
			Title:      fmt.Sprintf("Approval %03d", i),
			Status:     aprStatus,
		}); err != nil {
			t.Fatalf("create approval %d: %v", i, err)
		}
		if _, err := st.CreateSchedule(ctx, Schedule{
			Name:     fmt.Sprintf("Sched %03d", i),
			CronExpr: "0 9 * * *",
			Prompt:   "ping",
			TopicID:  tp.ID,
			Enabled:  true,
		}); err != nil {
			t.Fatalf("create schedule %d: %v", i, err)
		}
		if i%5 == 0 {
			if _, _, err := st.EnqueueTopicEntry(ctx, QueueEntry{
				TopicID:        tp.ID,
				Content:        fmt.Sprintf("queued %d", i),
				SourceType:     QueueSourceUser,
				SenderName:     "human",
				PendingTargets: []string{"agent-000"},
			}); err != nil {
				t.Fatalf("enqueue %d: %v", i, err)
			}
		}
	}

	// Add count messages and count works to hotTopicID so per-topic reads scale linearly too.
	for i := 0; i < count; i++ {
		if _, err := st.CreateMessage(ctx, Message{
			TopicID:    hotTopicID,
			Channel:    ChannelPublic,
			SenderType: SenderAgent,
			AgentID:    "agent-000",
			Content:    fmt.Sprintf("scale_token hot msg %d", i),
			Status:     StatusComplete,
		}); err != nil {
			t.Fatalf("create hot msg %d: %v", i, err)
		}
		if _, _, err := st.PublishWork(ctx, PublishWorkParams{
			Slug:        fmt.Sprintf("hot-work-%03d", i),
			Title:       fmt.Sprintf("Hot Work %03d", i),
			Kind:        WorkKindHTML,
			TopicID:     hotTopicID,
			TopicTitle:  "Scale Topic 000 needle",
			ProjectName: projs[0].Name,
			AgentID:     "agent-000",
			AgentName:   "Agent 000",
			FileName:    "index.html",
			MimeType:    "text/html; charset=utf-8",
		}, func(workID string, version int) (string, int64, error) {
			return fmt.Sprintf("%s/v%d/index.html", workID, version), 64, nil
		}); err != nil {
			t.Fatalf("publish hot work %d: %v", i, err)
		}
	}

	if _, err := st.db.ExecContext(ctx, `PRAGMA synchronous = NORMAL`); err != nil {
		t.Fatalf("pragma sync normal: %v", err)
	}

	return scaleFixture{
		store:          st,
		qlog:           wrapStoreWithQueryCounter(t, st),
		hotTopicID:     hotTopicID,
		hotProjectID:   projs[0].ID,
		expectedTopics: count,
	}
}

// TestCoreReadPathsScaleInvarianceO1Queries enforces that core read paths execute
// the exact same O(1) SQL query count at 20x vs 200x data scale (zero N+1 regressions),
// return real scale-growing datasets (no empty/constant fixtures), and EXPLAIN the
// live SQL emitted by production methods to guarantee indexed plans.
func TestCoreReadPathsScaleInvarianceO1Queries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	small := seedScaleFixture(t, 20)
	large := seedScaleFixture(t, 120)

	type probe struct {
		name              string
		maxBudget         int
		expectGrow        bool // true for full-list paths where largeRows must exceed smallRows
		mustUseIndex      string
		forbidPlanSubstrs []string
		run               func(f scaleFixture) (int, error)
	}
	probes := []probe{
		{
			name:       "ListTopics",
			maxBudget:  4,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListTopics(ctx)
				return len(list), err
			},
		},
		{
			name:         "ListAttentionTopics",
			maxBudget:    4,
			expectGrow:   true,
			mustUseIndex: "idx_topics_archived_status",
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListAttentionTopics(ctx)
				return len(list), err
			},
		},
		{
			name:       "ListArchivedTopics",
			maxBudget:  4,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListArchivedTopics(ctx)
				return len(list), err
			},
		},
		{
			name:       "ListProjects",
			maxBudget:  2,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListProjects(ctx)
				return len(list), err
			},
		},
		{
			name:       "ListAgents",
			maxBudget:  2,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListAgents(ctx)
				return len(list), err
			},
		},
		{
			name:              "ListMessagesPage",
			maxBudget:         2,
			mustUseIndex:      "idx_messages_topic_seq",
			forbidPlanSubstrs: []string{"USE TEMP B-TREE FOR ORDER BY"},
			run: func(f scaleFixture) (int, error) {
				page, err := f.store.ListMessagesPage(ctx, f.hotTopicID, MessagePageOptions{Limit: 20, ExcludeDM: true})
				if err == nil && len(page.Messages) != 20 {
					return 0, fmt.Errorf("expected 20 messages, got %d", len(page.Messages))
				}
				return len(page.Messages), err
			},
		},
		{
			name:              "ListRecentMessages",
			maxBudget:         2,
			mustUseIndex:      "idx_messages_topic_seq",
			forbidPlanSubstrs: []string{"USE TEMP B-TREE FOR ORDER BY"},
			run: func(f scaleFixture) (int, error) {
				msgs, err := f.store.ListRecentMessages(ctx, f.hotTopicID, 20)
				if err == nil && len(msgs) != 20 {
					return 0, fmt.Errorf("expected 20 recent messages, got %d", len(msgs))
				}
				return len(msgs), err
			},
		},
		{
			name:              "ListRoutingHistory",
			maxBudget:         2,
			expectGrow:        true,
			mustUseIndex:      "idx_messages_topic_seq",
			forbidPlanSubstrs: []string{"USE TEMP B-TREE FOR ORDER BY", "SCAN messages"},
			run: func(f scaleFixture) (int, error) {
				rows, err := f.store.ListRoutingHistory(ctx, f.hotTopicID)
				if err == nil && len(rows) == 0 {
					return 0, fmt.Errorf("expected routing history rows")
				}
				return len(rows), err
			},
		},
		{
			name:      "ListWorks(limit=20)",
			maxBudget: 2,
			run: func(f scaleFixture) (int, error) {
				works, err := f.store.ListWorks(ctx, ListWorksFilter{Limit: 20})
				if err == nil && len(works) != 20 {
					return 0, fmt.Errorf("expected 20 works, got %d", len(works))
				}
				return len(works), err
			},
		},
		{
			name:              "ListWorks(byTopic)",
			maxBudget:         2,
			expectGrow:        true,
			mustUseIndex:      "idx_works_topic_updated",
			forbidPlanSubstrs: []string{"SCAN w"},
			run: func(f scaleFixture) (int, error) {
				works, err := f.store.ListWorks(ctx, ListWorksFilter{TopicID: f.hotTopicID})
				return len(works), err
			},
		},
		{
			name:              "ListApprovals(pending)",
			maxBudget:         2,
			expectGrow:        true,
			mustUseIndex:      "idx_approvals_status_created",
			forbidPlanSubstrs: []string{"SCAN a ", "SCAN approvals"},
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListApprovals(ctx, ApprovalFilter{Status: string(ApprovalPending)})
				return len(list), err
			},
		},
		{
			name:       "ListSchedules",
			maxBudget:  2,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListSchedules(ctx)
				return len(list), err
			},
		},
		{
			name:       "ListTopicsWithActivePendingQueue",
			maxBudget:  2,
			expectGrow: true,
			run: func(f scaleFixture) (int, error) {
				list, err := f.store.ListTopicsWithActivePendingQueue(ctx)
				return len(list), err
			},
		},
		{
			name:      "Search(FTS5,limit=20)",
			maxBudget: 8,
			run: func(f scaleFixture) (int, error) {
				res, err := f.store.Search(ctx, SearchOptions{Query: "scale_token", Limit: 20})
				if err == nil && len(res.Messages) != 20 {
					return 0, fmt.Errorf("expected 20 search hits, got %d", len(res.Messages))
				}
				return len(res.Messages), err
			},
		},
	}

	for _, p := range probes {
		t.Run(p.name, func(t *testing.T) {
			small.qlog.reset()
			smallRows, err := p.run(small)
			if err != nil {
				t.Fatalf("small (n=20) failed: %v", err)
			}
			smallCount := len(small.qlog.snapshotRecords())

			large.qlog.reset()
			largeRows, err := p.run(large)
			if err != nil {
				t.Fatalf("large (n=200) failed: %v", err)
			}
			largeRecords := large.qlog.snapshotRecords()
			largeCount := len(largeRecords)

			if smallRows == 0 || largeRows == 0 {
				t.Fatalf("fixture returned empty dataset (smallRows=%d, largeRows=%d); scale test would be vacuous", smallRows, largeRows)
			}
			if p.expectGrow && largeRows <= smallRows {
				t.Fatalf("expected dataset size to grow with scale (smallRows=%d, largeRows=%d)", smallRows, largeRows)
			}
			if smallCount == 0 || largeCount == 0 {
				t.Fatalf("query counter recorded 0 queries (small=%d, large=%d)", smallCount, largeCount)
			}
			if largeCount != smallCount {
				t.Fatalf("scale-invariance violated (possible N+1): n=20 ran %d SQL queries, n=200 ran %d SQL queries", smallCount, largeCount)
			}
			if largeCount > p.maxBudget {
				t.Fatalf("query budget exceeded: ran %d SQL queries (budget <= %d)", largeCount, p.maxBudget)
			}

			// EXPLAIN the live SQL actually emitted by the production method.
			if p.mustUseIndex != "" || len(p.forbidPlanSubstrs) > 0 {
				var primary *sqlQueryRecord
				for i := range largeRecords {
					if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(largeRecords[i].query)), "SELECT") {
						primary = &largeRecords[i]
						break
					}
				}
				if primary == nil {
					t.Fatalf("no live SELECT query captured to EXPLAIN for %s", p.name)
				}
				plan := explainQueryPlan(t, large.store, primary.query, primary.args...)
				if p.mustUseIndex != "" && !strings.Contains(plan, p.mustUseIndex) {
					t.Fatalf("live SQL for %s did not use index %s:\nSQL: %s\nPLAN:\n%s", p.name, p.mustUseIndex, primary.query, plan)
				}
				upperPlan := strings.ToUpper(plan)
				for _, bad := range p.forbidPlanSubstrs {
					if strings.Contains(upperPlan, strings.ToUpper(bad)) {
						t.Fatalf("live SQL for %s hit forbidden plan %q:\nSQL: %s\nPLAN:\n%s", p.name, bad, primary.query, plan)
					}
				}
			}
		})
	}
}

// TopicTitlesByIDs is a batched lightweight lookup: query count must be O(batch),
// never one query per topic, and it must hit the topics primary key.
func TestTopicTitlesByIDsQueryCountAndIndexPlan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "titles-batch.db"))
	if err != nil {
		t.Fatalf("open orchestrator: %v", err)
	}
	defer st.Close()
	qlog := wrapStoreWithQueryCounter(t, st)

	ids := make([]string, 0, 250)
	for i := 0; i < 250; i++ {
		tp, err := st.CreateTopic(ctx, Topic{Title: fmt.Sprintf("T-%03d", i), Status: TopicIdle}, nil)
		if err != nil {
			t.Fatalf("create topic %d: %v", i, err)
		}
		ids = append(ids, tp.ID)
	}
	qlog.reset()
	got, err := st.TopicTitlesByIDs(ctx, ids)
	if err != nil {
		t.Fatalf("TopicTitlesByIDs: %v", err)
	}
	if len(got) != 250 {
		t.Fatalf("expected 250 titles, got %d", len(got))
	}
	queries := qlog.snapshotRecords()
	if len(queries) > 2 {
		t.Fatalf("N+1 regression in TopicTitlesByIDs for 250 topics: %d queries (want <= 2)", len(queries))
	}
	for _, rec := range queries {
		if !strings.Contains(rec.query, "FROM topics t") {
			continue
		}
		plan := explainQueryPlan(t, st, rec.query, rec.args...)
		if strings.Contains(strings.ToUpper(plan), "SCAN T") && !strings.Contains(plan, "SEARCH T") {
			t.Fatalf("TopicTitlesByIDs must seek topics by id, not scan:\n%s", plan)
		}
	}
}

// LatestPublicMessagesByTopic must pick each topic's newest eligible public message by an
// indexed per-topic seek instead of a full-table ROW_NUMBER() window scan/sort, and preserve
// the filtering semantics (channels public/empty, non-streaming, non-empty trimmed content).
func TestLatestPublicMessagesByTopicIndexedSeekAndSemantics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "latest-public.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	tpA, err := st.CreateTopic(ctx, Topic{Title: "A"}, nil)
	if err != nil {
		t.Fatalf("create topic A: %v", err)
	}
	tpB, err := st.CreateTopic(ctx, Topic{Title: "B"}, nil)
	if err != nil {
		t.Fatalf("create topic B: %v", err)
	}
	tpEmpty, err := st.CreateTopic(ctx, Topic{Title: "Empty"}, nil)
	if err != nil {
		t.Fatalf("create topic Empty: %v", err)
	}

	seed := func(topicID string, ch MessageChannel, sender SenderType, agentID, content string, status MessageStatus) string {
		m, err := st.CreateMessage(ctx, Message{
			TopicID: topicID, Channel: ch, SenderType: sender, AgentID: agentID, Content: content, Status: status,
		})
		if err != nil {
			t.Fatalf("seed message: %v", err)
		}
		return m.ID
	}

	// Topic A: valid public messages first, then newer ineligible rows (streaming / blank /
	// DM at higher seq) to prove tail filtering never picks them over an older valid row.
	seed(tpA.ID, ChannelPublic, SenderUser, "", "A 旧一条", StatusComplete)
	wantA := seed(tpA.ID, ChannelPublic, SenderAgent, "codex", "  A 最新有效  ", StatusComplete)
	seed(tpA.ID, ChannelPublic, SenderAgent, "codex", "A streaming tail", StatusStreaming)
	seed(tpA.ID, ChannelPublic, SenderAgent, "codex", "   ", StatusComplete)
	seed(tpA.ID, ChannelDM, SenderAgent, "codex", "A 私聊不选", StatusComplete)

	// Topic B: legacy DBs could store channel='' directly. CreateMessage rewrites empty to
	// 'public', so insert the oldest-style row via raw SQL to exercise the real empty-channel path.
	seed(tpB.ID, ChannelPublic, SenderUser, "", "B 较早一条", StatusComplete)
	if _, err := st.db.ExecContext(ctx, `
		INSERT INTO messages (id, topic_id, seq, channel, sender_type, sender_name, agent_id, content, status, created_at)
		VALUES (?, ?, ?, '', 'user', '', '', ?, 'complete', ?)`,
		"m-legacy-empty-channel", tpB.ID, int64(2), "B 空 channel 最新", "2026-01-01T00:00:00.000000000Z"); err != nil {
		t.Fatalf("insert legacy empty-channel message: %v", err)
	}
	wantB := "m-legacy-empty-channel"

	// Topic Empty: only ineligible rows -> must be absent from map.
	seed(tpEmpty.ID, ChannelPublic, SenderUser, "", "   ", StatusComplete)
	seed(tpEmpty.ID, ChannelDM, SenderUser, "", "仅私聊", StatusComplete)

	qlog := wrapStoreWithQueryCounter(t, st)
	latest, err := st.LatestPublicMessagesByTopic(ctx)
	if err != nil {
		t.Fatalf("LatestPublicMessagesByTopic: %v", err)
	}
	queries := qlog.snapshotRecords()
	if len(queries) != 1 {
		t.Fatalf("expected 1 SQL query, got %d", len(queries))
	}
	plan := explainQueryPlan(t, st, queries[0].query, queries[0].args...)
	upper := strings.ToUpper(plan)
	if !strings.Contains(plan, "idx_messages_topic_seq") {
		t.Fatalf("LatestPublicMessagesByTopic must use idx_messages_topic_seq:\n%s", plan)
	}
	for _, bad := range []string{"USE TEMP B-TREE", "ROW_NUMBER"} {
		if strings.Contains(upper, bad) {
			t.Fatalf("LatestPublicMessagesByTopic plan contains forbidden %q:\n%s", bad, plan)
		}
	}
	// The production SQL aliases messages as m / m2; SQLite prints "SCAN m" or "SCAN m2"
	// for a full scan, while SCAN t (driving topics) is expected and allowed.
	for _, line := range strings.Split(plan, "\n") {
		if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(line)), "SCAN M") {
			t.Fatalf("LatestPublicMessagesByTopic must not scan messages table/alias:\n%s", plan)
		}
	}

	if got := latest[tpA.ID].ID; got != wantA {
		t.Fatalf("topic A latest = %q, want %q (all=%+v)", got, wantA, latest)
	}
	if got := latest[tpB.ID].ID; got != wantB {
		t.Fatalf("topic B latest = %q, want %q", got, wantB)
	}
	if _, ok := latest[tpEmpty.ID]; ok {
		t.Fatalf("topic Empty should be absent (only ineligible rows), got %+v", latest[tpEmpty.ID])
	}
}

func TestListUsageRowsPlanAndProjects(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "usage.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var ids []string
	for _, name := range []string{"later", "first", "other"} {
		p, err := st.EnsureProject(ctx, name, t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, p.ID)
	}
	var topics []string
	for _, projects := range [][]string{ids, nil} {
		tp, err := st.CreateTopic(ctx, Topic{Title: "usage"}, projects)
		if err != nil {
			t.Fatal(err)
		}
		topics = append(topics, tp.ID)
		if _, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderAgent, AgentID: "agent", Status: StatusComplete, Content: "done"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.db.ExecContext(ctx, `UPDATE topic_projects SET
 position = CASE WHEN project_id = ? THEN 1 ELSE 0 END,
 added_at = CASE WHEN project_id = ? THEN '2026-01-03' WHEN project_id = ? THEN '2026-01-02' ELSE '2026-01-01' END`, ids[2], ids[0], ids[1]); err != nil {
		t.Fatal(err)
	}
	log := wrapStoreWithQueryCounter(t, st)
	now := time.Now()
	for _, window := range [][2]time.Time{{}, {now.Add(-time.Hour), now.Add(time.Hour)}} {
		log.reset()
		rows, err := st.ListUsageRows(ctx, window[0], window[1])
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 2 || rows[0].TopicID != topics[0] || rows[0].ProjectID != ids[1] || rows[0].ProjectName != "first" || rows[1].ProjectID != "" || rows[1].ProjectName != "" {
			t.Fatalf("unexpected usage rows: %+v", rows)
		}
		queries := log.snapshotRecords()
		if len(queries) != 2 {
			t.Fatalf("got %d queries, want 2", len(queries))
		}
		q := queries[1]
		plan := explainQueryPlan(t, st, q.query, q.args...)
		t.Log(plan)
		if !strings.Contains(plan, "USING COVERING INDEX idx_messages_agent_usage_cover") || strings.Contains(plan, "TEMP B-TREE") || strings.Contains(plan, "CORRELATED SCALAR SUBQUERY") {
			t.Errorf("unexpected usage plan: %s", plan)
		}
	}
}
