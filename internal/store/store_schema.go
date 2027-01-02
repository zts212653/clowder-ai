package store

const coreSchemaSQL = `
CREATE TABLE IF NOT EXISTS agents (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	display_name TEXT NOT NULL,
	custom_name INTEGER NOT NULL DEFAULT 0,
	avatar TEXT NOT NULL DEFAULT '',
	color TEXT NOT NULL DEFAULT '#2383e2',
	adapter TEXT NOT NULL,
	account_id TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	reasoning_effort TEXT NOT NULL DEFAULT '',
	codex_service_tier TEXT NOT NULL DEFAULT '',
	claude_cache_ttl TEXT NOT NULL DEFAULT '',
	routes_json TEXT NOT NULL DEFAULT '',
	route_policy TEXT NOT NULL DEFAULT '',
	aliases_json TEXT NOT NULL DEFAULT '[]',
	profile_json TEXT NOT NULL DEFAULT '',
	available INTEGER NOT NULL DEFAULT 1,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	path TEXT NOT NULL UNIQUE,
	path_key TEXT NOT NULL DEFAULT '',
	topic_groups_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
	group_name TEXT NOT NULL DEFAULT '',
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	title_source TEXT NOT NULL DEFAULT '',
	title_history TEXT NOT NULL DEFAULT '',
	external_key TEXT NOT NULL DEFAULT '',
	schedule_id TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'idle',
	status_note TEXT NOT NULL DEFAULT '',
	needs_reply_note TEXT NOT NULL DEFAULT '',
	last_read_seq INTEGER NOT NULL DEFAULT 0,
	manual_unread INTEGER NOT NULL DEFAULT 0,
	lead_agent_id TEXT NOT NULL DEFAULT '',
	endless_mode INTEGER NOT NULL DEFAULT 0,
	endless_rounds INTEGER NOT NULL DEFAULT 0,
	endless_goal TEXT NOT NULL DEFAULT '',
	endless_goal_source TEXT NOT NULL DEFAULT '',
	fresh_loop_mode INTEGER NOT NULL DEFAULT 0,
	fresh_loop_rounds INTEGER NOT NULL DEFAULT 0,
	fresh_loop_prompt TEXT NOT NULL DEFAULT '',
	fresh_loop_user_seq INTEGER NOT NULL DEFAULT 0,
	source_topic_id TEXT NOT NULL DEFAULT '',
	source_message_id TEXT NOT NULL DEFAULT '',
	spawn_depth INTEGER NOT NULL DEFAULT 0,
	return_topic_id TEXT NOT NULL DEFAULT '',
	return_agent_id TEXT NOT NULL DEFAULT '',
	preferred_agent_ids_json TEXT NOT NULL DEFAULT '[]',
	agent_efforts_json TEXT NOT NULL DEFAULT '{}',
	pinned INTEGER NOT NULL DEFAULT 0,
	muted INTEGER NOT NULL DEFAULT 0,
	sort_order INTEGER NOT NULL DEFAULT 0,
	archived_at TEXT NOT NULL DEFAULT '',
	queue_paused INTEGER NOT NULL DEFAULT 0,
	queue_pause_reason TEXT NOT NULL DEFAULT '',
	queue_revision INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	last_activity_at TEXT NOT NULL DEFAULT '',
	last_message_preview TEXT NOT NULL DEFAULT '',
	last_message_sender TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS topic_projects (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	position INTEGER NOT NULL DEFAULT 0,
	added_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, project_id)
);

CREATE TABLE IF NOT EXISTS messages (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	channel TEXT NOT NULL DEFAULT 'public',
	sender_type TEXT NOT NULL,
	sender_name TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	recipient_agent_id TEXT NOT NULL DEFAULT '',
	peer_topic_id TEXT NOT NULL DEFAULT '',
	peer_topic_title TEXT NOT NULL DEFAULT '',
	peer_direction TEXT NOT NULL DEFAULT '',
	content TEXT NOT NULL DEFAULT '',
	attachments_json TEXT NOT NULL DEFAULT '[]',
	quote_json TEXT NOT NULL DEFAULT '',
	thinking TEXT NOT NULL DEFAULT '',
	tool_events_json TEXT NOT NULL DEFAULT '[]',
	action_json TEXT NOT NULL DEFAULT '',
	approval_id TEXT NOT NULL DEFAULT '',
	work_refs_json TEXT NOT NULL DEFAULT '[]',
	event_meta_json TEXT NOT NULL DEFAULT '',
	schedule_meta_json TEXT NOT NULL DEFAULT '',
	routing_note TEXT NOT NULL DEFAULT '',
	ping_reason TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	trigger_message_id TEXT NOT NULL DEFAULT '',
	hop_depth INTEGER NOT NULL DEFAULT 0,
	usage_json TEXT NOT NULL DEFAULT '',
	error_text TEXT NOT NULL DEFAULT '',
	stream_rev INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL DEFAULT '',
	UNIQUE(topic_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_messages_topic_seq ON messages(topic_id, seq);

CREATE TABLE IF NOT EXISTS agent_sessions (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	agent_id TEXT NOT NULL,
	cli_session_id TEXT NOT NULL DEFAULT '',
	last_seen_seq INTEGER NOT NULL DEFAULT 0,
	last_effort TEXT NOT NULL DEFAULT '',
	last_context_hash TEXT NOT NULL DEFAULT '',
	route_json TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, agent_id)
);

CREATE TABLE IF NOT EXISTS agent_seen_messages (
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	agent_id TEXT NOT NULL,
	message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	seen_at TEXT NOT NULL,
	PRIMARY KEY (topic_id, agent_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_seen_topic_agent ON agent_seen_messages(topic_id, agent_id);

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
`

