// All identity, routing, queue, outbox and receipt facts live in the same WAL.
const schema = `
  CREATE TABLE IF NOT EXISTS identities (
    id TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES identities, name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE TABLE IF NOT EXISTS members (
    teamId TEXT REFERENCES teams, id TEXT, name TEXT NOT NULL,
    PRIMARY KEY(teamId,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams, name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, UNIQUE(id,teamId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, teamId TEXT NOT NULL, name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, UNIQUE(id,projectId,teamId),
    FOREIGN KEY(projectId,teamId) REFERENCES projects(id,teamId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS thread_grants (
    threadId TEXT REFERENCES threads, grantee TEXT REFERENCES identities, PRIMARY KEY(threadId,grantee)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS carriers (
    provider TEXT, id TEXT, PRIMARY KEY(provider,id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS accounts (
    userId TEXT REFERENCES identities, provider TEXT, carrier TEXT, id TEXT,
    PRIMARY KEY(userId,provider,carrier,id), FOREIGN KEY(provider,carrier) REFERENCES carriers
  ) STRICT;
  CREATE TABLE IF NOT EXISTS member_bindings (
    teamId TEXT, memberId TEXT, userId TEXT NOT NULL, provider TEXT NOT NULL,
    carrier TEXT NOT NULL, accountId TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(teamId,memberId), FOREIGN KEY(teamId,memberId) REFERENCES members,
    FOREIGN KEY(userId,provider,carrier,accountId) REFERENCES accounts
  ) STRICT;
  CREATE TABLE IF NOT EXISTS native_sessions (
    userId TEXT, teamId TEXT, projectId TEXT, threadId TEXT, memberId TEXT,
    provider TEXT, carrier TEXT, accountId TEXT, sessionId TEXT NOT NULL,
    PRIMARY KEY(userId,teamId,projectId,threadId,memberId,provider,carrier,accountId),
    FOREIGN KEY(teamId,memberId) REFERENCES members,
    FOREIGN KEY(threadId,projectId,teamId) REFERENCES threads(id,projectId,teamId),
    FOREIGN KEY(userId,provider,carrier,accountId) REFERENCES accounts
  ) STRICT;
  CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams, threadId TEXT NOT NULL REFERENCES threads,
    targets TEXT NOT NULL, relay INTEGER NOT NULL, retryOf TEXT REFERENCES turns
  ) STRICT;
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams, threadId TEXT NOT NULL REFERENCES threads,
    turnId TEXT NOT NULL REFERENCES turns, timestamp INTEGER NOT NULL,
    role TEXT NOT NULL, memberId TEXT, sourceId TEXT REFERENCES messages,
    text TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
    FOREIGN KEY(teamId,memberId) REFERENCES members(teamId,id),
    UNIQUE(sourceId,memberId)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_running_per_thread_member
    ON messages(threadId,memberId) WHERE status='running';
  CREATE INDEX IF NOT EXISTS thread_history ON messages(threadId);
  CREATE TABLE IF NOT EXISTS queue (
    sourceId TEXT PRIMARY KEY REFERENCES messages, targets TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES messages,
    title TEXT NOT NULL, html TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams, threadId TEXT NOT NULL REFERENCES threads,
    userId TEXT NOT NULL REFERENCES identities, type TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS user_replay ON events(userId,id);
  CREATE TABLE IF NOT EXISTS disabled_teams (
    teamId TEXT PRIMARY KEY REFERENCES teams
  ) STRICT;
  CREATE TABLE IF NOT EXISTS member_profiles (
    teamId TEXT, memberId TEXT, profile TEXT NOT NULL,
    PRIMARY KEY(teamId,memberId), FOREIGN KEY(teamId,memberId) REFERENCES members
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_rules (
    projectId TEXT PRIMARY KEY REFERENCES projects, rules TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS thread_overrides (
    threadId TEXT REFERENCES threads, teamId TEXT NOT NULL, memberId TEXT, settings TEXT NOT NULL,
    PRIMARY KEY(threadId,memberId), FOREIGN KEY(teamId,memberId) REFERENCES members
  ) STRICT;
  CREATE TABLE IF NOT EXISTS thread_settings (
    threadId TEXT PRIMARY KEY REFERENCES threads, settings TEXT NOT NULL DEFAULT '{}',
    updatedAt INTEGER NOT NULL, readThrough INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS thread_proposals (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, name TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','withdrawn')),
    linkedThreadId TEXT UNIQUE REFERENCES threads
  ) STRICT;
  CREATE TABLE IF NOT EXISTS drafts (
    threadId TEXT PRIMARY KEY REFERENCES threads, body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS message_details (
    messageId TEXT PRIMARY KEY REFERENCES messages, body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS message_events (
    messageId TEXT REFERENCES messages, seq INTEGER, body TEXT NOT NULL,
    PRIMARY KEY(messageId,seq)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS command_receipts (
    userId TEXT REFERENCES identities, requestId TEXT, fingerprint TEXT NOT NULL,
    result TEXT NOT NULL, PRIMARY KEY(userId,requestId)
  ) STRICT;
`;

// The original Spike had one implicit project and thread per team. Upgrade
// those facts once, without copying the queue or issuing any new commands.
export function initialize(db) {
  const prior = db.prepare('PRAGMA table_info(members)').all().some(c => c.name === 'sessionId');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (prior) db.exec(`
      ALTER TABLE teams ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE turns ADD COLUMN threadId TEXT REFERENCES threads;
      ALTER TABLE messages ADD COLUMN threadId TEXT REFERENCES threads;
      ALTER TABLE events ADD COLUMN threadId TEXT REFERENCES threads;
      ALTER TABLE events ADD COLUMN userId TEXT REFERENCES identities;
      DROP INDEX IF EXISTS one_running_per_member;
    `);
    db.exec(schema);
    if (prior) db.exec(`
      INSERT INTO identities(id) SELECT DISTINCT userId FROM teams;
      INSERT INTO projects(id,teamId,name) SELECT lower(hex(randomblob(16))),id,name FROM teams;
      INSERT INTO threads(id,projectId,teamId,name) SELECT teamId,id,teamId,name FROM projects;
      INSERT INTO carriers SELECT DISTINCT provider,'auto' FROM members;
      INSERT INTO accounts SELECT DISTINCT t.userId,m.provider,'auto','default'
        FROM members m JOIN teams t ON t.id=m.teamId;
      INSERT INTO member_bindings SELECT m.teamId,m.id,t.userId,m.provider,'auto','default',1
        FROM members m JOIN teams t ON t.id=m.teamId;
      INSERT INTO native_sessions SELECT t.userId,t.id,p.id,t.id,m.id,m.provider,'auto','default',m.sessionId
        FROM members m JOIN teams t ON t.id=m.teamId JOIN projects p ON p.teamId=t.id
        WHERE m.sessionId IS NOT NULL;
      UPDATE turns SET threadId=teamId;
      UPDATE messages SET threadId=teamId;
      UPDATE events SET threadId=teamId,userId=(SELECT userId FROM teams WHERE id=events.teamId);
      ALTER TABLE members DROP COLUMN sessionId;
      ALTER TABLE members DROP COLUMN provider;
    `);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}
