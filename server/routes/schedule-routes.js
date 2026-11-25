import express from "express";
import { listHistoryForSchedule } from "../lib/db.js";
import { cronError, ScheduleError } from "../lib/scheduler.js";

// Same JOB statement rule as the mock's POST /api/jobs; its job name is the default schedule name.
const JOB_STATEMENT = /^\/\/([A-Z@#$][A-Z0-9@#$]{0,7})[ \t]+JOB(?:[ \t,]|$)/im;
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
  const jobStatement = typeof jcl === "string" ? JOB_STATEMENT.exec(jcl) : null;
  if (!jobStatement) throw new ScheduleError(400, "jcl must be a string containing a valid JOB statement");
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 100)) {
    throw new ScheduleError(400, "name must be a nonempty string of at most 100 characters");
  }
  if ((cron === undefined) === (runAt === undefined)) {
    throw new ScheduleError(400, "Provide exactly one of cron (repeats) or runAt (fires once)");
  }

  const schedule = { name: name?.trim() || jobStatement[1].toUpperCase(), jcl };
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

const route = (handler) => (req, res) => {
  try {
    handler(req, res);
  } catch (err) {
    if (!(err instanceof ScheduleError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
};

function requireJson(req) {
  if (!req.is("application/json")) throw new ScheduleError(415, "Content-Type must be application/json");
}

// Mounted by both servers; each passes its own scheduler (see scheduler.js).
// requireAuth gates the routes that change things and sets req.username, the
// schedule's owner. The mock has no login, so it passes none.
export function createScheduleRouter(scheduler, source, requireAuth = (req, res, next) => next()) {
  const router = express.Router();

  router.post(
    "/api/schedules",
    requireAuth,
    route((req, res) => {
      requireJson(req);
      const schedule = scheduler.create({ ...parseCreate(req.body), owner: req.username ?? null });
      res.status(201).location(`/api/schedules/${schedule.id}`).json(schedule);
    })
  );

  router.get("/api/schedules", (req, res) => {
    res.json(scheduler.list());
  });

  router.get(
    "/api/schedules/:id",
    route((req, res) => {
      res.json(scheduler.get(parseId(req)));
    })
  );

  router.get(
    "/api/schedules/:id/history",
    route((req, res) => {
      const id = parseId(req);
      scheduler.get(id); // 404 for an unknown schedule
      res.json(listHistoryForSchedule(id, source));
    })
  );

  router.patch(
    "/api/schedules/:id",
    requireAuth,
    route((req, res) => {
      requireJson(req);
      const id = parseId(req);
      const keys = Object.keys(req.body ?? {});
      if (keys.length !== 1 || typeof req.body.enabled !== "boolean") {
        throw new ScheduleError(400, "Body must be { \"enabled\": true } or { \"enabled\": false }");
      }
      res.json(scheduler.setEnabled(id, req.body.enabled));
    })
  );

  router.delete(
    "/api/schedules/:id",
    requireAuth,
    route((req, res) => {
      scheduler.remove(parseId(req));
      res.status(204).end();
    })
  );

  return router;
}
