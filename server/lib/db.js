import { fileURLToPath } from "node:url";
import { openPostgres, openSqlite } from "./database.js";
import { DEFAULT_ENVIRONMENT_ID, DEFAULT_ORG_ID } from "./migrations.js";

export { DEFAULT_ENVIRONMENT_ID, DEFAULT_ORG_ID };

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

// Postgres when DATABASE_URL is set (SPOOL-57, docs/database.md). Otherwise one SQLite
// file, shared by the real and mock servers. SPOOLIFY_DB overrides its path, e.g. to
// point a test run at a throwaway file.
export const db = process.env.DATABASE_URL
  ? await openPostgres(process.env.DATABASE_URL)
  : openSqlite(process.env.SPOOLIFY_DB || fileURLToPath(new URL("../spoolify.db", import.meta.url)));

// A job that ran must not turn into a failed request because its history couldn't be
// saved, so a failure is logged and the request carries on.
const safely = (label, fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    console.error(`Job history ${label} failed: ${err.message}`);
    return undefined;
  }
};

// Every row belongs to the environment it ran in and that environment's
// organization (SPOOL-40). The servers resolve both from the environment the
// request or schedule named (lib/environment-scope.js), never from a client's
// orgId (NFR-03).
//
// So every function below on jobs, schedules or chains takes that scope, and its query
// only touches rows of that organization and environment (SPOOL-57, FR-28). Without one
// it throws: a caller that forgets the organization gets an error, never another
// organization's rows. The few that work across organizations, for the server's own
// background work, say so.
function scoped({ orgId, environmentId } = {}) {
  if (!orgId || !environmentId) throw new Error("This query needs the organization and environment it is for");
  return { orgId, environmentId };
}
const IN_SCOPE = "org_id = @orgId AND environment_id = @environmentId";

const now = () => new Date().toISOString();

const DAY_MS = 24 * 60 * 60 * 1000;

// Applies the retention policy to one source's rows. Runs on every submit.
async function applyRetention(tx, source, timestamp) {
  if (HISTORY_MAX_ROWS > 0) {
    // Archives every current row older than the newest @limit current rows.
    await tx.run(
      `UPDATE job_history SET archived_at = @now
       WHERE source = @source AND archived_at IS NULL AND id <= (
         SELECT id FROM job_history WHERE source = @source AND archived_at IS NULL
         ORDER BY id DESC LIMIT 1 OFFSET @limit
       )`,
      { source, limit: HISTORY_MAX_ROWS, now: timestamp }
    );
  }
  if (HISTORY_MAX_AGE_DAYS > 0) {
    const cutoff = new Date(Date.parse(timestamp) - HISTORY_MAX_AGE_DAYS * DAY_MS).toISOString();
    await tx.run(
      "UPDATE job_history SET archived_at = @now WHERE source = @source AND archived_at IS NULL AND submitted_at < @cutoff",
      { source, cutoff, now: timestamp }
    );
  }
}

// Listeners for jobs that have just finished (SPOOL-45). Called after the status
// is saved, so a listener that throws can't undo or block it.
const jobFinishedListeners = new Set();

// listener({ job, orgId, owner }). Returns a function that removes it.
export function onJobFinished(listener) {
  jobFinishedListeners.add(listener);
  return () => jobFinishedListeners.delete(listener);
}

function announceFinished(entry) {
  for (const listener of jobFinishedListeners) {
    try {
      listener(entry);
    } catch (err) {
      console.error(`Job finished listener failed: ${err.message}`);
    }
  }
}

// job is the shared API job shape (docs/api.md); source is "mock" or "mainframe".
// tags say where the job ran (environmentId, orgId) and what submitted it:
// scheduleId for the scheduler, chainId and chainStep (0-based) for a job chain.
// callback is the job's encrypted callback URL, if it has one (job-callbacks.js).
export const recordSubmitted = safely(
  "insert",
  async (job, jcl, source, { scheduleId = null, chainId = null, chainStep = null, callback = null, ...scope } = {}) => {
    const { id, jobId, name, owner, status, returnCode = null } = job;
    const timestamp = now();
    const row = {
      id, jobId, name, owner, status, returnCode, jcl, source, now: timestamp,
      scheduleId, chainId, chainStep, callback, ...scoped(scope),
    };
    await db.transaction(async (tx) => {
      await tx.run(
        `UPDATE job_history SET id_reused = 1 WHERE api_id = @id AND source = @source AND ${IN_SCOPE}`,
        row
      );
      await tx.run(
        `INSERT INTO job_history
           (api_id, job_id, name, owner, status, return_code, jcl, source, submitted_at, schedule_id, chain_id,
            chain_step, environment_id, org_id, callback_url)
         VALUES
           (@id, @jobId, @name, @owner, @status, @returnCode, @jcl, @source, @now, @scheduleId, @chainId,
            @chainStep, @environmentId, @orgId, @callback)`,
        row
      );
      await applyRetention(tx, source, timestamp);
    });
  }
);

