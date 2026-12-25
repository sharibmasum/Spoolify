import express from "express";
import { listHistoryForSchedule } from "../lib/db.js";
import { defaultEnvironment } from "../lib/environment-scope.js";
import { asyncHandler } from "../lib/error-handler.js";
import { JOB_STATEMENT_ERROR, jobNameOf } from "../lib/jcl.js";
import { cronError, ScheduleError } from "../lib/scheduler.js";

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SCHEDULE_ID = /^[1-9]\d{0,14}$/;
const CREATE_FIELDS = new Set(["name", "jcl", "cron", "runAt"]);

function parseCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ScheduleError(400, "Body must be a JSON object");
  }
  const unknown = Object.keys(body).find((key) => !CREATE_FIELDS.has(key));
  if (unknown) throw new ScheduleError(400, `Unknown field: ${unknown}`);

  const { name, jcl, cron, runAt } = body;
  const jobName = jobNameOf(jcl);
  if (!jobName) throw new ScheduleError(400, JOB_STATEMENT_ERROR);
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 100)) {
    throw new ScheduleError(400, "name must be a nonempty string of at most 100 characters");
  }
  if ((cron === undefined) === (runAt === undefined)) {
    throw new ScheduleError(400, "Provide exactly one of cron (repeats) or runAt (fires once)");
  }

  const schedule = { name: name?.trim() || jobName, jcl };
  if (cron !== undefined) {
    const error = cronError(cron);
    if (error) throw new ScheduleError(400, error);
    schedule.cron = cron.trim().split(/\s+/).join(" ");
  } else {
    const ms = typeof runAt === "string" && DATE_TIME.test(runAt) ? Date.parse(runAt) : NaN;
    if (Number.isNaN(ms)) throw new ScheduleError(400, "runAt must be an ISO date-time with a time zone");
    if (ms <= Date.now()) throw new ScheduleError(400, "runAt must be in the future");
    schedule.runAt = new Date(ms).toISOString();
  }
  return schedule;
}

function parseId(req) {
  if (!SCHEDULE_ID.test(req.params.id)) throw new ScheduleError(404, "Schedule not found");
  return Number(req.params.id);
}

const route = (handler) =>
  asyncHandler(async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!(err instanceof ScheduleError)) throw err;
      res.status(err.status).json({ error: err.message });
    }
  });

function requireJson(req) {
  if (!req.is("application/json")) throw new ScheduleError(415, "Content-Type must be application/json");
}

// Mounted by both servers; each passes its own scheduler (see scheduler.js).
// read and write are the environment scopes from lib/environment-scope.js: they
// set req.environment, the one environment every route works in (SPOOL-40).
// write also gates the routes that change things and sets req.username, the
// schedule's owner. The mock's write needs no login.
export function createScheduleRouter(scheduler, source, { read = defaultEnvironment, write = defaultEnvironment } = {}) {
  const router = express.Router();

  router.post(
    "/api/schedules",
    write,
    route(async (req, res) => {
      requireJson(req);
      const { id: environmentId, orgId } = req.environment;
      const schedule = await scheduler.create({ ...parseCreate(req.body), owner: req.username ?? null, environmentId, orgId });
      res.status(201).location(`/api/schedules/${schedule.id}`).json(schedule);
    })
  );

  router.get("/api/schedules", read, route(async (req, res) => {
    res.json(await scheduler.list(req.environment.id));
  }));

  router.get(
    "/api/schedules/:id",
    read,
    route(async (req, res) => {
      res.json(await scheduler.get(parseId(req), req.environment.id));
    })
  );

  router.get(
    "/api/schedules/:id/history",
    read,
    route(async (req, res) => {
      const id = parseId(req);
      await scheduler.get(id, req.environment.id); // 404 for an unknown schedule
      res.json(await listHistoryForSchedule(id, source));
    })
  );

  router.patch(
    "/api/schedules/:id",
    write,
    route(async (req, res) => {
      requireJson(req);
      const id = parseId(req);
      const keys = Object.keys(req.body ?? {});
      if (keys.length !== 1 || typeof req.body.enabled !== "boolean") {
        throw new ScheduleError(400, "Body must be { \"enabled\": true } or { \"enabled\": false }");
      }
      res.json(await scheduler.setEnabled(id, req.body.enabled, req.environment.id));
    })
  );

  router.delete(
    "/api/schedules/:id",
    write,
    route(async (req, res) => {
      await scheduler.remove(parseId(req), req.environment.id);
      res.status(204).end();
    })
  );

  return router;
}
