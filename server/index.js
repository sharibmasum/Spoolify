import "dotenv/config";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { CancelJobs, GetJobs, SubmitJobs } from "@zowe/zos-jobs-for-zowe-sdk";
import { currentUser, login, logout, me, requireRole } from "./lib/auth.js";
import { createChainRouter } from "./routes/chain-routes.js";
import { recordStatus, recordSubmitted, setMemberRole } from "./lib/db.js";
import { createHistoryRouter } from "./routes/history-routes.js";
import { createChainRunner } from "./lib/jobChains.js";
import { createEnvironmentStore, ensureDefaultEnvironment, startHealthChecks } from "./lib/environments.js";
import { handleStream, POLL_MS, publishJob } from "./lib/job-stream.js";
import { buildSession, HISTORY_SOURCE, toApiFile, toApiJob } from "./lib/mainframe.js";
import { createOrgRouter } from "./routes/org-routes.js";
import { createScheduleRouter } from "./routes/schedule-routes.js";
import { createUserRouter } from "./routes/user-routes.js";
import { createScheduler } from "./lib/scheduler.js";

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
// Every route that changes jobs, schedules, chains or history needs an operator
// (or admin) of the user's organization (SPOOL-39, FR-19); reads stay open.
const requireOperator = requireRole("operator");

app.use(createHistoryRouter(HISTORY_SOURCE, { requireWrite: requireOperator }));

app.post("/api/login", login);
app.post("/api/logout", logout);
app.get("/api/me", me);

const PORT = process.env.PORT || 4000;

