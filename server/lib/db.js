import Database from "better-sqlite3";
import { fileURLToPath } from "node:url";

// One SQLite file shared by the real and mock servers. SPOOLIFY_DB overrides the
// path, e.g. to point a test run at a throwaway file.
const DB_PATH = process.env.SPOOLIFY_DB || fileURLToPath(new URL("../spoolify.db", import.meta.url));

// History retention (FR-16), set in the environment so it can change without a code
// change. Rows past either limit are archived, never deleted: nothing exports history
// yet, so a deleted row would be lost for good. 0 turns a limit off.
function readLimit(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a whole number, 0 or more (got "${process.env[name]}")`);
  }
  return Number(raw);
}

// Unarchived rows kept per source. 500 matches the old fixed cap.
export const HISTORY_MAX_ROWS = readLimit("HISTORY_MAX_ROWS", 500);
// Rows submitted more than this many days ago are archived. Off by default.
export const HISTORY_MAX_AGE_DAYS = readLimit("HISTORY_MAX_AGE_DAYS", 0);

// The organization every pre-Phase 2 row, and every mock-server row, belongs to.
export const DEFAULT_ORG_ID = "org_default";
// The default organization's environment: the one mainframe in server/.env, which
// the real server registers under this ID (ensureDefaultEnvironment), and the
// mock's only environment. Pre-SPOOL-40 rows belong to it.
export const DEFAULT_ENVIRONMENT_ID = "env_default";

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Each entry runs once, in order, and PRAGMA user_version records how many have run.
// To add a table (scheduler, login, ...), append an entry. Never edit one that has
// already shipped: existing databases will not run it again.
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

db.transaction(() => {
  const version = db.pragma("user_version", { simple: true });
  for (let i = version; i < MIGRATIONS.length; i += 1) {
    db.exec(MIGRATIONS[i]);
  }
  if (version < MIGRATIONS.length) db.pragma(`user_version = ${MIGRATIONS.length}`);
})();

// Recording runs after the response has been sent, so a failure must never throw
// into the request handler. It is logged and the request carries on.
const safely = (label, fn) => (...args) => {
  try {
    return fn(...args);
  } catch (err) {
    console.error(`Job history ${label} failed: ${err.message}`);
    return undefined;
  }
};

// Every row belongs to the environment it ran in and that environment's
// organization (SPOOL-40). The servers resolve both from the environment the
// request or schedule named (lib/environment-scope.js), never from a client's
// orgId (NFR-03). Callers that pass neither get the default environment, as
// every row did before environments existed.
const DEFAULT_SCOPE = { environmentId: DEFAULT_ENVIRONMENT_ID, orgId: DEFAULT_ORG_ID };

const insertJob = db.prepare(
  `INSERT INTO job_history
     (api_id, job_id, name, owner, status, return_code, jcl, source, submitted_at, schedule_id, chain_id, chain_step,
      environment_id, org_id, callback_url)
   VALUES
     (@id, @jobId, @name, @owner, @status, @returnCode, @jcl, @source, @now, @scheduleId, @chainId, @chainStep,
      @environmentId, @orgId, @callback)`
);
const markIdReused = db.prepare(
  `UPDATE job_history SET id_reused = 1
   WHERE api_id = @id AND source = @source AND environment_id IS @environmentId`
);
// Archives every current row older than the newest @limit current rows.
const archivePastLimit = db.prepare(
  `UPDATE job_history SET archived_at = @now
   WHERE source = @source AND archived_at IS NULL AND id <= (
     SELECT id FROM job_history WHERE source = @source AND archived_at IS NULL
     ORDER BY id DESC LIMIT 1 OFFSET @limit
   )`
);
const archiveBefore = db.prepare(
  `UPDATE job_history SET archived_at = @now
   WHERE source = @source AND archived_at IS NULL AND submitted_at < @cutoff`
);
// Updates the newest unfinished row for this job in its environment (two
// mainframes can hand out the same JES ID), and only if something changed. A row whose
// ID was reused is left alone: the job seen now is not the one it recorded.
const updateStatus = db.prepare(
  `UPDATE job_history
   SET status = @status,
       return_code = @returnCode,
       finished_at = CASE WHEN @status = 'OUTPUT' THEN @now ELSE NULL END
   WHERE id = (
       SELECT id FROM job_history
       WHERE api_id = @id AND source = @source AND finished_at IS NULL AND id_reused = 0
         AND (@environmentId IS NULL OR environment_id = @environmentId)
       ORDER BY id DESC LIMIT 1
     )
     AND (status IS NOT @status OR return_code IS NOT @returnCode)`
);
// The same row updateStatus would change, read first so a job that is just
// finishing can be reported with its organization and the Spoolify user who
// submitted it (SPOOL-45).
const selectUnfinished = db.prepare(
  `SELECT id, owner, org_id FROM job_history
   WHERE api_id = @id AND source = @source AND finished_at IS NULL AND id_reused = 0
     AND (@environmentId IS NULL OR environment_id = @environmentId)
   ORDER BY id DESC LIMIT 1`
);
const selectOne = db.prepare("SELECT * FROM job_history WHERE id = ? AND source = ? AND environment_id = ?");
const deleteOne = db.prepare("DELETE FROM job_history WHERE id = ? AND source = ? AND environment_id = ?");

const now = () => new Date().toISOString();

const DAY_MS = 24 * 60 * 60 * 1000;

// Applies the retention policy to one source's rows. Runs on every submit.
function applyRetention(source, timestamp) {
  if (HISTORY_MAX_ROWS > 0) {
    archivePastLimit.run({ source, limit: HISTORY_MAX_ROWS, now: timestamp });
  }
  if (HISTORY_MAX_AGE_DAYS > 0) {
    const cutoff = new Date(Date.parse(timestamp) - HISTORY_MAX_AGE_DAYS * DAY_MS).toISOString();
    archiveBefore.run({ source, cutoff, now: timestamp });
  }
}

const recordSubmittedTx = db.transaction((job, jcl, source, tags) => {
  const timestamp = now();
  markIdReused.run({ id: job.id, source, environmentId: tags.environmentId });
  insertJob.run({ ...job, returnCode: job.returnCode ?? null, jcl, source, now: timestamp, ...tags });
  applyRetention(source, timestamp);
});

// Returns the jobs that just reached OUTPUT: { job, orgId, owner }. A history row
// finishes once (updateStatus only touches unfinished rows), so each job is
// returned here exactly once, however many times it is looked at afterwards.
const recordStatusesTx = db.transaction((jobs, source) => {
  const timestamp = now();
  const finished = [];
  for (const job of jobs) {
    const params = {
      id: job.id,
      status: job.status,
      returnCode: job.returnCode ?? null,
      environmentId: job.environmentId ?? null,
      source,
      now: timestamp,
    };
    const row = job.status === "OUTPUT" ? selectUnfinished.get(params) : undefined;
    const { changes } = updateStatus.run(params);
    if (row && changes > 0) finished.push({ job, orgId: row.org_id, owner: row.owner });
  }
  return finished;
});

// Listeners for jobs that have just finished (SPOOL-45). Called after the status
// is saved, so a listener that throws can't undo or block it.
const jobFinishedListeners = new Set();

// listener({ job, orgId, owner }). Returns a function that removes it.
export function onJobFinished(listener) {
  jobFinishedListeners.add(listener);
  return () => jobFinishedListeners.delete(listener);
}

function announceFinished(finished) {
  for (const entry of finished) {
    for (const listener of jobFinishedListeners) {
      try {
        listener(entry);
      } catch (err) {
        console.error(`Job finished listener failed: ${err.message}`);
      }
    }
  }
}

// job is the shared API job shape (docs/api.md); source is "mock" or "mainframe".
// tags say where the job ran (environmentId, orgId) and what submitted it:
// scheduleId for the scheduler, chainId and chainStep (0-based) for a job chain.
// callback is the job's encrypted callback URL, if it has one (job-callbacks.js).
export const recordSubmitted = safely(
  "insert",
  (job, jcl, source, { scheduleId = null, chainId = null, chainStep = null, callback = null, ...scope } = {}) =>
    recordSubmittedTx(job, jcl, source, { scheduleId, chainId, chainStep, callback, ...DEFAULT_SCOPE, ...scope })
);

// Brings history up to date with jobs the server has just seen. Jobs with no
// unfinished history row (finished, or never submitted through Spoolify) are skipped.
// Each job's environmentId limits the update to rows from that environment.
export const recordStatus = safely("update", (jobOrJobs, source) => {
  const finished = recordStatusesTx(Array.isArray(jobOrJobs) ? jobOrJobs : [jobOrJobs], source);
  announceFinished(finished);
});

// Jobs submitted since the given ISO time that haven't been seen to finish, for
// job-watcher.js. A row with no environment has no mainframe to ask.
export function listUnfinishedJobs(source, since) {
  return db
    .prepare(
      `SELECT id, api_id, environment_id FROM job_history
       WHERE source = ? AND finished_at IS NULL AND id_reused = 0 AND submitted_at >= ?
         AND environment_id IS NOT NULL ORDER BY id`
    )
    .all(source, since);
}

// Finished jobs whose callback hasn't been sent (SPOOL-53): { id, job, callback },
// where job is the shared API job shape and callback is still encrypted.
export function listDueCallbacks(source) {
  return db
    .prepare("SELECT * FROM job_history WHERE source = ? AND callback_url IS NOT NULL AND finished_at IS NOT NULL")
    .all(source)
    .map((row) => ({
      id: row.id,
      callback: row.callback_url,
      job: {
        id: row.api_id,
        jobId: row.job_id,
        name: row.name,
        owner: row.owner,
        status: row.status,
        returnCode: row.return_code,
        environmentId: row.environment_id,
      },
    }));
}

export function clearCallback(id) {
  db.prepare("UPDATE job_history SET callback_url = NULL WHERE id = ?").run(id);
}

function toHistoryJob(row, { withJcl = false } = {}) {
  const job = {
    historyId: row.id,
    id: row.api_id,
    jobId: row.job_id,
    name: row.name,
    owner: row.owner,
    status: row.status,
    returnCode: row.return_code,
    submittedAt: row.submitted_at,
    finishedAt: row.finished_at,
    chainId: row.chain_id,
    chainStep: row.chain_step,
    archivedAt: row.archived_at,
    environmentId: row.environment_id,
    idReused: row.id_reused === 1,
  };
  if (withJcl) job.jcl = row.jcl;
  return job;
}

// filters: owner (exact), name (substring), status (exact), from (inclusive),
// to (exclusive), all already normalized by the caller. archived: true lists only
// archived rows; otherwise only current ones. Only rows from environmentId.
export function listHistory(filters, source, environmentId) {
  const where = [
    "source = @source",
    "environment_id = @environmentId",
    filters.archived ? "archived_at IS NOT NULL" : "archived_at IS NULL",
  ];
  if (filters.owner !== undefined) where.push("owner = @owner");
  if (filters.name !== undefined) where.push("instr(name, @name) > 0");
  if (filters.status !== undefined) where.push("status = @status");
  if (filters.from !== undefined) where.push("submitted_at >= @from");
  if (filters.to !== undefined) where.push("submitted_at < @to");

  const params = { source, environmentId };
  for (const key of ["owner", "name", "status", "from", "to"]) {
    if (filters[key] !== undefined) params[key] = filters[key];
  }
  return db
    .prepare(`SELECT * FROM job_history WHERE ${where.join(" AND ")} ORDER BY submitted_at DESC, id DESC`)
    .all(params)
    .map((row) => toHistoryJob(row));
}

export function getHistory(id, source, environmentId) {
  const row = selectOne.get(id, source, environmentId);
  return row ? toHistoryJob(row, { withJcl: true }) : null;
}

export function deleteHistory(id, source, environmentId) {
  return deleteOne.run(id, source, environmentId).changes > 0;
}

// The JCL a job was submitted with, from its history row in this environment, or
// null if Spoolify didn't submit it. Used by "Suggest a fix" (RA-05), which needs
// the JCL as written, not JES's numbered JESJCL copy.
export function getSubmittedJcl(apiId, source, environmentId) {
  const row = db
    .prepare(
      "SELECT jcl FROM job_history WHERE api_id = ? AND source = ? AND environment_id = ? AND id_reused = 0"
    )
    .get(apiId, source, environmentId);
  return row?.jcl ?? null;
}

export function listHistoryForSchedule(scheduleId, source) {
  return db
    .prepare("SELECT * FROM job_history WHERE schedule_id = ? AND source = ? ORDER BY submitted_at DESC, id DESC")
    .all(scheduleId, source)
    .map((row) => toHistoryJob(row));
}

// ---- Schedules (SPOOL-6). Rows are returned as stored; scheduler.js shapes them for the API.

const insertScheduleStmt = db.prepare(
  `INSERT INTO schedules (source, owner, name, jcl, cron_expression, run_at, enabled, created_at, environment_id, org_id)
   VALUES (@source, @owner, @name, @jcl, @cron, @runAt, 1, @now, @environmentId, @orgId)`
);

export function insertSchedule({ owner = null, name, jcl, cron = null, runAt = null, ...scope }, source) {
  const { lastInsertRowid } = insertScheduleStmt.run({
    source,
    owner,
    name,
    jcl,
    cron,
    runAt,
    now: now(),
    ...DEFAULT_SCOPE,
    ...scope,
  });
  return getSchedule(Number(lastInsertRowid), source);
}

export function getSchedule(id, source) {
  return db.prepare("SELECT * FROM schedules WHERE id = ? AND source = ?").get(id, source) ?? null;
}

export function listSchedules(source, environmentId) {
  return db.prepare("SELECT * FROM schedules WHERE source = ? AND environment_id = ? ORDER BY id").all(source, environmentId);
}

export function listEnabledSchedules(source) {
  return db.prepare("SELECT * FROM schedules WHERE source = ? AND enabled = 1 ORDER BY id").all(source);
}

const SCHEDULE_COLUMNS = new Set(["enabled", "next_run_at", "last_run_at", "last_job_id", "last_error"]);

// Writes only the given columns, e.g. updateSchedule(3, { enabled: 0, next_run_at: null }).
export function updateSchedule(id, fields) {
  const keys = Object.keys(fields).filter((key) => SCHEDULE_COLUMNS.has(key));
  if (keys.length === 0) return;
  db.prepare(`UPDATE schedules SET ${keys.map((key) => `${key} = @${key}`).join(", ")} WHERE id = @id`).run({
    ...fields,
    id,
  });
}

export function deleteSchedule(id, source) {
  return db.prepare("DELETE FROM schedules WHERE id = ? AND source = ?").run(id, source).changes > 0;
}

// ---- Job chains (SPOOL-8). Rows are returned as stored; jobChains.js shapes them for the API.

const insertChainStmt = db.prepare(
  `INSERT INTO chains (id, source, owner, status, created_at, environment_id, org_id)
   VALUES (@id, @source, @owner, 'running', @now, @environmentId, @orgId)`
);
const insertChainStepStmt = db.prepare(
  `INSERT INTO chain_steps (chain_id, step, name, jcl, state) VALUES (@chainId, @step, @name, @jcl, @state)`
);
const selectChainSteps = db.prepare("SELECT * FROM chain_steps WHERE chain_id = ? ORDER BY step");

// steps: [{ name, jcl }] in run order. The first one starts at once.
export const insertChain = db.transaction(({ id, owner = null, steps, ...scope }, source) => {
  insertChainStmt.run({ id, source, owner, now: now(), ...DEFAULT_SCOPE, ...scope });
  steps.forEach(({ name, jcl }, step) => insertChainStepStmt.run({ chainId: id, step, name, jcl, state: step === 0 ? "running" : "pending" }));
});

// Returns the chain row with its step rows in order, or null.
export function getChain(id, source) {
  const chain = db.prepare("SELECT * FROM chains WHERE id = ? AND source = ?").get(id, source);
  return chain ? { ...chain, steps: selectChainSteps.all(id) } : null;
}

export function listChains(source, environmentId) {
  return db
    .prepare("SELECT * FROM chains WHERE source = ? AND environment_id = ? ORDER BY created_at DESC, rowid DESC")
    .all(source, environmentId)
    .map((chain) => ({ ...chain, steps: selectChainSteps.all(chain.id) }));
}

export function listRunningChainIds(source) {
  return db.prepare("SELECT id FROM chains WHERE source = ? AND status = 'running'").pluck().all(source);
}

const CHAIN_COLUMNS = new Set(["status", "error", "finished_at"]);
const CHAIN_STEP_COLUMNS = new Set(["state", "job_api_id", "job_id", "job_status", "return_code", "error"]);

function updateColumns(table, allowed, where, fields) {
  const keys = Object.keys(fields).filter((key) => allowed.has(key));
  if (keys.length === 0) return;
  db.prepare(`UPDATE ${table} SET ${keys.map((key) => `${key} = @${key}`).join(", ")} WHERE ${where}`).run(fields);
}

// Ends a chain: sets its final status, and marks every step that never got to
// run as skipped, so it reads as "will never run" rather than "not yet".
export const finishChain = db.transaction((id, status, error = null) => {
  updateColumns("chains", CHAIN_COLUMNS, "id = @id", { id, status, error, finished_at: now() });
  db.prepare("UPDATE chain_steps SET state = 'skipped' WHERE chain_id = ? AND state = 'pending'").run(id);
});

// Writes only the given columns, e.g. updateChainStep(id, 1, { state: "running" }).
export function updateChainStep(chainId, step, fields) {
  updateColumns("chain_steps", CHAIN_STEP_COLUMNS, "chain_id = @chainId AND step = @step", {
    ...fields,
    chainId,
    step,
  });
}

export function listHistoryForChain(chainId, source) {
  return db
    .prepare("SELECT * FROM job_history WHERE chain_id = ? AND source = ? ORDER BY chain_step, id")
    .all(chainId, source)
    .map((row) => toHistoryJob(row));
}

const selectUser = db.prepare("SELECT * FROM users WHERE username = ?");
// Seeding an existing username resets its password instead of failing.
const upsertUser = db.prepare(
  `INSERT INTO users (username, password_hash, created_at) VALUES (@username, @passwordHash, @now)
   ON CONFLICT (username) DO UPDATE SET password_hash = excluded.password_hash`
);

// username must already be normalized (uppercase); see auth.js.
export function findUserByUsername(username) {
  return selectUser.get(username) ?? null;
}

const updateUserOrg = db.prepare(
  `UPDATE users SET org_id = COALESCE(@orgId, org_id), platform_admin = COALESCE(@platformAdmin, platform_admin)
   WHERE username = @username`
);

const insertMember = db.prepare(
  "INSERT INTO org_members (username, org_id, role) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
);
const updateMemberRole = db.prepare("UPDATE org_members SET role = ? WHERE username = ? AND org_id = ?");

// Returns true if the user was created, false if an existing one was updated.
// orgId and platformAdmin change only when given; a new user without an orgId
// joins the default organization. The user is made a member of the organization
// they end up in: with role if given, else as an operator if not a member yet.
export const saveUser = db.transaction(
  (username, passwordHash, { orgId = null, platformAdmin = null, role = null } = {}) => {
    if (orgId !== null && !getOrganization(orgId)) throw new Error(`No organization with id ${orgId}`);
    const existed = selectUser.get(username) !== undefined;
    upsertUser.run({ username, passwordHash, now: now() });
    updateUserOrg.run({ username, orgId, platformAdmin: platformAdmin === null ? null : Number(platformAdmin) });
    const activeOrg = selectUser.get(username).org_id;
    insertMember.run(username, activeOrg, role ?? "operator");
    if (role !== null) updateMemberRole.run(role, username, activeOrg);
    return !existed;
  }
);

// ---- Roles (SPOOL-39). One row per user per organization they belong to.

// { [orgId]: role } for every organization the user is a member of.
export function listMemberships(username) {
  const rows = db.prepare("SELECT org_id, role FROM org_members WHERE username = ?").all(username);
  return Object.fromEntries(rows.map((row) => [row.org_id, row.role]));
}

// Changes a member's role. Returns "not_member", "last_admin" (the change would
// leave the organization with no admin), or "ok".
export const setMemberRole = db.transaction((orgId, username, role) => {
  const member = db.prepare("SELECT role FROM org_members WHERE username = ? AND org_id = ?").get(username, orgId);
  if (!member) return "not_member";
  if (member.role === "admin" && role !== "admin") {
    const { admins } = db
      .prepare("SELECT COUNT(*) AS admins FROM org_members WHERE org_id = ? AND role = 'admin'")
      .get(orgId);
    if (admins === 1) return "last_admin";
  }
  updateMemberRole.run(role, username, orgId);
  return "ok";
});

// ---- Organizations and environments (SPOOL-38). Rows are returned as stored;
// environments.js shapes them for the API and owns the credentials column.

export function insertOrganization({ id, name }) {
  db.prepare("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?)").run(id, name, now());
  return getOrganization(id);
}

export function getOrganization(id) {
  return db.prepare("SELECT * FROM organizations WHERE id = ?").get(id) ?? null;
}

export function setOrganizationAi(id, enabled) {
  db.prepare("UPDATE organizations SET ai_enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  return getOrganization(id);
}

export function listOrganizations() {
  return db.prepare("SELECT * FROM organizations ORDER BY created_at, id").all();
}

// fields: id, orgId, name, zosmfBaseUrl, credentials (already encrypted), status, checkedAt.
export function insertEnvironment(fields) {
  db.prepare(
    `INSERT INTO environments
       (id, org_id, name, zosmf_base_url, credentials, status, last_checked_at, failed_checks, created_at)
     VALUES (@id, @orgId, @name, @zosmfBaseUrl, @credentials, @status, @checkedAt,
       CASE WHEN @status = 'healthy' THEN 0 ELSE 1 END, @checkedAt)`
  ).run(fields);
  return getEnvironment(fields.id);
}

export function getEnvironment(id) {
  return db.prepare("SELECT * FROM environments WHERE id = ?").get(id) ?? null;
}

export function findEnvironmentByName(orgId, name) {
  return db.prepare("SELECT * FROM environments WHERE org_id = ? AND name = ?").get(orgId, name) ?? null;
}

export function listEnvironments(orgId) {
  return db.prepare("SELECT * FROM environments WHERE org_id = ? ORDER BY created_at, id").all(orgId);
}

export function listAllEnvironments() {
  return db.prepare("SELECT * FROM environments ORDER BY id").all();
}

// Records one health check: a healthy result resets the failure count, any other adds one.
export function recordEnvironmentCheck(id, status) {
  db.prepare(
    `UPDATE environments
     SET status = @status, last_checked_at = @now,
         failed_checks = CASE WHEN @status = 'healthy' THEN 0 ELSE failed_checks + 1 END
     WHERE id = @id`
  ).run({ id, status, now: now() });
  return getEnvironment(id);
}

// ---- Notification targets (SPOOL-42). Rows are returned as stored;
// notification-targets.js shapes them for the API and owns the target column.

// fields: id, orgId, scope, kind, target (already encrypted), targetHint, events (array), createdBy.
export function insertNotificationTarget(fields) {
  db.prepare(
    `INSERT INTO notification_targets
       (id, org_id, scope, kind, target, target_hint, events, created_by, created_at)
     VALUES (@id, @orgId, @scope, @kind, @target, @targetHint, @events, @createdBy, @createdAt)`
  ).run({ ...fields, events: JSON.stringify(fields.events), createdAt: now() });
  return getNotificationTarget(fields.id);
}

export function getNotificationTarget(id) {
  return db.prepare("SELECT * FROM notification_targets WHERE id = ?").get(id) ?? null;
}

// The targets one user may see in one organization: their own user-scoped ones,
// plus the organization's when includeOrg is true (admins). Oldest first.
export function listNotificationTargets(orgId, username, includeOrg) {
  return db
    .prepare(
      `SELECT * FROM notification_targets
       WHERE org_id = @orgId
         AND ((scope = 'user' AND created_by = @username) OR (scope = 'org' AND @includeOrg = 1))
       ORDER BY created_at, rowid`
    )
    .all({ orgId, username, includeOrg: includeOrg ? 1 : 0 });
}

// Every target in the organization subscribed to the event type, of either scope.
export function listNotificationTargetsForEvent(orgId, eventType) {
  return db
    .prepare(
      `SELECT * FROM notification_targets
       WHERE org_id = ? AND EXISTS (SELECT 1 FROM json_each(events) WHERE value = ?)
       ORDER BY created_at, rowid`
    )
    .all(orgId, eventType);
}

// Saves a delivery result from sendWebhook/sendEmail: { status, attempts, lastError }.
export function recordNotificationDelivery(id, { status, attempts, lastError = null }) {
  db.prepare(
    `UPDATE notification_targets
     SET last_status = ?, last_attempts = ?, last_error = ?, last_delivery_at = ?
     WHERE id = ?`
  ).run(status, attempts, status === "failed" ? lastError : null, now(), id);
  return getNotificationTarget(id);
}

// ---- API keys (SPOOL-52). Rows are returned as stored; api-keys.js shapes them.

// fields: id, orgId, name, role, prefix, hash, createdBy.
export function insertApiKey(fields) {
  db.prepare(
    `INSERT INTO api_keys (id, org_id, name, role, prefix, hash, created_by, created_at)
     VALUES (@id, @orgId, @name, @role, @prefix, @hash, @createdBy, @now)`
  ).run({ ...fields, now: now() });
  return db.prepare("SELECT * FROM api_keys WHERE id = ?").get(fields.id);
}

export function listApiKeys(orgId) {
  return db.prepare("SELECT * FROM api_keys WHERE org_id = ? ORDER BY created_at, rowid").all(orgId);
}

// The key with this hash if it still works, with its last use noted (to the minute,
// so a busy key doesn't write on every request).
export function useApiKey(hash) {
  const row = db.prepare("SELECT * FROM api_keys WHERE hash = ? AND revoked_at IS NULL").get(hash);
  if (!row) return null;
  const minuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
  if (!row.last_used_at || row.last_used_at < minuteAgo) {
    db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now(), row.id);
  }
  return row;
}

// Returns false if the organization has no such key. Revoking twice keeps the first time.
export function revokeApiKey(id, orgId) {
  return (
    db
      .prepare("UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND org_id = ?")
      .run(now(), id, orgId).changes > 0
  );
}