// Brings history up to date with jobs the server has just seen. Jobs with no
// unfinished history row (finished, or never submitted through Spoolify) are skipped.
// Each job's environmentId limits the update to rows from that environment, which belongs
// to one organization.
export const recordStatus = safely("update", async (jobOrJobs, source) => {
  // Copied first: the mock changes its job objects while the server is waiting here.
  const seen = [jobOrJobs].flat().map((job) => ({ ...job }));
  if (seen.length === 0) return;
  if (!seen.every((job) => job.environmentId)) throw new Error("a job has no environmentId");
  const timestamp = now();
  // Most jobs in a list finished long ago, so one query finds the few that need saving.
  const open = await db.all(
    `SELECT DISTINCT api_id FROM job_history
     WHERE source = ? AND finished_at IS NULL AND api_id IN (${seen.map(() => "?").join(", ")})`,
    [source, ...seen.map((job) => job.id)]
  );
  const openIds = new Set(open.map((row) => row.api_id));

  for (const job of seen) {
    if (!openIds.has(job.id)) continue;
    // Updates the newest unfinished row for this job in its environment (two mainframes
    // can hand out the same JES ID), and only if something changed. A row whose ID was
    // reused is left alone: the job seen now is not the one it recorded. finished_at is
    // checked again outside the subquery because Postgres rechecks only that part when
    // two updates meet, and a late "ACTIVE" must not reopen a finished job.
    const row = await db.get(
      `UPDATE job_history
       SET status = @status,
           return_code = @returnCode,
           finished_at = CASE WHEN @status = 'OUTPUT' THEN @now ELSE NULL END
       WHERE id = (
           SELECT id FROM job_history
           WHERE api_id = @id AND source = @source AND environment_id = @environmentId
             AND finished_at IS NULL AND id_reused = 0
           ORDER BY id DESC LIMIT 1
         )
         AND finished_at IS NULL
         AND (status <> @status OR return_code IS DISTINCT FROM @returnCode)
       RETURNING org_id, owner`,
      {
        id: job.id,
        status: job.status,
        returnCode: job.returnCode ?? null,
        environmentId: job.environmentId,
        source,
        now: timestamp,
      }
    );
    // A row finishes once, so each job is announced once however often it is looked at.
    // owner is the Spoolify user who submitted it (SPOOL-45).
    if (row && job.status === "OUTPUT") announceFinished({ job, orgId: row.org_id, owner: row.owner });
  }
});

// Jobs submitted since the given ISO time that haven't been seen to finish, for
// job-watcher.js, in every organization. A row with no environment has no mainframe to ask.
export function listUnfinishedJobs(source, since) {
  return db.all(
    `SELECT id, api_id, environment_id FROM job_history
     WHERE source = ? AND finished_at IS NULL AND id_reused = 0 AND submitted_at >= ?
       AND environment_id IS NOT NULL ORDER BY id`,
    [source, since]
  );
}

