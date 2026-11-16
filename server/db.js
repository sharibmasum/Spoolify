import Database from "better-sqlite3";
import { fileURLToPath } from "node:url";

// One SQLite file shared by the real and mock servers. SPOOLIFY_DB overrides the
// path, e.g. to point a test run at a throwaway file.
const DB_PATH = process.env.SPOOLIFY_DB || fileURLToPath(new URL("./spoolify.db", import.meta.url));

// Rows kept per source; older rows are trimmed on each insert.
export const HISTORY_LIMIT = 500;

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Each entry runs once, in order, and PRAGMA user_version records how many have run.
// To add a table (scheduler, login, ...), append an entry. Never edit one that has
// already shipped: existing databases will not run it again.
const MIGRATIONS = [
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

const insertJob = db.prepare(
  `INSERT INTO job_history (api_id, job_id, name, owner, status, return_code, jcl, source, submitted_at, schedule_id)
   VALUES (@id, @jobId, @name, @owner, @status, @returnCode, @jcl, @source, @now, @scheduleId)`
);
const trimSource = db.prepare(
  `DELETE FROM job_history
   WHERE source = @source AND id <= (
     SELECT id FROM job_history WHERE source = @source ORDER BY id DESC LIMIT 1 OFFSET @limit
   )`
);
// Updates the newest unfinished row for this job, and only if something changed.
const updateStatus = db.prepare(
  `UPDATE job_history
   SET status = @status,
       return_code = @returnCode,
       finished_at = CASE WHEN @status = 'OUTPUT' THEN @now ELSE NULL END
   WHERE id = (
       SELECT id FROM job_history
       WHERE api_id = @id AND source = @source AND finished_at IS NULL
       ORDER BY id DESC LIMIT 1
     )
     AND (status IS NOT @status OR return_code IS NOT @returnCode)`
);
const selectOne = db.prepare("SELECT * FROM job_history WHERE id = ? AND source = ?");
const deleteOne = db.prepare("DELETE FROM job_history WHERE id = ? AND source = ?");

const now = () => new Date().toISOString();

const recordSubmittedTx = db.transaction((job, jcl, source, scheduleId) => {
  insertJob.run({ ...job, returnCode: job.returnCode ?? null, jcl, source, now: now(), scheduleId });
  trimSource.run({ source, limit: HISTORY_LIMIT });
});

const recordStatusesTx = db.transaction((jobs, source) => {
  const timestamp = now();
  for (const job of jobs) {
    updateStatus.run({ id: job.id, status: job.status, returnCode: job.returnCode ?? null, source, now: timestamp });
  }
});

// job is the shared API job shape (docs/api.md); source is "mock" or "mainframe".
// scheduleId is set when the scheduler, not a person, submitted the job.
export const recordSubmitted = safely("insert", (job, jcl, source, scheduleId = null) =>
  recordSubmittedTx(job, jcl, source, scheduleId)
);

// Brings history up to date with jobs the server has just seen. Jobs with no
// unfinished history row (finished, or never submitted through Spoolify) are skipped.
export const recordStatus = safely("update", (jobOrJobs, source) =>
  recordStatusesTx(Array.isArray(jobOrJobs) ? jobOrJobs : [jobOrJobs], source)
);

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
  };
  if (withJcl) job.jcl = row.jcl;
  return job;
}

// filters: owner (exact), name (substring), status (exact), from (inclusive),
// to (exclusive), all already normalized by the caller.
export function listHistory(filters, source) {
  const where = ["source = @source"];
  if (filters.owner !== undefined) where.push("owner = @owner");
  if (filters.name !== undefined) where.push("instr(name, @name) > 0");
  if (filters.status !== undefined) where.push("status = @status");
  if (filters.from !== undefined) where.push("submitted_at >= @from");
  if (filters.to !== undefined) where.push("submitted_at < @to");

  const params = { source };
  for (const key of ["owner", "name", "status", "from", "to"]) {
    if (filters[key] !== undefined) params[key] = filters[key];
  }
  return db
    .prepare(`SELECT * FROM job_history WHERE ${where.join(" AND ")} ORDER BY submitted_at DESC, id DESC`)
    .all(params)
    .map((row) => toHistoryJob(row));
}

export function getHistory(id, source) {
  const row = selectOne.get(id, source);
  return row ? toHistoryJob(row, { withJcl: true }) : null;
}

export function deleteHistory(id, source) {
  return deleteOne.run(id, source).changes > 0;
}

export function listHistoryForSchedule(scheduleId, source) {
  return db
    .prepare("SELECT * FROM job_history WHERE schedule_id = ? AND source = ? ORDER BY submitted_at DESC, id DESC")
    .all(scheduleId, source)
    .map((row) => toHistoryJob(row));
}

// ---- Schedules (SPOOL-6). Rows are returned as stored; scheduler.js shapes them for the API.

const insertScheduleStmt = db.prepare(
  `INSERT INTO schedules (source, owner, name, jcl, cron_expression, run_at, enabled, created_at)
   VALUES (@source, @owner, @name, @jcl, @cron, @runAt, 1, @now)`
);

export function insertSchedule({ owner = null, name, jcl, cron = null, runAt = null }, source) {
  const { lastInsertRowid } = insertScheduleStmt.run({ source, owner, name, jcl, cron, runAt, now: now() });
  return getSchedule(Number(lastInsertRowid), source);
}

export function getSchedule(id, source) {
  return db.prepare("SELECT * FROM schedules WHERE id = ? AND source = ?").get(id, source) ?? null;
}

export function listSchedules(source) {
  return db.prepare("SELECT * FROM schedules WHERE source = ? ORDER BY id").all(source);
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

// Returns true if the user was created, false if an existing one was updated.
export function saveUser(username, passwordHash) {
  const existed = selectUser.get(username) !== undefined;
  upsertUser.run({ username, passwordHash, now: now() });
  return !existed;
}
