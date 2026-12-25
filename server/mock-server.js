import express from "express";
import cookieParser from "cookie-parser";
import { randomBytes, randomUUID } from "node:crypto";
import { mockJobs } from "../web/src/lib/mockJobs.js";
import { createAiRouter } from "./routes/ai-routes.js";
import { createChainRouter } from "./routes/chain-routes.js";
import { DEFAULT_ENVIRONMENT_ID, DEFAULT_ORG_ID, recordStatus, recordSubmitted } from "./lib/db.js";
import { asyncHandler, handleError } from "./lib/error-handler.js";
import { createEnvironmentScope } from "./lib/environment-scope.js";
import { EnvironmentError } from "./lib/environments.js";
import { createHistoryRouter } from "./routes/history-routes.js";
import { createCallbackSender, parseCallbackUrl } from "./lib/job-callbacks.js";
import { createChainRunner } from "./lib/jobChains.js";
import { JOB_STATEMENT_ERROR, jobNameOf } from "./lib/jcl.js";
import { createLlm } from "./lib/llm.js";
import { newTargetId, targetHint } from "./lib/notification-targets.js";
import { createKeyRouter } from "./routes/key-routes.js";
import { createNotificationRouter } from "./routes/notification-routes.js";
import { createOrgRouter } from "./routes/org-routes.js";
import { createScheduleRouter } from "./routes/schedule-routes.js";
import { createUserRouter } from "./routes/user-routes.js";
import { createScheduler } from "./lib/scheduler.js";
import { SESSION_COOKIE, normalizeUsername } from "./lib/auth.js";
import { apiKeyAuth, newApiKey, toApiKey } from "./lib/api-keys.js";
import { validateDatasetPath } from "./lib/mainframe.js";

const HISTORY_SOURCE = "mock";

const app = express();
const port = process.env.MOCK_PORT || 4000;

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// API keys (SPOOL-52), kept in memory with the same rules and shapes as the real server.
const mockKeys = [];
const mockKeyStore = {
  createKey({ orgId, name, role, createdBy }) {
    const { id, key, prefix, hash } = newApiKey();
    const row = {
      id,
      org_id: orgId,
      name,
      role,
      prefix,
      hash,
      created_by: createdBy,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    };
    mockKeys.push(row);
    return { ...toApiKey(row), key };
  },
  listKeys: (orgId) => mockKeys.filter((row) => row.org_id === orgId).map(toApiKey),
  revokeKey(id, orgId) {
    const row = mockKeys.find((entry) => entry.id === id && entry.org_id === orgId);
    if (row) row.revoked_at ??= new Date().toISOString();
    return row !== undefined;
  },
  useKey(hash) {
    const row = mockKeys.find((entry) => entry.hash === hash && entry.revoked_at === null);
    if (row) row.last_used_at = new Date().toISOString();
    return row ?? null;
  },
};
app.use(apiKeyAuth(mockKeyStore));

// The mock has no real user database, so login accepts any username in the
// valid format with any non-empty password (no bcrypt/db round-trip) — just
// enough so the Login UI and session cookie work the same way they do
// against the real server, without needing `npm run seed-user` first.
const mockSessions = new Map(); // token -> username
// Roles in the default organization (SPOOL-39). A user joins as an admin the first
// time they log in, so every mock feature works without setup.
// PATCH /api/users/:username changes these; the mock's job, schedule, chain and
// history routes stay open to everyone, as they were before roles.
const mockRoles = new Map(); // username -> role

function mockUser(req) {
  if (req.apiKeyUser) return req.apiKeyUser;
  const token = req.cookies?.[SESSION_COOKIE];
  const username = token ? mockSessions.get(token) : undefined;
  if (!username) return null;
  const role = mockRoles.get(username);
  return { username, orgId: DEFAULT_ORG_ID, platformAdmin: true, role, roles: { [DEFAULT_ORG_ID]: role } };
}

app.post("/api/login", (req, res) => {
  const { username, password } = req.body ?? {};
  const name = normalizeUsername(username);
  if (!name || typeof password !== "string" || password.length === 0) {
    return res.status(401).json({ error: "Invalid username or password" });
  }

  const token = randomUUID();
  mockSessions.set(token, name);
  if (!mockRoles.has(name)) mockRoles.set(name, "admin");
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
  const user = mockUser(req);
  if (!user) return res.status(401).json({ error: "Not logged in" });
  res.json({ username: user.username, orgId: user.orgId, role: user.role });
});

