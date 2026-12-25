import "dotenv/config";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { CancelJobs, GetJobs, SubmitJobs } from "@zowe/zos-jobs-for-zowe-sdk";
import { apiKeyAuth, createApiKeyStore } from "./lib/api-keys.js";
import { currentUser, login, logout, me } from "./lib/auth.js";
import { createAiRouter } from "./routes/ai-routes.js";
import { createChainRouter } from "./routes/chain-routes.js";
import { getSubmittedJcl, listUnfinishedJobs, onJobFinished, recordStatus, recordSubmitted, setMemberRole } from "./lib/db.js";
import { createHistoryRouter } from "./routes/history-routes.js";
import { createCallbackSender, createCallbackStore, encryptCallbackUrl, parseCallbackUrl } from "./lib/job-callbacks.js";
import { JOB_STATEMENT_ERROR, jobNameOf } from "./lib/jcl.js";
import { createJobWatcher } from "./lib/job-watcher.js";
import { createChainRunner } from "./lib/jobChains.js";
import { handleError } from "./lib/error-handler.js";
import { createEnvironmentScope, scopeOf } from "./lib/environment-scope.js";
import { createEnvironmentStore, ensureDefaultEnvironment, startHealthChecks } from "./lib/environments.js";
import { createEnvironmentStreams, POLL_MS } from "./lib/job-stream.js";
import { EXPLAIN_DD_NAMES } from "./lib/explain.js";
import { createLlm } from "./lib/llm.js";
import {
  buildSession, HISTORY_SOURCE, listDatasetMembers, listDatasets, readDatasetMember, readSpoolContent,
  toApiFile, toApiJob, validateDatasetPath,
} from "./lib/mainframe.js";
import { chainEvent, createNotifier, isFailedJob, jobFailedEvent, scheduleFailedEvent } from "./lib/notification-events.js";
import { createKeyRouter } from "./routes/key-routes.js";
import { createNotificationTargetStore } from "./lib/notification-targets.js";
import { createNotificationRouter } from "./routes/notification-routes.js";
import { createOrgRouter } from "./routes/org-routes.js";
import { createScheduleRouter } from "./routes/schedule-routes.js";
import { createUserRouter } from "./routes/user-routes.js";
import { createScheduler } from "./lib/scheduler.js";

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
// CI/CD callers send an API key instead of a session cookie (SPOOL-52, docs/auth.md).
const apiKeys = createApiKeyStore();
app.use(apiKeyAuth(apiKeys));

// Every job, schedule, chain and history route works in one environment, and
// only sees and runs things there (SPOOL-40, FR-20; lib/environment-scope.js).
// Routes that change things need an operator (or admin) of that environment's
// organization (SPOOL-39, FR-19). Reads need no login for the default
// organization's environment, as before organizations existed (NFR-01).
const environments = createEnvironmentStore();
const scope = createEnvironmentScope({ store: environments, currentUser });
const read = scope();
const write = scope("operator");
const { handleStream, publishJob } = createEnvironmentStreams();

app.use(createHistoryRouter(HISTORY_SOURCE, { read, write }));

app.post("/api/login", login);
app.post("/api/logout", logout);
app.get("/api/me", me);

const PORT = process.env.PORT || 4000;

