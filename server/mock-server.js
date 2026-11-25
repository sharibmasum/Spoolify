import express from "express";
import cookieParser from "cookie-parser";
import { randomUUID } from "node:crypto";
import { mockJobs } from "../web/src/lib/mockJobs.js";
import { createChainRouter } from "./routes/chain-routes.js";
import { recordStatus, recordSubmitted } from "./lib/db.js";
import { createHistoryRouter } from "./routes/history-routes.js";
import { createChainRunner } from "./lib/jobChains.js";
import { createScheduleRouter } from "./routes/schedule-routes.js";
import { createScheduler } from "./lib/scheduler.js";
import { SESSION_COOKIE, normalizeUsername } from "./lib/auth.js";

const HISTORY_SOURCE = "mock";

const app = express();
const port = process.env.MOCK_PORT || 4000;

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.use(createHistoryRouter(HISTORY_SOURCE));

// The mock has no real user database, so login accepts any username in the
// valid format with any non-empty password (no bcrypt/db round-trip) — just
// enough so the Login UI and session cookie work the same way they do
// against the real server, without needing `npm run seed-user` first.
const mockSessions = new Map(); // token -> username

app.post("/api/login", (req, res) => {
  const { username, password } = req.body ?? {};
  const name = normalizeUsername(username);
  if (!name || typeof password !== "string" || password.length === 0) {
    return res.status(401).json({ error: "Invalid username or password" });
  }

  const token = randomUUID();
  mockSessions.set(token, name);
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/" });
  res.json({ username: name });
});

app.post("/api/logout", (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) mockSessions.delete(token);
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "lax", path: "/" });
  res.status(204).end();
});

app.get("/api/me", (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE];
  const username = token ? mockSessions.get(token) : undefined;
  if (!username) return res.status(401).json({ error: "Not logged in" });
  res.json({ username });
});

// Copy seed data so this server can change it independently.
const jobs = new Map(mockJobs.map((job) => [job.id, { ...job }]));
const clients = new Set();
const timers = new Map();
const results = new Map();
const submittedJcl = new Map();

const validName = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/i;
const allowedResults = new Set([
  "CC 0000",
  "CC 0008",
  "JCL ERROR",
  "ABEND S0C7",
]);

let nextJobNumber =
  Math.max(...mockJobs.map((job) => Number(job.jobId.slice(3)))) + 1;

function broadcast(data, event) {
  const message =
    (event ? `event: ${event}\n` : "") +
    `data: ${JSON.stringify(data)}\n\n`;

  for (const client of clients) {
    client.write(message);
  }
}

function schedule(job) {
  if (job.status === "OUTPUT") return;

  const timer = setTimeout(() => {
    timers.delete(job.id);

    job.status = job.status === "INPUT" ? "ACTIVE" : "OUTPUT";

    if (job.status === "OUTPUT") {
      job.returnCode = results.get(job.id) || "CC 0000";
    }

    broadcast(job);
    recordStatus(job, HISTORY_SOURCE);
    schedule(job);
  }, 3000);

  timers.set(job.id, timer);
}

function findJob(req, res, next) {
  const job = jobs.get(req.params.id);

  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  req.job = job;
  next();
}

function spoolFiles(job) {
  if (job.status !== "OUTPUT") return [];

  const jcl =
    submittedJcl.get(job.id) ||
    `//${job.name} JOB (ACCT),'MOCK JOB'\n//STEP1 EXEC PGM=IEFBR14`;

  let diagnostic = "IEF142I STEP1 - STEP WAS EXECUTED - COND CODE 0000";

  if (job.returnCode === "JCL ERROR") {
    diagnostic = "IEFC452I JOB NOT RUN - JCL ERROR\nIEFC605I INVALID JCL";
  } else if (job.returnCode.startsWith("ABEND")) {
    diagnostic = `IEF450I STEP1 - ${job.returnCode}\nSIMULATED PROGRAM FAILURE`;
  } else if (job.returnCode === "CANCELED") {
    diagnostic = "IEF452I JOB CANCELED";
  } else {
    diagnostic = `IEF142I STEP1 - STEP WAS EXECUTED - ${job.returnCode}`;
  }

  return [
    {
      id: "1",
      ddName: "JESMSGLG",
      stepName: "JES2",
      procStep: null,
      content:
        `$HASP373 ${job.name} STARTED\n` +
        `$HASP395 ${job.name} ENDED - ${job.returnCode}\n`,
    },
    {
      id: "2",
      ddName: "JESJCL",
      stepName: "JES2",
      procStep: null,
      content: `${jcl}\n`,
    },
    {
      id: "3",
      ddName: "JESYSMSG",
      stepName: "JES2",
      procStep: null,
      content: `${diagnostic}\n`,
    },
  ];
}

app.get("/api/stream", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  res.flushHeaders();
  res.write(": connected\n\n");

  if (req.query.mockStreamStopped === "true") {
    res.write(
      `event: stream-stopped\ndata: ${JSON.stringify({
        error: "Mainframe login failed. Live updates are stopped until the server restarts.",
      })}\n\n`,
    );
  } else {
    clients.add(res);
  }

  const heartbeat = setInterval(() => {
    res.write(": heartbeat\n\n");
  }, 15000);

  req.on("close", () => {
    clients.delete(res);
    clearInterval(heartbeat);
  });
});