const featureSchemaSQL = `
CREATE TABLE IF NOT EXISTS works (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL,
	title TEXT NOT NULL,
	kind TEXT NOT NULL,
	topic_id TEXT NOT NULL DEFAULT '',
	topic_title TEXT NOT NULL DEFAULT '',
	project_name TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	latest_version INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_slug ON works(slug);
CREATE INDEX IF NOT EXISTS idx_works_topic_updated ON works(topic_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_works_updated ON works(updated_at DESC);

CREATE TABLE IF NOT EXISTS work_versions (
	id TEXT PRIMARY KEY,
	work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
	version INTEGER NOT NULL,
	file_name TEXT NOT NULL,
	mime_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	excerpt TEXT NOT NULL DEFAULT '',
	source_path TEXT NOT NULL DEFAULT '',
	storage_rel_path TEXT NOT NULL,
	image_items_json TEXT NOT NULL DEFAULT '',
	message_id TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	UNIQUE(work_id, version)
);

CREATE INDEX IF NOT EXISTS idx_work_versions_work_ver ON work_versions(work_id, version DESC);

CREATE TABLE IF NOT EXISTS ingress_sources (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	token_prefix TEXT NOT NULL DEFAULT '',
	token_hash TEXT NOT NULL DEFAULT '',
	hmac_secret TEXT NOT NULL DEFAULT '',
	default_project_id TEXT NOT NULL DEFAULT '',
	default_topic_id TEXT NOT NULL DEFAULT '',
	default_targets_json TEXT NOT NULL DEFAULT '[]',
	default_mode TEXT NOT NULL DEFAULT 'wake',
	max_wakes_per_hour INTEGER NOT NULL DEFAULT 10,
	enabled INTEGER NOT NULL DEFAULT 1,
	relay_enabled INTEGER NOT NULL DEFAULT 0,
	relay_token TEXT NOT NULL DEFAULT '',
	wake_pattern TEXT NOT NULL DEFAULT '',
	wake_cooldown_sec INTEGER NOT NULL DEFAULT 0,
	wake_check_cmd TEXT NOT NULL DEFAULT '',
	wake_check_timeout_sec INTEGER NOT NULL DEFAULT 30,
	wake_fallback_mode TEXT NOT NULL DEFAULT 'record',
	last_event_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_receipts (
	source_id TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	topic_id TEXT NOT NULL DEFAULT '',
	message_id TEXT NOT NULL DEFAULT '',
	action TEXT NOT NULL DEFAULT '',
	woke INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	PRIMARY KEY (source_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_event_receipts_source_created ON event_receipts(source_id, created_at);
CREATE INDEX IF NOT EXISTS idx_event_receipts_created_at ON event_receipts(created_at);

CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON messages(sender_type, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_topic_sender_seq ON messages(topic_id, sender_type, agent_id, seq);

CREATE TABLE IF NOT EXISTS quota_snapshots (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	provider TEXT NOT NULL,
	account TEXT NOT NULL DEFAULT '',
	window_name TEXT NOT NULL,
	used_percent REAL NOT NULL,
	resets_at TEXT NOT NULL DEFAULT '',
	recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quota_snapshots_lookup ON quota_snapshots(provider, account, window_name, recorded_at);
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_recorded_at ON quota_snapshots(recorded_at);

CREATE TABLE IF NOT EXISTS schedules (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	cron_expr TEXT NOT NULL,
	timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
	prompt TEXT NOT NULL,
	check_cmd TEXT NOT NULL DEFAULT '',
	check_timeout_sec INTEGER NOT NULL DEFAULT 30,
	agent_ids_json TEXT NOT NULL DEFAULT '[]',
	project_paths_json TEXT NOT NULL DEFAULT '[]',
	topic_mode TEXT NOT NULL DEFAULT 'reuse',
	topic_id TEXT NOT NULL DEFAULT '',
	fresh_session INTEGER NOT NULL DEFAULT 1,
	silent INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1,
	last_run_at TEXT NOT NULL DEFAULT '',
	last_status TEXT NOT NULL DEFAULT '',
	last_error TEXT NOT NULL DEFAULT '',
	last_topic_id TEXT NOT NULL DEFAULT '',
	last_check_at TEXT NOT NULL DEFAULT '',
	last_check_status TEXT NOT NULL DEFAULT '',
	last_check_summary TEXT NOT NULL DEFAULT '',
	next_run_at TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_entries (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	source_type TEXT NOT NULL DEFAULT 'user',
	source_message_id TEXT NOT NULL DEFAULT '',
	sender_name TEXT NOT NULL DEFAULT '',
	content TEXT NOT NULL DEFAULT '',
	attachments_json TEXT NOT NULL DEFAULT '[]',
	quote_json TEXT NOT NULL DEFAULT '',
	pending_targets_json TEXT NOT NULL DEFAULT '[]',
	mode TEXT NOT NULL DEFAULT 'execute',
	critique INTEGER NOT NULL DEFAULT 0,
	handoff_goal TEXT NOT NULL DEFAULT '',
	routing_note TEXT NOT NULL DEFAULT '',
	hop_depth INTEGER NOT NULL DEFAULT 0,
	then_notify TEXT NOT NULL DEFAULT '',
	priority INTEGER NOT NULL DEFAULT 0,
	manual_position INTEGER,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_entries_topic ON queue_entries(topic_id, created_at);

CREATE TABLE IF NOT EXISTS approvals (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
	source_message_id TEXT NOT NULL DEFAULT '',
	card_message_id TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	agent_name TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL,
	action_type TEXT NOT NULL,
	action_label TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL,
	summary TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	attention_json TEXT NOT NULL DEFAULT '',
	preview_json TEXT NOT NULL DEFAULT '[]',
	options_json TEXT NOT NULL DEFAULT '[]',
	allow_note INTEGER NOT NULL DEFAULT 1,
	status TEXT NOT NULL DEFAULT 'pending',
	chosen_option TEXT NOT NULL DEFAULT '',
	decision_reason TEXT NOT NULL DEFAULT '',
	decided_by TEXT NOT NULL DEFAULT '',
	decided_at TEXT NOT NULL DEFAULT '',
	exec_status TEXT NOT NULL DEFAULT 'none',
	exec_result_json TEXT NOT NULL DEFAULT '',
	exec_summary TEXT NOT NULL DEFAULT '',
	exec_error TEXT NOT NULL DEFAULT '',
	wake_policy TEXT NOT NULL DEFAULT 'always',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approvals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_topic_created ON approvals(topic_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cat_groups (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL DEFAULT '',
	hub_url TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL DEFAULT '',
	room_key_b64 TEXT NOT NULL DEFAULT '',
	epoch INTEGER NOT NULL DEFAULT 1,
	last_synced_seq INTEGER NOT NULL DEFAULT 0,
	my_cat_ids_json TEXT NOT NULL DEFAULT '[]',
	wake_policy TEXT NOT NULL DEFAULT 'confirm',
	direct_peer_id TEXT NOT NULL DEFAULT '',
	owner_device_id TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cat_groups_topic ON cat_groups(topic_id);

CREATE TABLE IF NOT EXISTS cat_group_members (
	group_id TEXT NOT NULL REFERENCES cat_groups(id) ON DELETE CASCADE,
	device_id TEXT NOT NULL,
	sign_pub TEXT NOT NULL DEFAULT '',
	display_name TEXT NOT NULL DEFAULT '',
	avatar TEXT NOT NULL DEFAULT '',
	cats_json TEXT NOT NULL DEFAULT '[]',
	online INTEGER NOT NULL DEFAULT 0,
	joined_at TEXT NOT NULL,
	PRIMARY KEY (group_id, device_id)
);
`

