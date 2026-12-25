// The organization every pre-Phase 2 row, and every mock-server row, belongs to.
export const DEFAULT_ORG_ID = "org_default";
// The default organization's environment: the one mainframe in server/.env, which
// the real server registers under this ID (ensureDefaultEnvironment), and the
// mock's only environment. Pre-SPOOL-40 rows belong to it.
export const DEFAULT_ENVIRONMENT_ID = "env_default";

// The SQLite tables. Each entry runs once, in order, and PRAGMA user_version records how many have run.
// To add a table (scheduler, login, ...), append an entry. Never edit one that has
// already shipped: existing databases will not run it again.
// Add the same change to POSTGRES_MIGRATIONS below.
export const MIGRATIONS = [
  // 1: job history. id is our own row ID, not the job's API ID: the mock restarts
  // its job numbers on every run and JES reuses job IDs, so api_id is not unique.
  `CREATE TABLE job_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     api_id TEXT NOT NULL,
     job_id TEXT NOT NULL,
     name TEXT NOT NULL,
     owner TEXT NOT NULL,
     status TEXT NOT NULL,
     return_code TEXT,
     jcl TEXT NOT NULL,
     source TEXT NOT NULL,
     submitted_at TEXT NOT NULL,
     finished_at TEXT
   );
   CREATE INDEX job_history_api_id ON job_history (api_id);
   CREATE INDEX job_history_source_submitted ON job_history (source, submitted_at);`,

  // 2: login users. username is stored uppercase, like job owners, since it
  // becomes the owner of the jobs that user submits.
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     username TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     created_at TEXT NOT NULL
   );`,

  // 3: schedules (SPOOL-6). Exactly one of cron_expression (repeats) and run_at
  // (fires once) is set. Times are UTC ISO strings; cron expressions run in the
  // server's local time zone. job_history.schedule_id links a fired job back to
  // the schedule that submitted it. owner is the user who created the schedule
  // and becomes the owner of the jobs it submits (null on the mock, which has no login).
  `CREATE TABLE schedules (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source TEXT NOT NULL,
     owner TEXT,
     name TEXT NOT NULL,
     jcl TEXT NOT NULL,
     cron_expression TEXT,
     run_at TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     last_run_at TEXT,
     next_run_at TEXT,
     last_job_id TEXT,
     last_error TEXT,
     CHECK ((cron_expression IS NULL) <> (run_at IS NULL))
   );
   CREATE INDEX schedules_source ON schedules (source);
   ALTER TABLE job_history ADD COLUMN schedule_id INTEGER REFERENCES schedules (id) ON DELETE SET NULL;
   CREATE INDEX job_history_schedule ON job_history (schedule_id);`,

  // 4: job chains (SPOOL-8). A chain is an ordered list of JCL steps, each
  // submitted only after the one before it ends with CC 0004 or lower.
  // chain_steps keeps every step, including ones never submitted, so a chain
  // can be shown in full even after its history rows are trimmed.
  // job_history.chain_id and chain_step tag the jobs a chain submitted.
  `CREATE TABLE chains (
     id TEXT PRIMARY KEY,
     source TEXT NOT NULL,
     owner TEXT,
     status TEXT NOT NULL,
     error TEXT,
     created_at TEXT NOT NULL,
     finished_at TEXT
   );
   CREATE INDEX chains_source_status ON chains (source, status);
   CREATE TABLE chain_steps (
     chain_id TEXT NOT NULL REFERENCES chains (id) ON DELETE CASCADE,
     step INTEGER NOT NULL,
     name TEXT NOT NULL,
     jcl TEXT NOT NULL,
     state TEXT NOT NULL,
     job_api_id TEXT,
     job_id TEXT,
     job_status TEXT,
     return_code TEXT,
     error TEXT,
     PRIMARY KEY (chain_id, step)
   );
   ALTER TABLE job_history ADD COLUMN chain_id TEXT REFERENCES chains (id) ON DELETE SET NULL;
   ALTER TABLE job_history ADD COLUMN chain_step INTEGER;
   CREATE INDEX job_history_chain ON job_history (chain_id);`,

  // 5: history retention (SPOOL-34). archived_at is set when the retention policy
  // archives a row instead of deleting it; null means the row is current.
  `ALTER TABLE job_history ADD COLUMN archived_at TEXT;
   CREATE INDEX job_history_source_archived ON job_history (source, archived_at);`,

  // 6: organizations and environments (SPOOL-38, FR-17/18). Every existing row
  // moves into one default organization, so a single-org install keeps working
  // unchanged (NFR-01). org_id has no REFERENCES clause because SQLite can't add
  // one with a non-null default; nothing deletes organizations. credentials is
  // AES-256-GCM ciphertext (see environments.js), never returned by the API.
  // The default organization's environment is added at real-server startup from
  // server/.env, since its credentials can't be encrypted in SQL.
  `CREATE TABLE organizations (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   INSERT INTO organizations (id, name, created_at)
     VALUES ('${DEFAULT_ORG_ID}', 'Default', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
   CREATE TABLE environments (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     name TEXT NOT NULL,
     zosmf_base_url TEXT NOT NULL,
     credentials TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('healthy', 'unreachable', 'auth_failed')),
     last_checked_at TEXT NOT NULL,
     failed_checks INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     UNIQUE (org_id, name)
   );
   ALTER TABLE users ADD COLUMN org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}';
   ALTER TABLE users ADD COLUMN platform_admin INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE schedules ADD COLUMN org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}';
   ALTER TABLE chains ADD COLUMN org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}';
   ALTER TABLE job_history ADD COLUMN org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}';`,

  // 7: per-organization roles (SPOOL-39, FR-19). A user can be a member of more
  // than one organization, with a different role in each. users.org_id stays the
  // organization the user acts in. Every existing user becomes an operator of
  // that organization, which is what they could already do (NFR-01).
  `CREATE TABLE org_members (
     username TEXT NOT NULL REFERENCES users (username),
     org_id TEXT NOT NULL REFERENCES organizations (id),
     role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
     PRIMARY KEY (username, org_id)
   );
   INSERT INTO org_members (username, org_id, role) SELECT username, org_id, 'operator' FROM users;`,

  // 8: environment routing (SPOOL-40, FR-20, PRD §9.5). Every schedule, chain and
  // history row belongs to one environment, and only shows up and runs there.
  // Existing default-organization rows go to that organization's first environment,
  // or to env_default, the ID the real server gives the environment it creates from
  // server/.env. Rows of any other organization with no environment get NULL, which
  // no environment lists or runs, rather than landing in someone else's.
  `ALTER TABLE schedules ADD COLUMN environment_id TEXT;
   ALTER TABLE chains ADD COLUMN environment_id TEXT;
   ALTER TABLE job_history ADD COLUMN environment_id TEXT;
   ${["schedules", "chains", "job_history"]
     .map(
       (table) => `UPDATE ${table} SET environment_id = COALESCE(
           (SELECT id FROM environments e WHERE e.org_id = ${table}.org_id ORDER BY e.created_at, e.id LIMIT 1),
           CASE WHEN org_id = '${DEFAULT_ORG_ID}' THEN '${DEFAULT_ENVIRONMENT_ID}' END);`
     )
     .join("\n")}
   CREATE INDEX schedules_environment ON schedules (environment_id);
   CREATE INDEX chains_environment ON chains (environment_id);
   CREATE INDEX job_history_environment ON job_history (environment_id, archived_at);`,

  // 9: notification targets (SPOOL-42, FR-21, PRD §9.4). scope 'org' targets are
  // the organization's, seen by its admins; scope 'user' targets are created_by's
  // own. target is the email address or webhook URL, AES-256-GCM encrypted like
  // environment credentials (webhook URLs carry their secret, NFR-06), and
  // target_hint is the part the API shows. events is a JSON array of event types.
  // The last_* columns hold the latest delivery result, so a failed delivery is
  // visible to whoever can see the target (NFR-05); null until the first one.
  `CREATE TABLE notification_targets (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     scope TEXT NOT NULL CHECK (scope IN ('org', 'user')),
     kind TEXT NOT NULL CHECK (kind IN ('email', 'webhook')),
     target TEXT NOT NULL,
     target_hint TEXT NOT NULL,
     events TEXT NOT NULL,
     created_by TEXT NOT NULL REFERENCES users (username),
     created_at TEXT NOT NULL,
     last_status TEXT CHECK (last_status IN ('delivered', 'failed')),
     last_attempts INTEGER,
     last_error TEXT,
     last_delivery_at TEXT
   );
   CREATE INDEX notification_targets_org ON notification_targets (org_id, scope);`,

  // 10: service-account API keys (SPOOL-52, FR-25). A key belongs to one
  // organization and has one role there, like a user. Only the key's SHA-256 hash is
  // stored; prefix is the part the API shows. A revoked key keeps its row.
  `CREATE TABLE api_keys (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
     prefix TEXT NOT NULL,
     hash TEXT NOT NULL UNIQUE,
     created_by TEXT NOT NULL REFERENCES users (username),
     created_at TEXT NOT NULL,
     last_used_at TEXT,
     revoked_at TEXT
   );
   CREATE INDEX api_keys_org ON api_keys (org_id);`,

  // 11: job callbacks (SPOOL-53, FR-26). callback_url is where to send the finished
  // job, encrypted like a webhook URL. It is cleared once that has been done.
  `ALTER TABLE job_history ADD COLUMN callback_url TEXT;
   CREATE INDEX job_history_callback ON job_history (source) WHERE callback_url IS NOT NULL;`,

  // 12: reused job IDs (SPOOL-70). id_reused is 1 once a later job in the same
  // environment got the same api_id, so the server's job with that ID is not this one.
  // Stored, not worked out from newer rows, because a newer row can be deleted.
  `ALTER TABLE job_history ADD COLUMN id_reused INTEGER NOT NULL DEFAULT 0;
   UPDATE job_history SET id_reused = 1 WHERE EXISTS (
     SELECT 1 FROM job_history AS newer
     WHERE newer.api_id = job_history.api_id AND newer.source = job_history.source
       AND newer.environment_id IS job_history.environment_id AND newer.id > job_history.id
   );`,

  // 13: AI assist per organization (SPOOL-77, FR-23/24). Off until an admin turns it
  // on, for existing organizations too, because it sends job output to an LLM provider.
  `ALTER TABLE organizations ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_enabled IN (0, 1));`,
];