class SubmitError extends Error {}

// The one submit path: POST /api/jobs, the scheduler and job chains all call this.
// tags say what submitted the job; see recordSubmitted.
// Throws SubmitError (a 400) for bad input.
function submitJcl({ jcl, owner = "SHARIB", mockResult = "CC 0000" }, tags = {}) {
  if (typeof jcl !== "string" || !jcl.trim()) {
    throw new SubmitError("jcl must be a nonempty string");
  }

  const jobStatement =
    /^\/\/([A-Z@#$][A-Z0-9@#$]{0,7})[ \t]+JOB(?:[ \t,]|$)/im.exec(jcl);

  if (!jobStatement) {
    throw new SubmitError("jcl must contain a valid JOB statement");
  }

  if (typeof owner !== "string" || !validName.test(owner)) {
    throw new SubmitError("Invalid owner name");
  }

  if (!allowedResults.has(mockResult)) {
    throw new SubmitError("Invalid mockResult");
  }

  const name = jobStatement[1].toUpperCase();
  const jobId = `JOB${String(nextJobNumber++).padStart(5, "0")}`;
  const job = {
    id: `${name}-${jobId}`,
    jobId,
    name,
    owner: owner.toUpperCase(),
    status: "INPUT",
    returnCode: null,
  };

  jobs.set(job.id, job);
  results.set(job.id, mockResult);
  submittedJcl.set(job.id, jcl);

  broadcast(job);
  schedule(job);
  recordSubmitted(job, jcl, HISTORY_SOURCE, tags);
  return job;
}

const scheduler = createScheduler({
  source: HISTORY_SOURCE,
  // The mock has no login, so scheduled jobs get the same default owner as a manual submit.
  submit: async (jcl, { scheduleId }) => submitJcl({ jcl }, { scheduleId }),
});
app.use(createScheduleRouter(scheduler, HISTORY_SOURCE));

const chains = createChainRunner({
  source: HISTORY_SOURCE,
  // Like scheduled jobs, chain steps get the default owner. step.mockResult
  // picks how the step ends, so a chain that stops partway can be tried out.
  submit: async ({ jcl, mockResult }, { chainId, chainStep }) => submitJcl({ jcl, mockResult }, { chainId, chainStep }),
  getJob: async (id) => {
    const job = jobs.get(id);
    if (!job) throw Object.assign(new Error("Job not found"), { status: 404 });
    return { ...job };
  },
  // Mock jobs change status every 3 seconds.
  pollMs: 1000,
});
app.use(
  createChainRouter(chains, {
    stepFields: { mockResult: (value) => (allowedResults.has(value) ? null : "Invalid mockResult") },
  })
);

app.post("/api/jobs", (req, res) => {
  if (!req.is("application/json")) {
    return res.status(415).json({
      error: "Content-Type must be application/json",
    });
  }

  let job;
  try {
    job = submitJcl(req.body);
  } catch (error) {
    if (!(error instanceof SubmitError)) throw error;
    return res.status(400).json({ error: error.message });
  }

  res.location(`/api/jobs/${job.id}`).status(201).json(job);
});

app.get("/api/jobs", (req, res) => {
  const allowed = new Set(["owner", "name", "status"]);

  for (const [key, value] of Object.entries(req.query)) {
    if (!allowed.has(key) || typeof value !== "string") {
      return res.status(400).json({ error: "Invalid query parameters" });
    }
  }

  const owner = req.query.owner?.toUpperCase();
  const name = req.query.name?.toUpperCase();
  const status = req.query.status?.toUpperCase();

  if (status !== undefined && !["INPUT", "ACTIVE", "OUTPUT"].includes(status)) {
    return res.status(400).json({ error: "Invalid status filter" });
  }

  const matchingJobs = [...jobs.values()].filter(
    (job) =>
      (owner === undefined || job.owner === owner) &&
      (name === undefined || job.name.includes(name)) &&
      (status === undefined || job.status === status),
  );

  res.json(matchingJobs);
});

app.get("/api/jobs/:id", findJob, (req, res) => {
  res.json(req.job);
});

app.get("/api/jobs/:id/files", findJob, (req, res) => {
  const files = spoolFiles(req.job).map(({ content, ...metadata }) => metadata);
  res.json(files);
});

app.get("/api/jobs/:id/files/:fileId", findJob, (req, res) => {
  const file = spoolFiles(req.job).find(
    (entry) => entry.id === req.params.fileId,
  );

  if (!file) {
    return res.status(404).json({ error: "Spool file not found" });
  }

  res.json(file);
});

app.delete("/api/jobs/:id", findJob, (req, res) => {
  const { job } = req;

  if (job.status === "OUTPUT") {
    return res.status(409).json({ error: "Job has already finished" });
  }

  clearTimeout(timers.get(job.id));
  timers.delete(job.id);
  job.status = "OUTPUT";
  job.returnCode = "CANCELED";

  broadcast(job);
  res.status(204).end();
  recordStatus(job, HISTORY_SOURCE);
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body exceeds 1 MiB" });
  }

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  console.error(error);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(port, () => {
  console.log(`Mock server running at http://localhost:${port}`);

  for (const job of jobs.values()) {
    schedule(job);
  }
  scheduler.start();
  chains.start();
});