// sortableTimestampColumns lists every TEXT timestamp column across all business tables
// that must be stored in fixed-width UTC RFC3339Nano ("2006-01-02T15:04:05.000000000Z")
// so native SQLite string ordering & range comparisons match exact nanosecond chronology.
var sortableTimestampColumns = []struct {
	table string
	cols  []string
}{
	{"agents", []string{"created_at", "updated_at"}},
	{"projects", []string{"created_at"}},
	{"topics", []string{"archived_at", "created_at", "updated_at", "last_activity_at"}},
	{"topic_projects", []string{"added_at"}},
	{"messages", []string{"created_at", "updated_at"}},
	{"agent_sessions", []string{"updated_at"}},
	{"agent_seen_messages", []string{"seen_at"}},
	{"settings", []string{"updated_at"}},
	{"works", []string{"created_at", "updated_at"}},
	{"work_versions", []string{"created_at"}},
	{"ingress_sources", []string{"last_event_at", "created_at", "updated_at"}},
	{"event_receipts", []string{"created_at"}},
	{"quota_snapshots", []string{"resets_at", "recorded_at"}},
	{"schedules", []string{"last_run_at", "last_check_at", "next_run_at", "created_at", "updated_at"}},
	{"queue_entries", []string{"created_at"}},
	{"approvals", []string{"decided_at", "created_at", "updated_at"}},
	{"cat_groups", []string{"created_at", "updated_at"}},
	{"cat_group_members", []string{"joined_at"}},
}

// Older databases acquire messages.channel during column migration.
const usageIndexSQL = `CREATE INDEX IF NOT EXISTS idx_messages_agent_usage_cover
 ON messages(sender_type, created_at, seq, topic_id, channel, agent_id, sender_name, status, error_text, usage_json, id)
 WHERE sender_type = 'agent' AND status != 'streaming'`