// The same database on Postgres (SPOOL-57, docs/database.md). It starts from the tables
// as SQLite migration 13 left them, since no Postgres database is older than that. From
// here on, a change to the tables is one more entry in both lists.
//
// Each query runs on both databases, so the tables match in names and in the values
// they hold: dates are ISO text and flags are 0 or 1. rowid, which SQLite has anyway,
// is the order in which rows were added.
export const POSTGRES_MIGRATIONS = [
  // 1: everything up to SQLite migration 13. The comments there explain each table.
  `CREATE TABLE organizations (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     created_at TEXT NOT NULL,
     ai_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_enabled IN (0, 1))
   );
   INSERT INTO organizations (id, name, created_at)
     VALUES ('${DEFAULT_ORG_ID}', 'Default', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));

   CREATE TABLE environments (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     name TEXT NOT NULL,
     zosmf_base_url TEXT NOT NULL,
     credentials TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('healthy', 'unreachable', 'auth_failed')),
     last_checked_at TEXT NOT NULL,
     failed_checks INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     UNIQUE (org_id, name)
   );

   CREATE TABLE users (
     id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
     username TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     created_at TEXT NOT NULL,
     org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
     platform_admin INTEGER NOT NULL DEFAULT 0
   );

   CREATE TABLE org_members (
     username TEXT NOT NULL REFERENCES users (username),
     org_id TEXT NOT NULL REFERENCES organizations (id),
     role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
     PRIMARY KEY (username, org_id)
   );

   CREATE TABLE schedules (
     id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
     source TEXT NOT NULL,
     owner TEXT,
     name TEXT NOT NULL,
     jcl TEXT NOT NULL,
     cron_expression TEXT,
     run_at TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     last_run_at TEXT,
     next_run_at TEXT,
     last_job_id TEXT,
     last_error TEXT,
     org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
     environment_id TEXT,
     CHECK ((cron_expression IS NULL) <> (run_at IS NULL))
   );
   CREATE INDEX schedules_source ON schedules (source);
   CREATE INDEX schedules_environment ON schedules (environment_id);

   CREATE TABLE chains (
     id TEXT PRIMARY KEY,
     source TEXT NOT NULL,
     owner TEXT,
     status TEXT NOT NULL,
     error TEXT,
     created_at TEXT NOT NULL,
     finished_at TEXT,
     org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
     environment_id TEXT,
     rowid BIGINT GENERATED BY DEFAULT AS IDENTITY
   );
   CREATE INDEX chains_source_status ON chains (source, status);
   CREATE INDEX chains_environment ON chains (environment_id);

   CREATE TABLE chain_steps (
     chain_id TEXT NOT NULL REFERENCES chains (id) ON DELETE CASCADE,
     step INTEGER NOT NULL,
     name TEXT NOT NULL,
     jcl TEXT NOT NULL,
     state TEXT NOT NULL,
     job_api_id TEXT,
     job_id TEXT,
     job_status TEXT,
     return_code TEXT,
     error TEXT,
     PRIMARY KEY (chain_id, step)
   );

   CREATE TABLE job_history (
     id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
     api_id TEXT NOT NULL,
     job_id TEXT NOT NULL,
     name TEXT NOT NULL,
     owner TEXT NOT NULL,
     status TEXT NOT NULL,
     return_code TEXT,
     jcl TEXT NOT NULL,
     source TEXT NOT NULL,
     submitted_at TEXT NOT NULL,
     finished_at TEXT,
     schedule_id BIGINT REFERENCES schedules (id) ON DELETE SET NULL,
     chain_id TEXT REFERENCES chains (id) ON DELETE SET NULL,
     chain_step INTEGER,
     archived_at TEXT,
     org_id TEXT NOT NULL DEFAULT '${DEFAULT_ORG_ID}',
     environment_id TEXT,
     callback_url TEXT,
     id_reused INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX job_history_api_id ON job_history (api_id);
   CREATE INDEX job_history_source_submitted ON job_history (source, submitted_at);
   CREATE INDEX job_history_schedule ON job_history (schedule_id);
   CREATE INDEX job_history_chain ON job_history (chain_id);
   CREATE INDEX job_history_source_archived ON job_history (source, archived_at);
   CREATE INDEX job_history_environment ON job_history (environment_id, archived_at);
   CREATE INDEX job_history_callback ON job_history (source) WHERE callback_url IS NOT NULL;

   CREATE TABLE notification_targets (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     scope TEXT NOT NULL CHECK (scope IN ('org', 'user')),
     kind TEXT NOT NULL CHECK (kind IN ('email', 'webhook')),
     target TEXT NOT NULL,
     target_hint TEXT NOT NULL,
     events TEXT NOT NULL,
     created_by TEXT NOT NULL REFERENCES users (username),
     created_at TEXT NOT NULL,
     last_status TEXT CHECK (last_status IN ('delivered', 'failed')),
     last_attempts INTEGER,
     last_error TEXT,
     last_delivery_at TEXT,
     rowid BIGINT GENERATED BY DEFAULT AS IDENTITY
   );
   CREATE INDEX notification_targets_org ON notification_targets (org_id, scope);

   CREATE TABLE api_keys (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL REFERENCES organizations (id),
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
     prefix TEXT NOT NULL,
     hash TEXT NOT NULL UNIQUE,
     created_by TEXT NOT NULL REFERENCES users (username),
     created_at TEXT NOT NULL,
     last_used_at TEXT,
     revoked_at TEXT,
     rowid BIGINT GENERATED BY DEFAULT AS IDENTITY
   );
   CREATE INDEX api_keys_org ON api_keys (org_id);`,
];
