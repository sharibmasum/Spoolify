import cron from "node-cron";
import {
  deleteSchedule,
  getSchedule,
  insertSchedule,
  listEnabledSchedules,
  listSchedules,
  updateSchedule,
} from "./db.js";

// Runs saved JCL once at a set time (runAt) or repeatedly on a 5-field cron
// expression. Cron expressions use the server's local time zone (TIMEZONE below);
// runAt is an absolute instant, so time zones do not affect it.
//
// After a restart, every enabled schedule is armed again. A recurring schedule
// does not catch up on runs it missed while the server was down: it waits for
// its next time. A one-off whose time passed while the server was down fires
// once, straight away, since otherwise it would never run.
//
// Every schedule belongs to one environment (SPOOL-40) and always submits there:
// a fire passes the schedule row's own environment_id to submit, never the
// environment of whoever is looking at it. The API sees only one environment's
// schedules at a time: scope below is its { environmentId, orgId }.

export const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// setTimeout overflows above 2^31-1 ms (about 24.8 days), so long waits re-arm in steps.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export class ScheduleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const scopeOfRow = (row) => ({ orgId: row.org_id, environmentId: row.environment_id });

function toApiSchedule(row) {
  return {
    id: row.id,
    owner: row.owner,
    name: row.name,
    jcl: row.jcl,
    cron: row.cron_expression,
    runAt: row.run_at,
    enabled: row.enabled === 1,
    timezone: TIMEZONE,
    createdAt: row.created_at,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    lastJobId: row.last_job_id,
    lastError: row.last_error,
    environmentId: row.environment_id,
  };
}

// Returns an error message, or null if the expression is a valid 5-field cron expression.
export function cronError(expression) {
  if (typeof expression !== "string" || expression.trim().split(/\s+/).length !== 5) {
    return "cron must be a 5-field cron expression (minute hour day-of-month month day-of-week)";
  }
  return cron.validate(expression.trim()) ? null : `Invalid cron expression: ${expression}`;
}

// source: "mock" or "mainframe", matching job history.
// submit(jcl, { scheduleId, owner, environmentId, orgId }): the same submit path
// POST /api/jobs uses; resolves to the API job. owner is null on the mock, which
// has no login.
// onFailed(schedule, orgId), optional: called when a fire could not submit its job
// (SPOOL-45), with the schedule in its API shape (lastError set). It never delays
// or breaks the scheduler.
export function createScheduler({ source, submit, onFailed }) {
  const armed = new Map(); // schedule id -> { stop() }

  async function fire(row, task) {
    const scope = scopeOfRow(row);
    // It may have been paused or deleted at the moment it was being armed.
    if (!(await getSchedule(row.id, source, scope))?.enabled) return;

    const firedAt = new Date().toISOString();
    const done = { last_run_at: firedAt };
    if (row.run_at) Object.assign(done, { enabled: 0, next_run_at: null });
    else done.next_run_at = task.getNextRun()?.toISOString() ?? null;

    try {
      const job = await submit(row.jcl, {
        scheduleId: row.id,
        owner: row.owner,
        environmentId: row.environment_id,
        orgId: row.org_id,
      });
      Object.assign(done, { last_job_id: job.id, last_error: null });
      console.log(`Schedule ${row.id} (${row.name}) submitted ${job.id}`);
    } catch (err) {
      done.last_error = err.message;
      console.error(`Schedule ${row.id} (${row.name}) failed to submit: ${err.message}`);
      try {
        onFailed?.(toApiSchedule({ ...row, ...done }), row.org_id);
      } catch (hookErr) {
        console.error(`Schedule ${row.id} failure listener failed: ${hookErr.message}`);
      }
    }

    if (row.run_at) armed.delete(row.id);
    // Changes nothing if the schedule was deleted while the submit was in flight.
    await updateSchedule(row.id, done, scope);
  }

  // A timer can't handle a rejection, and an unhandled one would stop the server.
  const fireNow = (row, task) =>
    fire(row, task).catch((err) => console.error(`Schedule ${row.id} (${row.name}) failed: ${err.message}`));

  function armOneOff(row) {
    let timer;
    const wait = () => {
      const delay = Date.parse(row.run_at) - Date.now();
      timer = delay > MAX_TIMEOUT_MS ? setTimeout(wait, MAX_TIMEOUT_MS) : setTimeout(() => fireNow(row), Math.max(delay, 0));
    };
    wait();
    armed.set(row.id, { stop: () => clearTimeout(timer) });
    return row.run_at;
  }

  function armCron(row) {
    const task = cron.schedule(row.cron_expression, () => fireNow(row, task), { noOverlap: true });
    armed.set(row.id, task);
    return task.getNextRun()?.toISOString() ?? null;
  }

  async function arm(row) {
    disarm(row.id);
    const nextRunAt = row.cron_expression ? armCron(row) : armOneOff(row);
    await updateSchedule(row.id, { next_run_at: nextRunAt }, scopeOfRow(row));
  }

  function disarm(id) {
    armed.get(id)?.stop();
    armed.delete(id);
  }

  // A schedule in another environment is not found, as if it didn't exist.
  async function find(id, scope) {
    const row = Number.isSafeInteger(id) ? await getSchedule(id, source, scope) : null;
    if (!row) throw new ScheduleError(404, "Schedule not found");
    return row;
  }

  return {
    async start() {
      const rows = await listEnabledSchedules(source);
      for (const row of rows) await arm(row);
      console.log(`Scheduler armed ${rows.length} schedule(s) (time zone ${TIMEZONE})`);
    },

    // input is validated by the router: { owner, name, jcl, cron } or { owner, name,
    // jcl, runAt }, plus the environmentId and orgId the request was scoped to.
    async create(input) {
      const row = await insertSchedule(input, source);
      await arm(row);
      return toApiSchedule(await getSchedule(row.id, source, scopeOfRow(row)));
    },

    async list(scope) {
      return (await listSchedules(source, scope)).map(toApiSchedule);
    },

    async get(id, scope) {
      return toApiSchedule(await find(id, scope));
    },

    async setEnabled(id, enabled, scope) {
      const row = await find(id, scope);
      if (enabled && row.run_at && Date.parse(row.run_at) <= Date.now()) {
        throw new ScheduleError(409, "This one-off schedule's runAt has passed; create a new schedule instead");
      }
      if (enabled) {
        await updateSchedule(id, { enabled: 1 }, scope);
        await arm({ ...row, enabled: 1 });
      } else {
        disarm(id);
        await updateSchedule(id, { enabled: 0, next_run_at: null }, scope);
      }
      return toApiSchedule(await getSchedule(id, source, scope));
    },

    async remove(id, scope) {
      await find(id, scope);
      disarm(id);
      await deleteSchedule(id, source, scope);
    },
  };
}