// Matches a bare JES ID (JOB00015) or a full API ID (HELLO-JOB00015).
const JOB_REF = /^(?:([A-Z@#$][A-Z0-9@#$]{0,7})-)?([A-Z0-9]{1,8})$/;
const JOB_STATEMENT = /^\/\/\S+\s+JOB(\s|$)/m;
const VALID_OWNER = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
const LIST_FILTERS = new Set(["owner", "name", "status"]);
const JOB_STATUSES = ["INPUT", "ACTIVE", "OUTPUT"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const jobNotFound = () => new HttpError(404, "Job not found");

function parseListFilters(query) {
  for (const [key, value] of Object.entries(query)) {
    if (!LIST_FILTERS.has(key) || typeof value !== "string") {
      throw new HttpError(400, "Invalid query parameters");
    }
  }

  const owner = query.owner?.toUpperCase();
  const name = query.name?.toUpperCase();
  const status = query.status?.toUpperCase();
  if (status !== undefined && !JOB_STATUSES.includes(status)) {
    throw new HttpError(400, "Invalid status filter");
  }
  return { owner, name, status };
}

// getStatus needs the job name as well as the ID, so a bare JES ID is looked up first.
async function findJob(session, ref) {
  const match = JOB_REF.exec(ref.toUpperCase());
  if (!match) throw jobNotFound();

  const [, jobName, jobId] = match;
  if (jobName) return GetJobs.getStatus(session, jobName, jobId);

  const [job] = await GetJobs.getJobsByParameters(session, { jobid: jobId, owner: "*" });
  if (!job) throw jobNotFound();
  return job;
}

// z/OSMF puts its JSON error body in causeErrors.
function parseZosmfError(err) {
  try {
    return JSON.parse(err.causeErrors);
  } catch {
    return null;
  }
}

function toHttpError(err) {
  if (err instanceof HttpError) return err;

  const zosmfStatus = Number(err.errorCode);
  const zosmf = parseZosmfError(err);

  if (zosmfStatus === 401) {
    return new HttpError(401, "Mainframe authentication failed: check MAINFRAME_USER and MAINFRAME_PASSWORD.");
  }
  // z/OSMF reports an unknown job as HTTP 400, category 6, reason 10.
  if (zosmfStatus === 404 || (zosmf?.category === 6 && zosmf?.reason === 10)) {
    return jobNotFound();
  }
  if (zosmfStatus === 400) {
    return new HttpError(400, zosmf?.message || "The mainframe rejected the request.");
  }
  if (zosmfStatus) {
    return new HttpError(502, zosmf?.message || `The mainframe returned HTTP ${zosmfStatus}.`);
  }
  if (err.message?.startsWith("Mainframe connection is not configured")) {
    return new HttpError(500, err.message);
  }
  return new HttpError(502, "Could not reach the mainframe.");
}

function sendError(res, err) {
  const httpError = toHttpError(err);
  if (httpError.status >= 500) console.error(err.message);
  res.status(httpError.status).json({ error: httpError.message });
}

// Express 4 does not catch rejected async handlers, so every Zowe call runs through this.
const route = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    sendError(res, err);
  }
};

// The one submit path: POST /api/jobs, the scheduler and job chains all call this.
// owner is the Spoolify user the job is for: the logged-in user, or the user who
// created the schedule or chain. tags (scheduleId, or chainId and chainStep) say
// what submitted the job; see recordSubmitted.
async function submitJcl(jcl, { owner, ...tags }) {
  if (typeof jcl !== "string" || !JOB_STATEMENT.test(jcl)) {
    throw new HttpError(400, "jcl must be a string containing a JOB statement");
  }

  const job = await SubmitJobs.submitJcl(buildSession(), jcl);
  // Every job runs under the shared mainframe account, so the owner is the
  // Spoolify user, never a value from the request body.
  const apiJob = toApiJob({ ...job, owner });
  publishJob(apiJob);
  recordSubmitted(apiJob, jcl, HISTORY_SOURCE, tags);
  return apiJob;
}

// Mainframe errors reach schedules and chains as the same HttpError a request would get.
const asHttpError = (err) => {
  throw toHttpError(err);
};

const scheduler = createScheduler({
  source: HISTORY_SOURCE,
  // Fired schedules fail the same way a manual submit does, with the same message.
  submit: (jcl, options) => submitJcl(jcl, options).catch(asHttpError),
});
// Creating, pausing and deleting schedules needs an operator, like submitting a job.
app.use(createScheduleRouter(scheduler, HISTORY_SOURCE, requireOperator));

const chains = createChainRunner({
  source: HISTORY_SOURCE,
  submit: (step, options) => submitJcl(step.jcl, options).catch(asHttpError),
  // Each look at a chain's job also brings its history row up to date, as GET /api/jobs/:id does.
  getJob: async (id) => {
    const job = toApiJob(await findJob(buildSession(), id).catch(asHttpError));
    recordStatus(job, HISTORY_SOURCE);
    return job;
  },
  // Matches the live job stream's poll interval.
  pollMs: POLL_MS,
});
// Starting and canceling a chain needs an operator, like submitting a job.
app.use(createChainRouter(chains, { requireAuth: requireOperator }));

app.post(
  "/api/jobs",
  requireOperator,
  route(async (req, res) => {
    if (!req.is("application/json")) {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const apiJob = await submitJcl(req.body.jcl, { owner: req.username });
    res.status(201).location(`/api/jobs/${apiJob.id}`).json(apiJob);
  })
);

app.get(
  "/api/jobs",
  route(async (req, res) => {
    const { owner, name, status } = parseListFilters(req.query);

    // z/OSMF treats * as a wildcard, but this filter is an exact match.
    if (owner !== undefined && !VALID_OWNER.test(owner)) {
      res.json([]);
      return;
    }

    // Without an owner, z/OSMF returns the logged-in user's jobs.
    const jobs = (await GetJobs.getJobsByParameters(buildSession(), owner ? { owner } : {})).map(toApiJob);
    res.json(jobs.filter((job) => (!name || job.name.includes(name)) && (!status || job.status === status)));
    // The mainframe cannot notify us when a job ends, so any fresh look at a job updates history.
    recordStatus(jobs, HISTORY_SOURCE);
  })
);

app.get(
  "/api/jobs/:id",
  route(async (req, res) => {
    const job = toApiJob(await findJob(buildSession(), req.params.id));
    res.json(job);
    recordStatus(job, HISTORY_SOURCE);
  })
);

app.get(
  "/api/jobs/:id/files",
  route(async (req, res) => {
    const session = buildSession();
    const job = await findJob(session, req.params.id);
    if (job.status !== "OUTPUT") {
      res.json([]);
    } else {
      const files = await GetJobs.getSpoolFiles(session, job.jobname, job.jobid);
      res.json(files.map(toApiFile));
    }
    recordStatus(toApiJob(job), HISTORY_SOURCE);
  })
);

app.get(
  "/api/jobs/:id/files/:fileId",
  route(async (req, res) => {
    const session = buildSession();
    const job = await findJob(session, req.params.id);
    if (job.status !== "OUTPUT") throw new HttpError(404, "Spool file not found");

    const files = await GetJobs.getSpoolFiles(session, job.jobname, job.jobid);
    const file = files.find(({ id }) => String(id) === req.params.fileId);
    if (!file) throw new HttpError(404, "Spool file not found");

    const content = await GetJobs.getSpoolContent(session, file);
    res.json({ ...toApiFile(file), content });
  })
);

app.delete(
  "/api/jobs/:id",
  requireOperator,
  route(async (req, res) => {
    const session = buildSession();
    const job = await findJob(session, req.params.id);
    if (job.status === "OUTPUT") throw new HttpError(409, "Job has already finished");

    await CancelJobs.cancelJob(session, job.jobname, job.jobid);
    res.status(204).end();
  })
);

// Organizations and environments (SPOOL-38). Job, schedule and chain routes still
// use the one mainframe in server/.env until environment routing (CC-06) lands.
const environments = createEnvironmentStore();
app.use(createOrgRouter(environments, { currentUser }));
app.use(createUserRouter({ setRole: setMemberRole, currentUser }));

app.get("/api/stream", handleStream);

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// Reports body-parser failures (bad JSON, oversized body) as JSON instead of an HTML page.
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.status ? err.message : "Internal server error" });
});

app.listen(PORT, () => {
  console.log(`Spoolify server listening on port ${PORT}`);
  scheduler.start();
  chains.start();
  ensureDefaultEnvironment(environments)
    .catch((err) => console.error(`Could not create the default environment: ${err.message}`))
    .finally(() => startHealthChecks(environments));
});