app.use(
  createUserRouter({
    currentUser: mockUser,
    setRole(orgId, username, role) {
      if (orgId !== DEFAULT_ORG_ID || !mockRoles.has(username)) return "not_member";
      const admins = [...mockRoles.values()].filter((r) => r === "admin").length;
      if (mockRoles.get(username) === "admin" && role !== "admin" && admins === 1) return "last_admin";
      mockRoles.set(username, role);
      return "ok";
    },
  })
);

app.use(createKeyRouter(mockKeyStore, { currentUser: mockUser }));

// Organizations and environments (SPOOL-38), kept in memory like the mock's jobs.
// Every mock login is a platform admin in the default organization, which starts
// with one environment, as a migrated real install does. Environments are always
// healthy and their credentials are checked for shape, then dropped.
const startedAt = new Date().toISOString();
// AI assist starts on in the mock's default organization, for demos: its answers are
// canned and nothing leaves the machine. New ones start with it off, as on the real server.
const mockOrgs = new Map([[DEFAULT_ORG_ID, { id: DEFAULT_ORG_ID, name: "Default", createdAt: startedAt, aiEnabled: true }]]);
const mockEnvironments = [
  {
    id: DEFAULT_ENVIRONMENT_ID,
    orgId: DEFAULT_ORG_ID,
    name: "default",
    zosmfBaseUrl: "https://zosmf.mock.invalid",
    status: "healthy",
    lastCheckedAt: startedAt,
  },
];
const mockId = (prefix) => `${prefix}_${randomBytes(4).toString("hex")}`;

const mockEnvironmentStore = {
  createOrganization(name) {
    const org = { id: mockId("org"), name, createdAt: new Date().toISOString(), aiEnabled: false };
    mockOrgs.set(org.id, org);
    return org;
  },
  getOrganization: (id) => mockOrgs.get(id) ?? null,
  listOrganizations: () => [...mockOrgs.values()],
  setAiEnabled(id, aiEnabled) {
    const org = { ...mockOrgs.get(id), aiEnabled };
    mockOrgs.set(id, org);
    return org;
  },
  listEnvironments: (orgId) => mockEnvironments.filter((env) => env.orgId === orgId),
  getEnvironment: (id) => mockEnvironments.find((env) => env.id === id) ?? null,
  async createEnvironment(orgId, { name, zosmfBaseUrl }) {
    if (mockEnvironments.some((env) => env.orgId === orgId && env.name === name)) {
      throw new EnvironmentError(409, `This organization already has an environment named ${name}`);
    }
    const env = {
      id: mockId("env"),
      orgId,
      name,
      zosmfBaseUrl,
      status: "healthy",
      lastCheckedAt: new Date().toISOString(),
    };
    mockEnvironments.push(env);
    return env;
  },
};
app.use(createOrgRouter(mockEnvironmentStore, { currentUser: mockUser }));

// Notification targets (SPOOL-42), kept in memory with the same rules and shapes
// as the real server. The mock never sends notifications, so lastDelivery stays null.
const mockTargets = [];
app.use(
  createNotificationRouter(
    {
      createTarget({ orgId, scope, kind, target, events, createdBy }) {
        const created = {
          id: newTargetId(),
          orgId,
          scope,
          kind,
          target: targetHint(kind, target),
          events,
          createdBy,
          createdAt: new Date().toISOString(),
          lastDelivery: null,
        };
        mockTargets.push(created);
        return created;
      },
      listTargets: (orgId, username, includeOrg) =>
        mockTargets.filter(
          (t) => t.orgId === orgId && ((t.scope === "user" && t.createdBy === username) || (t.scope === "org" && includeOrg))
        ),
    },
    { currentUser: mockUser }
  )
);

// Environment routing (SPOOL-40) works as on the real server: every job,
// schedule, chain and history route sees only one environment, chosen the same
// way (lib/environment-scope.js). Each mock environment is its own simulated
// mainframe. Writes still need no login and no role, as before roles.
const scope = createEnvironmentScope({ store: mockEnvironmentStore, currentUser: mockUser });
const open = scope();
const operator = scope("operator");
app.use(createHistoryRouter(HISTORY_SOURCE, { read: open, write: open }));