// Finished jobs whose callback hasn't been sent (SPOOL-53): { id, job, callback },
// in every organization, where job is the shared API job shape and callback is still encrypted.
export async function listDueCallbacks(source) {
  const rows = await db.all(
    `SELECT * FROM job_history
     WHERE source = ? AND callback_url IS NOT NULL AND finished_at IS NOT NULL ORDER BY id`,
    [source]
  );
  return rows.map((row) => ({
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

export async function clearCallback(id) {
  await db.run("UPDATE job_history SET callback_url = NULL WHERE id = ?", [id]);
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
// archived rows; otherwise only current ones.
export async function listHistory(filters, source, scope) {
  const where = [
    "source = @source",
    IN_SCOPE,
    filters.archived ? "archived_at IS NOT NULL" : "archived_at IS NULL",
  ];
  if (filters.owner !== undefined) where.push("owner = @owner");
  // Not LIKE, where the _ and % in a name would match anything.
  if (filters.name !== undefined) where.push("(@name = '' OR replace(name, @name, '') <> name)");
  if (filters.status !== undefined) where.push("status = @status");
  if (filters.from !== undefined) where.push("submitted_at >= @from");
  if (filters.to !== undefined) where.push("submitted_at < @to");

  const params = { source, ...scoped(scope) };
  for (const key of ["owner", "name", "status", "from", "to"]) {
    if (filters[key] !== undefined) params[key] = filters[key];
  }
  const rows = await db.all(
    `SELECT * FROM job_history WHERE ${where.join(" AND ")} ORDER BY submitted_at DESC, id DESC`,
    params
  );
  return rows.map((row) => toHistoryJob(row));
}

export async function getHistory(id, source, scope) {
  const row = await db.get(`SELECT * FROM job_history WHERE id = @id AND source = @source AND ${IN_SCOPE}`, {
    id,
    source,
    ...scoped(scope),
  });
  return row ? toHistoryJob(row, { withJcl: true }) : null;
}

export async function deleteHistory(id, source, scope) {
  const deleted = await db.run(`DELETE FROM job_history WHERE id = @id AND source = @source AND ${IN_SCOPE}`, {
    id,
    source,
    ...scoped(scope),
  });
  return deleted > 0;
}

// The JCL a job was submitted with, from its history row in this environment, or
// null if Spoolify didn't submit it. Used by "Suggest a fix" (RA-05), which needs
// the JCL as written, not JES's numbered JESJCL copy.
export async function getSubmittedJcl(apiId, source, scope) {
  const row = await db.get(
    `SELECT jcl FROM job_history WHERE api_id = @apiId AND source = @source AND ${IN_SCOPE} AND id_reused = 0`,
    { apiId, source, ...scoped(scope) }
  );
  return row?.jcl ?? null;
}

export async function listHistoryForSchedule(scheduleId, source, scope) {
  const rows = await db.all(
    `SELECT * FROM job_history WHERE schedule_id = @scheduleId AND source = @source AND ${IN_SCOPE}
     ORDER BY submitted_at DESC, id DESC`,
    { scheduleId, source, ...scoped(scope) }
  );
  return rows.map((row) => toHistoryJob(row));
}

// Writes only the given columns that are in allowed. params are the ones where uses.
async function updateColumns(on, table, allowed, fields, where, params) {
  const keys = Object.keys(fields).filter((key) => allowed.has(key));
  if (keys.length === 0) return;
  await on.run(`UPDATE ${table} SET ${keys.map((key) => `${key} = @${key}`).join(", ")} WHERE ${where}`, {
    ...fields,
    ...params,
  });
}

// ---- Schedules (SPOOL-6). Rows are returned as stored; scheduler.js shapes them for the API.

export async function insertSchedule({ owner = null, name, jcl, cron = null, runAt = null, ...scope }, source) {
  return db.get(
    `INSERT INTO schedules (source, owner, name, jcl, cron_expression, run_at, enabled, created_at, environment_id, org_id)
     VALUES (@source, @owner, @name, @jcl, @cron, @runAt, 1, @now, @environmentId, @orgId)
     RETURNING *`,
    { source, owner, name, jcl, cron, runAt, now: now(), ...scoped(scope) }
  );
}

export async function getSchedule(id, source, scope) {
  return db.get(`SELECT * FROM schedules WHERE id = @id AND source = @source AND ${IN_SCOPE}`, {
    id,
    source,
    ...scoped(scope),
  });
}

export async function listSchedules(source, scope) {
  return db.all(`SELECT * FROM schedules WHERE source = @source AND ${IN_SCOPE} ORDER BY id`, {
    source,
    ...scoped(scope),
  });
}

// Every organization's, for the scheduler to arm at startup. A row with no environment
// (migration 8) has nowhere to run.
export function listEnabledSchedules(source) {
  return db.all(
    "SELECT * FROM schedules WHERE source = ? AND enabled = 1 AND environment_id IS NOT NULL ORDER BY id",
    [source]
  );
}

const SCHEDULE_COLUMNS = new Set(["enabled", "next_run_at", "last_run_at", "last_job_id", "last_error"]);

// Writes only the given columns, e.g. updateSchedule(3, { enabled: 0, next_run_at: null }, scope).
export async function updateSchedule(id, fields, scope) {
  await updateColumns(db, "schedules", SCHEDULE_COLUMNS, fields, `id = @id AND ${IN_SCOPE}`, { id, ...scoped(scope) });
}

export async function deleteSchedule(id, source, scope) {
  const deleted = await db.run(`DELETE FROM schedules WHERE id = @id AND source = @source AND ${IN_SCOPE}`, {
    id,
    source,
    ...scoped(scope),
  });
  return deleted > 0;
}

// ---- Job chains (SPOOL-8). Rows are returned as stored; jobChains.js shapes them for the API.

// steps: [{ name, jcl }] in run order. The first one starts at once.
export async function insertChain({ id, owner = null, steps, ...scope }, source) {
  const row = { id, source, owner, now: now(), ...scoped(scope) };
  return db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO chains (id, source, owner, status, created_at, environment_id, org_id)
       VALUES (@id, @source, @owner, 'running', @now, @environmentId, @orgId)`,
      row
    );
    for (const [step, { name, jcl }] of steps.entries()) {
      await tx.run(
        "INSERT INTO chain_steps (chain_id, step, name, jcl, state) VALUES (@id, @step, @name, @jcl, @state)",
        { id, step, name, jcl, state: step === 0 ? "running" : "pending" }
      );
    }
  });
}

// Returns the chain row with its step rows in order, or null.
export async function getChain(id, source, scope) {
  const chain = await db.get(`SELECT * FROM chains WHERE id = @id AND source = @source AND ${IN_SCOPE}`, {
    id,
    source,
    ...scoped(scope),
  });
  if (!chain) return null;
  return { ...chain, steps: await db.all("SELECT * FROM chain_steps WHERE chain_id = ? ORDER BY step", [id]) };
}

export async function listChains(source, scope) {
  const where = `source = @source AND ${IN_SCOPE}`;
  const params = { source, ...scoped(scope) };
  const chains = await db.all(`SELECT * FROM chains WHERE ${where} ORDER BY created_at DESC, rowid DESC`, params);
  const steps = await db.all(
    `SELECT * FROM chain_steps WHERE chain_id IN (SELECT id FROM chains WHERE ${where}) ORDER BY step`,
    params
  );
  return chains.map((chain) => ({ ...chain, steps: steps.filter((step) => step.chain_id === chain.id) }));
}

// Every organization's, for the chain runner to clean up at startup.
export function listRunningChains(source) {
  return db.all(
    "SELECT * FROM chains WHERE source = ? AND status = 'running' AND environment_id IS NOT NULL",
    [source]
  );
}

const CHAIN_COLUMNS = new Set(["status", "error", "finished_at"]);
const CHAIN_STEP_COLUMNS = new Set(["state", "job_api_id", "job_id", "job_status", "return_code", "error"]);

// Steps have no organization of their own, only their chain's.
const CHAIN_IN_SCOPE = `SELECT id FROM chains WHERE id = @id AND ${IN_SCOPE}`;

// Ends a chain: sets its final status, and marks every step that never got to
// run as skipped, so it reads as "will never run" rather than "not yet".
export async function finishChain(id, status, error, scope) {
  const params = { id, ...scoped(scope) };
  return db.transaction(async (tx) => {
    await updateColumns(tx, "chains", CHAIN_COLUMNS, { status, error, finished_at: now() }, `id = @id AND ${IN_SCOPE}`, params);
    await tx.run(`UPDATE chain_steps SET state = 'skipped' WHERE chain_id IN (${CHAIN_IN_SCOPE}) AND state = 'pending'`, params);
  });
}

// Writes only the given columns, e.g. updateChainStep(id, 1, { state: "running" }, scope).
export async function updateChainStep(id, step, fields, scope) {
  const where = `chain_id IN (${CHAIN_IN_SCOPE}) AND step = @step`;
  await updateColumns(db, "chain_steps", CHAIN_STEP_COLUMNS, fields, where, { id, step, ...scoped(scope) });
}

export async function listHistoryForChain(chainId, source, scope) {
  const rows = await db.all(
    `SELECT * FROM job_history WHERE chain_id = @chainId AND source = @source AND ${IN_SCOPE} ORDER BY chain_step, id`,
    { chainId, source, ...scoped(scope) }
  );
  return rows.map((row) => toHistoryJob(row));
}

// ---- Users (SPOOL-16).

// username must already be normalized (uppercase); see auth.js.
export function findUserByUsername(username) {
  return db.get("SELECT * FROM users WHERE username = ?", [username]);
}

const setRole = (tx, orgId, username, role) =>
  tx.run("UPDATE org_members SET role = ? WHERE username = ? AND org_id = ?", [role, username, orgId]);

// Returns true if the user was created, false if an existing one was updated: seeding
// an existing username resets its password instead of failing.
// orgId and platformAdmin change only when given; a new user without an orgId
// joins the default organization. The user is made a member of the organization
// they end up in: with role if given, else as an operator if not a member yet.
export function saveUser(username, passwordHash, { orgId = null, platformAdmin = null, role = null } = {}) {
  return db.transaction(async (tx) => {
    if (orgId !== null && !(await tx.get("SELECT id FROM organizations WHERE id = ?", [orgId]))) {
      throw new Error(`No organization with id ${orgId}`);
    }
    const existed = await tx.get("SELECT id FROM users WHERE username = ?", [username]);
    await tx.run(
      `INSERT INTO users (username, password_hash, created_at) VALUES (@username, @passwordHash, @now)
       ON CONFLICT (username) DO UPDATE SET password_hash = excluded.password_hash`,
      { username, passwordHash, now: now() }
    );
    const { org_id: activeOrg } = await tx.get(
      `UPDATE users SET org_id = COALESCE(@orgId, org_id), platform_admin = COALESCE(@platformAdmin, platform_admin)
       WHERE username = @username RETURNING org_id`,
      { username, orgId, platformAdmin: platformAdmin === null ? null : Number(platformAdmin) }
    );
    await tx.run("INSERT INTO org_members (username, org_id, role) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [
      username, activeOrg, role ?? "operator",
    ]);
    if (role !== null) await setRole(tx, activeOrg, username, role);
    return !existed;
  });
}

// ---- Roles (SPOOL-39). One row per user per organization they belong to.

// { [orgId]: role } for every organization the user is a member of.
export async function listMemberships(username) {
  const rows = await db.all("SELECT org_id, role FROM org_members WHERE username = ? ORDER BY org_id", [username]);
  return Object.fromEntries(rows.map((row) => [row.org_id, row.role]));
}

// Changes a member's role. Returns "not_member", "last_admin" (the change would
// leave the organization with no admin), or "ok".
export function setMemberRole(orgId, username, role) {
  return db.transaction(async (tx) => {
    // Changes nothing, but makes a second change in this organization wait for this one.
    // Otherwise two admins demoting each other could both count two admins.
    await tx.run("UPDATE organizations SET name = name WHERE id = ?", [orgId]);
    const member = await tx.get("SELECT role FROM org_members WHERE username = ? AND org_id = ?", [username, orgId]);
    if (!member) return "not_member";
    if (member.role === "admin" && role !== "admin") {
      const { admins } = await tx.get(
        "SELECT COUNT(*) AS admins FROM org_members WHERE org_id = ? AND role = 'admin'",
        [orgId]
      );
      if (admins === 1) return "last_admin";
    }
    await setRole(tx, orgId, username, role);
    return "ok";
  });
}

// ---- Organizations and environments (SPOOL-38). Rows are returned as stored;
// environments.js shapes them for the API and owns the credentials column.

export function insertOrganization({ id, name }) {
  return db.get("INSERT INTO organizations (id, name, created_at) VALUES (?, ?, ?) RETURNING *", [id, name, now()]);
}

export function getOrganization(id) {
  return db.get("SELECT * FROM organizations WHERE id = ?", [id]);
}

export function setOrganizationAi(id, enabled) {
  return db.get("UPDATE organizations SET ai_enabled = ? WHERE id = ? RETURNING *", [enabled ? 1 : 0, id]);
}

export function listOrganizations() {
  return db.all("SELECT * FROM organizations ORDER BY created_at, id");
}

// fields: id, orgId, name, zosmfBaseUrl, credentials (already encrypted), status, checkedAt.
export function insertEnvironment(fields) {
  return db.get(
    `INSERT INTO environments
       (id, org_id, name, zosmf_base_url, credentials, status, last_checked_at, failed_checks, created_at)
     VALUES (@id, @orgId, @name, @zosmfBaseUrl, @credentials, @status, @checkedAt,
       CASE WHEN @status = 'healthy' THEN 0 ELSE 1 END, @checkedAt)
     RETURNING *`,
    fields
  );
}

export function getEnvironment(id) {
  return db.get("SELECT * FROM environments WHERE id = ?", [id]);
}

export function findEnvironmentByName(orgId, name) {
  return db.get("SELECT * FROM environments WHERE org_id = ? AND name = ?", [orgId, name]);
}

export function listEnvironments(orgId) {
  return db.all("SELECT * FROM environments WHERE org_id = ? ORDER BY created_at, id", [orgId]);
}

export function listAllEnvironments() {
  return db.all("SELECT * FROM environments ORDER BY id");
}

// Records one health check: a healthy result resets the failure count, any other adds one.
export function recordEnvironmentCheck(id, status) {
  return db.get(
    `UPDATE environments
     SET status = @status, last_checked_at = @now,
         failed_checks = CASE WHEN @status = 'healthy' THEN 0 ELSE failed_checks + 1 END
     WHERE id = @id
     RETURNING *`,
    { id, status, now: now() }
  );
}

// ---- Notification targets (SPOOL-42). Rows are returned as stored;
// notification-targets.js shapes them for the API and owns the target column.

// fields: id, orgId, scope, kind, target (already encrypted), targetHint, events (array), createdBy.
export function insertNotificationTarget(fields) {
  return db.get(
    `INSERT INTO notification_targets
       (id, org_id, scope, kind, target, target_hint, events, created_by, created_at)
     VALUES (@id, @orgId, @scope, @kind, @target, @targetHint, @events, @createdBy, @createdAt)
     RETURNING *`,
    { ...fields, events: JSON.stringify(fields.events), createdAt: now() }
  );
}

// The targets one user may see in one organization: their own user-scoped ones,
// plus the organization's when includeOrg is true (admins). Oldest first.
export function listNotificationTargets(orgId, username, includeOrg) {
  return db.all(
    `SELECT * FROM notification_targets
     WHERE org_id = @orgId
       AND ((scope = 'user' AND created_by = @username) OR (scope = 'org' AND @includeOrg = 1))
     ORDER BY created_at, rowid`,
    { orgId, username, includeOrg: includeOrg ? 1 : 0 }
  );
}

// Every target in the organization subscribed to the event type, of either scope.
export async function listNotificationTargetsForEvent(orgId, eventType) {
  const rows = await db.all("SELECT * FROM notification_targets WHERE org_id = ? ORDER BY created_at, rowid", [orgId]);
  return rows.filter((row) => JSON.parse(row.events).includes(eventType));
}

// Saves a delivery result from sendWebhook/sendEmail: { status, attempts, lastError }.
export function recordNotificationDelivery(orgId, id, { status, attempts, lastError = null }) {
  return db.get(
    `UPDATE notification_targets
     SET last_status = ?, last_attempts = ?, last_error = ?, last_delivery_at = ?
     WHERE id = ? AND org_id = ? RETURNING *`,
    [status, attempts, status === "failed" ? lastError : null, now(), id, orgId]
  );
}

// ---- API keys (SPOOL-52). Rows are returned as stored; api-keys.js shapes them.

// fields: id, orgId, name, role, prefix, hash, createdBy.
export function insertApiKey(fields) {
  return db.get(
    `INSERT INTO api_keys (id, org_id, name, role, prefix, hash, created_by, created_at)
     VALUES (@id, @orgId, @name, @role, @prefix, @hash, @createdBy, @now) RETURNING *`,
    { ...fields, now: now() }
  );
}

export function listApiKeys(orgId) {
  return db.all("SELECT * FROM api_keys WHERE org_id = ? ORDER BY created_at, rowid", [orgId]);
}

// The key with this hash if it still works, with its last use noted (to the minute,
// so a busy key doesn't write on every request).
export async function useApiKey(hash) {
  const row = await db.get("SELECT * FROM api_keys WHERE hash = ? AND revoked_at IS NULL", [hash]);
  if (!row) return null;
  const minuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
  if (!row.last_used_at || row.last_used_at < minuteAgo) {
    await db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now(), row.id]);
  }
  return row;
}

// Returns false if the organization has no such key. Revoking twice keeps the first time.
export async function revokeApiKey(id, orgId) {
  const revoked = await db.run(
    "UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND org_id = ?",
    [now(), id, orgId]
  );
  return revoked > 0;
}