// Matches a bare JES ID (JOB00015) or a full API ID (HELLO-JOB00015).
const JOB_REF = /^(?:([A-Z@#$][A-Z0-9@#$]{0,7})-)?([A-Z0-9]{1,8})$/;
const VALID_OWNER = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
// environmentId is read by the environment scope, not here.
const LIST_FILTERS = new Set(["owner", "name", "status", "environmentId"]);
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

function toHttpError(err, resource = "Job") {
  if (err instanceof HttpError) return err;

  const zosmfStatus = Number(err.errorCode);
  const zosmf = parseZosmfError(err);

  if (zosmfStatus === 401) {
    return new HttpError(401, "Mainframe authentication failed: check this environment's mainframe user and password.");
  }
  // z/OSMF reports an unknown job as HTTP 400, category 6, reason 10.
  if (zosmfStatus === 404 || (resource === "Job" && zosmf?.category === 6 && zosmf?.reason === 10)) {
    return new HttpError(404, `${resource} not found`);
  }
  if (resource !== "Job" && zosmfStatus === 403) return new HttpError(403, "Mainframe access denied");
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

function sendError(res, err, resource) {
  const httpError = toHttpError(err, resource);
  if (httpError.status >= 500) console.error(err.message);
  res.status(httpError.status).json({ error: httpError.message });
}

// Express 4 does not catch rejected async handlers, so every Zowe call runs through this.
const route = (handler, resource) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    sendError(res, err, resource);
  }
};

// The one submit path: POST /api/jobs, the scheduler and job chains all call this.
// owner is the Spoolify user the job is for: the logged-in user, or the user who
// created the schedule or chain. environmentId is where it runs and orgId that
// environment's organization: the request's, or the schedule's or chain's own.
// tags (scheduleId, or chainId and chainStep) say what submitted the job, and
// callback is where to send its result; see recordSubmitted.
async function submitJcl(jcl, { owner, environmentId, ...tags }) {
  if (!jobNameOf(jcl)) throw new HttpError(400, JOB_STATEMENT_ERROR);

  const job = await SubmitJobs.submitJcl(await buildSession(environmentId), jcl);
  // Every job runs under the environment's shared mainframe account, so the owner
  // is the Spoolify user, never a value from the request body.
  const apiJob = toApiJob({ ...job, owner }, environmentId);
  publishJob(apiJob);
  await recordSubmitted(apiJob, jcl, HISTORY_SOURCE, { ...tags, environmentId });
  return apiJob;
}

// Mainframe errors reach schedules and chains as the same HttpError a request would get.
const asHttpError = (err) => {
  throw toHttpError(err);
};

// Notifications (SPOOL-45): a job, chain or schedule that fails is sent to the
// organization's saved targets (lib/notification-events.js). Sending never waits
// on the endpoint and never blocks a status update.
const notify = createNotifier();
onJobFinished(({ job, orgId, owner }) => {
  if (isFailedJob(job)) notify(orgId, jobFailedEvent(job, owner));
});

// Job callbacks (SPOOL-53): sent once the job's final status is saved.
const sendCallbacks = createCallbackSender(createCallbackStore(HISTORY_SOURCE));
onJobFinished(sendCallbacks);

// Each look at a job also brings its history row up to date, as GET /api/jobs/:id does.
async function lookUpJob(id, environmentId) {
  const job = toApiJob(await findJob(await buildSession(environmentId), id).catch(asHttpError), environmentId);
  await recordStatus(job, HISTORY_SOURCE);
  return job;
}

// Sees jobs end when no browser is watching, so their callbacks and notifications
// go out on time.
const jobWatcher = createJobWatcher({
  listUnfinished: (since) => listUnfinishedJobs(HISTORY_SOURCE, since),
  look: lookUpJob,
});

const scheduler = createScheduler({
  source: HISTORY_SOURCE,
  onFailed: (schedule, orgId) => notify(orgId, scheduleFailedEvent(schedule)),
  // Fired schedules fail the same way a manual submit does, with the same message.
  submit: (jcl, options) => submitJcl(jcl, options).catch(asHttpError),
});
// Creating, pausing and deleting schedules needs an operator, like submitting a job.
app.use(createScheduleRouter(scheduler, HISTORY_SOURCE, { read, write }));

const chains = createChainRunner({
  source: HISTORY_SOURCE,
  onFinished: (chain, orgId) => notify(orgId, chainEvent(chain)),
  submit: (step, options) => submitJcl(step.jcl, options).catch(asHttpError),
  getJob: lookUpJob,
  // Matches the live job stream's poll interval.
  pollMs: POLL_MS,
});
// Starting and canceling a chain needs an operator, like submitting a job.
app.use(createChainRouter(chains, { read, write }));

// Checked and encrypted before the job is submitted, so a bad URL never runs a job.
function readCallback(value, environmentId) {
  try {
    const url = parseCallbackUrl(value);
    return url && encryptCallbackUrl(environmentId, url);
  } catch (err) {
    throw new HttpError(err.status ?? 500, err.message);
  }
}

app.post(
  "/api/jobs",
  write,
  route(async (req, res) => {
    if (!req.is("application/json")) {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const { id: environmentId, orgId } = req.environment;
    const callback = readCallback(req.body.callbackUrl, environmentId);
    const apiJob = await submitJcl(req.body.jcl, { owner: req.username, environmentId, orgId, callback });
    res.status(201).location(`/api/jobs/${apiJob.id}`).json(apiJob);
  })
);

app.get(
  "/api/jobs",
  read,
  route(async (req, res) => {
    const { owner, name, status } = parseListFilters(req.query);

    // z/OSMF treats * as a wildcard, but this filter is an exact match.
    if (owner !== undefined && !VALID_OWNER.test(owner)) {
      res.json([]);
      return;
    }

    // Without an owner, z/OSMF returns the environment's mainframe user's jobs.
    const environmentId = req.environment.id;
    const found = await GetJobs.getJobsByParameters(await buildSession(environmentId), owner ? { owner } : {});
    const jobs = found.map((job) => toApiJob(job, environmentId));
    // The mainframe cannot notify us when a job ends, so any fresh look at a job updates history.
    await recordStatus(jobs, HISTORY_SOURCE);
    res.json(jobs.filter((job) => (!name || job.name.includes(name)) && (!status || job.status === status)));
  })
);

app.get(
  "/api/jobs/:id",
  read,
  route(async (req, res) => {
    const environmentId = req.environment.id;
    const job = toApiJob(await findJob(await buildSession(environmentId), req.params.id), environmentId);
    await recordStatus(job, HISTORY_SOURCE);
    res.json(job);
  })
);

app.get(
  "/api/jobs/:id/files",
  read,
  route(async (req, res) => {
    const session = await buildSession(req.environment.id);
    const job = await findJob(session, req.params.id);
    await recordStatus(toApiJob(job, req.environment.id), HISTORY_SOURCE);
    if (job.status !== "OUTPUT") {
      res.json([]);
    } else {
      const files = await GetJobs.getSpoolFiles(session, job.jobname, job.jobid);
      res.json(files.map(toApiFile));
    }
  })
);

app.get(
  "/api/jobs/:id/files/:fileId",
  read,
  route(async (req, res) => {
    const session = await buildSession(req.environment.id);
    const job = await findJob(session, req.params.id);
    if (job.status !== "OUTPUT") throw new HttpError(404, "Spool file not found");

    const files = await GetJobs.getSpoolFiles(session, job.jobname, job.jobid);
    const file = files.find(({ id }) => String(id) === req.params.fileId);
    if (!file) throw new HttpError(404, "Spool file not found");

    const content = await readSpoolContent(session, file);
    res.json({ ...toApiFile(file), content });
  })
);

app.get(
  "/api/datasets",
  write,
  route(async (req, res) => {
    res.json(await listDatasets(await buildSession(req.environment.id)));
  }, "Dataset listing")
);

app.get(
  "/api/datasets/:name/members",
  write,
  validateDatasetPath,
  route(async (req, res) => {
    res.json(await listDatasetMembers(await buildSession(req.environment.id), req.params.name));
  }, "Dataset")
);

app.get(
  "/api/datasets/:name/members/:member",
  write,
  validateDatasetPath,
  route(async (req, res) => {
    const { name, member } = req.params;
    const content = await readDatasetMember(await buildSession(req.environment.id), name, member);
    res.json({ name, member, content });
  }, "Dataset member")
);

app.delete(
  "/api/jobs/:id",
  write,
  route(async (req, res) => {
    const session = await buildSession(req.environment.id);
    const job = await findJob(session, req.params.id);
    if (job.status === "OUTPUT") throw new HttpError(409, "Job has already finished");

    await CancelJobs.cancelJob(session, job.jobname, job.jobid);
    res.status(204).end();
  })
);

// Organizations and environments (SPOOL-38).
app.use(createOrgRouter(environments, { currentUser }));
app.use(createUserRouter({ setRole: setMemberRole, currentUser }));
app.use(createKeyRouter(apiKeys, { currentUser }));
// AI assist: off until LLM_API_KEY is set in server/.env and an organization's admin
// turns it on (docs/ai-assist.md).
// Explaining a job or suggesting a fix needs an operator, like the other job actions.
app.use(
  createAiRouter(createLlm(), {
    read,
    write,
    aiEnabled: async (orgId) => (await environments.getOrganization(orgId)).aiEnabled,
    // Only the spool files the AI uses are read (lib/explain.js). The JCL is the
    // one recorded when Spoolify submitted the job.
    async loadJob(req) {
      const environmentId = req.environment.id;
      const session = await buildSession(environmentId);
      const found = await findJob(session, req.params.id).catch(asHttpError);
      const job = toApiJob(found, environmentId);
      const jcl = await getSubmittedJcl(job.id, HISTORY_SOURCE, scopeOf(req));
      if (job.status !== "OUTPUT") return { job, files: [], jcl };

      const spool = await GetJobs.getSpoolFiles(session, found.jobname, found.jobid).catch(asHttpError);
      const wanted = spool.filter((file) => EXPLAIN_DD_NAMES.includes(file.ddname));
      const files = await Promise.all(
        wanted.map(async (file) => ({
          ddName: file.ddname,
          content: await GetJobs.getSpoolContent(session, file).catch(asHttpError),
        }))
      );
      return { job, files, jcl };
    },
  })
);

// Notification targets (SPOOL-42).
app.use(createNotificationRouter(createNotificationTargetStore(), { currentUser }));

app.get("/api/stream", read, handleStream);

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.use(handleError);

app.listen(PORT, async () => {
  await scheduler.start();
  await chains.start();
  jobWatcher.start();
  sendCallbacks();
  // Printed last: the line means startup is over, including chains.start() marking
  // chains a previous process left running as failed (SPOOL-76).
  console.log(`Spoolify server listening on port ${PORT}`);
  ensureDefaultEnvironment(environments)
    .catch((err) => console.error(`Could not create the default environment: ${err.message}`))
    .finally(() => startHealthChecks(environments));
});