const datasets = new Map([
  [DEFAULT_ENVIRONMENT_ID, [
    { name: "DEMO.JCL", type: "PO", members: new Map([["HELLO", "//HELLO JOB (ACCT),'DEMO'\n//STEP1 EXEC PGM=IEFBR14\n"]]) },
  ]],
]);

// Copy seed data so this server can change it independently. The seed jobs are
// in the default environment.
const jobs = new Map(mockJobs.map((job) => [job.id, { ...job, environmentId: DEFAULT_ENVIRONMENT_ID }]));
const clients = new Map(); // SSE response -> the environment it listens to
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

// Job callbacks (SPOOL-53) work as on the real server, but are kept in memory, like
// the jobs they belong to.
const callbacks = new Map(); // job ID -> URL
const sendCallbacks = createCallbackSender({
  due: () =>
    [...callbacks]
      .filter(([id]) => jobs.get(id).status === "OUTPUT")
      .map(([id, url]) => ({ id, job: jobs.get(id), url: () => url })),
  done: (id) => callbacks.delete(id),
});

// Sends a job change to the stream clients listening to that job's environment.
function broadcast(job) {
  const message = `data: ${JSON.stringify(job)}\n\n`;

  for (const [client, environmentId] of clients) {
    if (environmentId === job.environmentId) client.write(message);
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
    sendCallbacks();
    schedule(job);
  }, 3000);

  timers.set(job.id, timer);
}

// A job in another environment is not found, as on the real server.
// The job the request names, if it is in the request's environment. Any case works, as
// on the real server (SPOOL-67).
function requestedJob(req) {
  const job = jobs.get(req.params.id.toUpperCase());
  return job?.environmentId === req.environment.id ? job : undefined;
}

