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

export const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// setTimeout overflows above 2^31-1 ms (about 24.8 days), so long waits re-arm in steps.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export class ScheduleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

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
// submit(jcl, { scheduleId, owner }): the same submit path POST /api/jobs uses;
// resolves to the API job. owner is null on the mock, which has no login.
export function createScheduler({ source, submit }) {
  const armed = new Map(); // schedule id -> { stop() }

  async function fire(row, task) {
    const firedAt = new Date().toISOString();
    const done = { last_run_at: firedAt };
    if (row.run_at) Object.assign(done, { enabled: 0, next_run_at: null });
    else done.next_run_at = task.getNextRun()?.toISOString() ?? null;

    try {
      const job = await submit(row.jcl, { scheduleId: row.id, owner: row.owner });
      Object.assign(done, { last_job_id: job.id, last_error: null });
      console.log(`Schedule ${row.id} (${row.name}) submitted ${job.id}`);
    } catch (err) {
      done.last_error = err.message;
      console.error(`Schedule ${row.id} (${row.name}) failed to submit: ${err.message}`);
    }

    if (row.run_at) armed.delete(row.id);
    // The schedule may have been deleted while the submit was in flight.
    if (getSchedule(row.id, source)) updateSchedule(row.id, done);
  }

  function armOneOff(row) {
    let timer;
    const wait = () => {
      const delay = Date.parse(row.run_at) - Date.now();
      timer = delay > MAX_TIMEOUT_MS ? setTimeout(wait, MAX_TIMEOUT_MS) : setTimeout(() => fire(row), Math.max(delay, 0));
    };
    wait();
    armed.set(row.id, { stop: () => clearTimeout(timer) });
    updateSchedule(row.id, { next_run_at: row.run_at });
  }

  function armCron(row) {
    const task = cron.schedule(row.cron_expression, () => fire(row, task), { noOverlap: true });
    armed.set(row.id, task);
    updateSchedule(row.id, { next_run_at: task.getNextRun()?.toISOString() ?? null });
  }

  function arm(row) {
    disarm(row.id);
    if (row.cron_expression) armCron(row);
    else armOneOff(row);
  }

  function disarm(id) {
    armed.get(id)?.stop();
    armed.delete(id);
  }

  function find(id) {
    const row = Number.isSafeInteger(id) ? getSchedule(id, source) : null;
    if (!row) throw new ScheduleError(404, "Schedule not found");
    return row;
  }

  return {
    start() {
      const rows = listEnabledSchedules(source);
      for (const row of rows) arm(row);
      console.log(`Scheduler armed ${rows.length} schedule(s) (time zone ${TIMEZONE})`);
    },

    // input is validated by the router: { owner, name, jcl, cron } or { owner, name, jcl, runAt }.
    create(input) {
      const row = insertSchedule(input, source);
      arm(row);
      return toApiSchedule(getSchedule(row.id, source));
    },

    list() {
      return listSchedules(source).map(toApiSchedule);
    },

    get(id) {
      return toApiSchedule(find(id));
    },

    setEnabled(id, enabled) {
      const row = find(id);
      if (enabled && row.run_at && Date.parse(row.run_at) <= Date.now()) {
        throw new ScheduleError(409, "This one-off schedule's runAt has passed; create a new schedule instead");
      }
      if (enabled) {
        updateSchedule(id, { enabled: 1 });
        arm({ ...row, enabled: 1 });
      } else {
        disarm(id);
        updateSchedule(id, { enabled: 0, next_run_at: null });
      }
      return toApiSchedule(getSchedule(id, source));
    },

    remove(id) {
      find(id);
      disarm(id);
      deleteSchedule(id, source);
    },
  };
}
