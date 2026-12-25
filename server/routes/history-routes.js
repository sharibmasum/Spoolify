import express from "express";
import { deleteHistory, getHistory, listHistory } from "../lib/db.js";
import { defaultEnvironment } from "../lib/environment-scope.js";
import { asyncHandler } from "../lib/error-handler.js";

// GET /api/history uses the same filters as GET /api/jobs, plus a date range and
// archived (true lists only rows the retention policy archived).
// environmentId is read by the environment scope, not here.
const HISTORY_FILTERS = new Set(["owner", "name", "status", "from", "to", "archived", "environmentId"]);
const JOB_STATUSES = ["INPUT", "ACTIVE", "OUTPUT"];
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
// Capped at 15 digits so Number() stays exact.
const HISTORY_ID = /^[1-9]\d{0,14}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const badRequest = (res, error) => res.status(400).json({ error });
const notFound = (res) => res.status(404).json({ error: "History entry not found" });

// Date.parse rolls 2026-02-30 over to March, so the calendar date is checked separately.
function isRealDate(day) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day);
}

// Returns a UTC ISO timestamp, or null if the value is not a valid date.
// A date-only value means the start of that UTC day; with endOfRange it means
// the start of the next day, so `to=2026-11-14` includes all of the 14th.
function parseDateBound(value, endOfRange) {
  const day = DATE_ONLY.test(value) ? value : DATE_TIME.exec(value)?.[1];
  if (!day || !isRealDate(day)) return null;

  const ms = Date.parse(DATE_ONLY.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(ms)) return null;
  if (!endOfRange) return new Date(ms).toISOString();
  // `to` is inclusive: a full timestamp includes that exact millisecond.
  return new Date(ms + (DATE_ONLY.test(value) ? DAY_MS : 1)).toISOString();
}

function parseHistoryFilters(query) {
  for (const [key, value] of Object.entries(query)) {
    if (!HISTORY_FILTERS.has(key) || typeof value !== "string") {
      return { error: "Invalid query parameters" };
    }
  }

  const status = query.status?.toUpperCase();
  if (status !== undefined && !JOB_STATUSES.includes(status)) {
    return { error: "Invalid status filter" };
  }

  if (query.archived !== undefined && !["true", "false"].includes(query.archived)) {
    return { error: "Invalid archived filter: use true or false" };
  }

  const filters = {
    owner: query.owner?.toUpperCase(),
    name: query.name?.toUpperCase(),
    status,
    archived: query.archived === "true",
  };
  for (const key of ["from", "to"]) {
    if (query[key] === undefined) continue;
    filters[key] = parseDateBound(query[key], key === "to");
    if (filters[key] === null) {
      return { error: `Invalid ${key} date: use YYYY-MM-DD or an ISO date-time with a time zone` };
    }
  }
  return { filters };
}

// Mounted by both servers. source keeps mock and mainframe history apart
// in the shared database file.
// read and write are the environment scopes from lib/environment-scope.js: every
// route sees only the rows of req.environment (SPOOL-40). write also gates
// deleting a row (the real server needs an operator, SPOOL-39); the mock's
// needs no login.
export function createHistoryRouter(source, { read = defaultEnvironment, write = defaultEnvironment } = {}) {
  const router = express.Router();

  router.get("/api/history", read, asyncHandler(async (req, res) => {
    const { filters, error } = parseHistoryFilters(req.query);
    if (error) return badRequest(res, error);
    res.json(await listHistory(filters, source, req.environment.id));
  }));

  router.get("/api/history/:id", read, asyncHandler(async (req, res) => {
    const entry = HISTORY_ID.test(req.params.id) ? await getHistory(Number(req.params.id), source, req.environment.id) : null;
    if (!entry) return notFound(res);
    res.json(entry);
  }));

  router.delete("/api/history/:id", write, asyncHandler(async (req, res) => {
    if (!HISTORY_ID.test(req.params.id) || !(await deleteHistory(Number(req.params.id), source, req.environment.id))) {
      return notFound(res);
    }
    res.status(204).end();
  }));

  return router;
}