function findJob(req, res, next) {
  const job = requestedJob(req);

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

app.get("/api/stream", open, (req, res) => {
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
    clients.set(res, req.environment.id);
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
// tags say where the job runs (environmentId, orgId) and what submitted it; see
// recordSubmitted. Throws SubmitError (a 400) for bad input.
async function submitJcl({ jcl, owner = "SHARIB", mockResult = "CC 0000" }, tags) {
  const name = jobNameOf(jcl);
  if (!name) throw new SubmitError(JOB_STATEMENT_ERROR);

  if (typeof owner !== "string" || !validName.test(owner)) {
    throw new SubmitError("Invalid owner name");
  }

  if (!allowedResults.has(mockResult)) {
    throw new SubmitError("Invalid mockResult");
  }

  const jobId = `JOB${String(nextJobNumber++).padStart(5, "0")}`;
  const job = {
    id: `${name}-${jobId}`,
    jobId,
    name,
    owner: owner.toUpperCase(),
    status: "INPUT",
    returnCode: null,
    environmentId: tags.environmentId,
  };

  jobs.set(job.id, job);
  results.set(job.id, mockResult);
  submittedJcl.set(job.id, jcl);

  broadcast(job);
  schedule(job);
  await recordSubmitted(job, jcl, HISTORY_SOURCE, tags);
  return job;
}

const scheduler = createScheduler({
  source: HISTORY_SOURCE,
  // The mock has no login, so scheduled jobs get the same default owner as a manual submit.
  submit: async (jcl, { owner, ...tags }) => submitJcl({ jcl }, tags),
});
app.use(createScheduleRouter(scheduler, HISTORY_SOURCE, { read: open, write: open }));

const chains = createChainRunner({
  source: HISTORY_SOURCE,
  // Like scheduled jobs, chain steps get the default owner. step.mockResult
  // picks how the step ends, so a chain that stops partway can be tried out.
  submit: async ({ jcl, mockResult }, { owner, ...tags }) => submitJcl({ jcl, mockResult }, tags),
  getJob: async (id, environmentId) => {
    const job = jobs.get(id);
    if (!job || job.environmentId !== environmentId) throw Object.assign(new Error("Job not found"), { status: 404 });
    return { ...job };
  },
  // Mock jobs change status every 3 seconds.
  pollMs: 1000,
});
app.use(
  createChainRouter(chains, {
    read: open,
    write: open,
    stepFields: { mockResult: (value) => (allowedResults.has(value) ? null : "Invalid mockResult") },
  })
);

app.post("/api/jobs", open, asyncHandler(async (req, res) => {
  if (!req.is("application/json")) {
    return res.status(415).json({
      error: "Content-Type must be application/json",
    });
  }

  let job;
  try {
    const callbackUrl = parseCallbackUrl(req.body.callbackUrl);
    job = await submitJcl(req.body, { environmentId: req.environment.id, orgId: req.environment.orgId });
    if (callbackUrl) callbacks.set(job.id, callbackUrl);
  } catch (error) {
    if (!(error instanceof SubmitError || error instanceof EnvironmentError)) throw error;
    return res.status(400).json({ error: error.message });
  }

  res.location(`/api/jobs/${job.id}`).status(201).json(job);
}));

app.get("/api/jobs", open, (req, res) => {
  // environmentId is read by the environment scope.
  const allowed = new Set(["owner", "name", "status", "environmentId"]);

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
      job.environmentId === req.environment.id &&
      (owner === undefined || job.owner === owner) &&
      (name === undefined || job.name.includes(name)) &&
      (status === undefined || job.status === status),
  );

  res.json(matchingJobs);
});

app.get("/api/jobs/:id", open, findJob, (req, res) => {
  res.json(req.job);
});

app.get("/api/jobs/:id/files", open, findJob, (req, res) => {
  const files = spoolFiles(req.job).map(({ content, ...metadata }) => metadata);
  res.json(files);
});

app.get("/api/jobs/:id/files/:fileId", open, findJob, (req, res) => {
  const file = spoolFiles(req.job).find(
    (entry) => entry.id === req.params.fileId,
  );

  if (!file) {
    return res.status(404).json({ error: "Spool file not found" });
  }

  res.json(file);
});

app.get("/api/datasets", operator, (req, res) => {
  res.json((datasets.get(req.environment.id) ?? []).map(({ name, type }) => ({ name, type })));
});

app.get("/api/datasets/:name/members", operator, validateDatasetPath, (req, res) => {
  const dataset = datasets.get(req.environment.id)?.find((entry) => entry.name === req.params.name);
  if (!dataset) return res.status(404).json({ error: "Dataset not found" });
  res.json(Array.from(dataset.members.keys(), (name) => ({ name })));
});

app.get("/api/datasets/:name/members/:member", operator, validateDatasetPath, (req, res) => {
  const { name, member } = req.params;
  const dataset = datasets.get(req.environment.id)?.find((entry) => entry.name === name);
  const content = dataset?.members.get(member);
  if (content === undefined) return res.status(404).json({ error: "Dataset member not found" });
  res.json({ name, member, content });
});

app.delete("/api/jobs/:id", open, findJob, asyncHandler(async (req, res) => {
  const { job } = req;

  if (job.status === "OUTPUT") {
    return res.status(409).json({ error: "Job has already finished" });
  }

  clearTimeout(timers.get(job.id));
  timers.delete(job.id);
  job.status = "OUTPUT";
  job.returnCode = "CANCELED";

  broadcast(job);
  await recordStatus(job, HISTORY_SOURCE);
  res.status(204).end();
  sendCallbacks();
}));

// The built-in mock LLM, so AI assist works with no .env; a real LLM_API_KEY uses the real provider.
app.use(
  createAiRouter(createLlm({ useMock: true }), {
    read: open,
    write: open,
    aiEnabled: (orgId) => mockOrgs.get(orgId).aiEnabled,
    async loadJob(req) {
      const job = requestedJob(req);
      if (!job) {
        throw Object.assign(new Error("Job not found"), { status: 404 });
      }
      // Seed jobs weren't submitted here, so they have no JCL to fix.
      return { job, files: spoolFiles(job), jcl: submittedJcl.get(job.id) ?? null };
    },
  })
);

app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.use(handleError);

app.listen(port, async () => {
  console.log(`Mock server running at http://localhost:${port}`);

  for (const job of jobs.values()) {
    schedule(job);
  }
  await scheduler.start();
  await chains.start();
});
