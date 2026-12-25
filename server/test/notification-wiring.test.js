import { EventEmitter } from "node:events";
import http from "node:http";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ENVIRONMENT_ID,
  DEFAULT_ORG_ID,
  getEnvironment,
  onJobFinished,
  recordStatus,
  recordSubmitted,
  saveUser,
} from "../lib/db.js";
import { createJobStream } from "../lib/job-stream.js";
import { createNotifier, isFailedJob, jobFailedEvent } from "../lib/notification-events.js";
import { createNotificationTargetStore } from "../lib/notification-targets.js";

// SPOOL-45 (MF-06, FR-21): notifications fire off real job, chain and schedule
// failures. The real server (index.js) runs in this process against a fake z/OSMF
// (only the Zowe SDK is replaced; dotenv is stubbed so server/.env is never read)
// and a real local webhook receiver. Nothing leaves this computer.
//
// The fake mainframe ends a job named BAD* with CC 0012 and every other job with
// CC 0000, the first time it is looked up by ID. A job named NOSUBMIT is refused at
// submit, like a mainframe login failure. See notification-events.test.js for the
// rules in detail.

const zosmf = vi.hoisted(() => ({ jobs: new Map(), next: 1 }));
vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => {
  const unknownJob = () =>
    Object.assign(new Error("No job"), { errorCode: "400", causeErrors: JSON.stringify({ category: 6, reason: 10 }) });
  return {
    SubmitJobs: {
      submitJcl: vi.fn(async (session, jcl) => {
        const jobname = /^\/\/(\S+)\s+JOB/m.exec(jcl)[1].toUpperCase();
        if (jobname === "NOSUBMIT") throw Object.assign(new Error("login rejected"), { errorCode: "401" });
        const job = { jobname, jobid: `JOB${String(zosmf.next++).padStart(5, "0")}`, owner: "Z1", status: "INPUT" };
        zosmf.jobs.set(job.jobid, job);
        return { ...job };
      }),
    },
    GetJobs: {
      getStatus: vi.fn(async (session, jobname, jobid) => {
        const job = zosmf.jobs.get(jobid);
        if (!job) throw unknownJob();
        Object.assign(job, { status: "OUTPUT", retcode: job.jobname.startsWith("BAD") ? "CC 0012" : "CC 0000" });
        return { ...job };
      }),
      getJobsByParameters: vi.fn(async () => [...zosmf.jobs.values()].map((job) => ({ ...job }))),
    },
    CancelJobs: { cancelJob: vi.fn() },
  };
});

const PASSWORD = "wiring-pass-123";
const JCL = (name) => `//${name} JOB (ACCT),'TEST'\n//STEP1 EXEC PGM=IEFBR14\n`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let base;
const cookies = {};
const receiver = { server: null, port: 0, got: [] };
const targetIds = {};

async function waitFor(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(50);
  }
}

async function call(who, method, path, body) {
  const headers = { cookie: cookies[who] };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

// What a webhook path has received, newest last. /hang takes the request and never answers.
const received = (path, type) =>
  receiver.got.filter((r) => r.path === path && (type === undefined || r.body.event.type === type)).map((r) => r.body);
const namesOn = (path, type) => received(path, type).map((b) => b.event.job?.name ?? b.event.chain?.name ?? b.event.schedule?.name);

beforeAll(async () => {
  receiver.server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      receiver.got.push({ path: req.url, body: JSON.parse(raw) });
      if (req.url !== "/hang") res.writeHead(200).end("ok");
    });
  });
  await new Promise((resolve) => receiver.server.listen(0, "127.0.0.1", resolve));
  receiver.port = receiver.server.address().port;
  const hook = (path) => `http://127.0.0.1:${receiver.port}${path}`;

  const port = 43000 + Math.floor(Math.random() * 2000);
  base = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    PORT: String(port),
    JOB_POLL_MS: "500",
    SPOOLIFY_SECRET_KEY: "ef".repeat(32),
    MAINFRAME_HOST: "default.zosmf.test",
    MAINFRAME_USER: "Z1",
    MAINFRAME_PASSWORD: "secret",
  });
  delete process.env.SMTP_URL;

  const hash = bcrypt.hashSync(PASSWORD, 4);
  for (const [name, role] of [["ADMINW", "admin"], ["OPA", "operator"], ["OPB", "operator"]]) await saveUser(name, hash, { role });

  // Saved straight into the store: the API only takes https URLs, and the
  // receiver is plain http on this computer.
  const store = createNotificationTargetStore();
  const org = { orgId: DEFAULT_ORG_ID, scope: "org", createdBy: "ADMINW" };
  const all = ["job.failed", "chain.failed", "chain.completed", "schedule.failed"];
  targetIds.org = (await store.createTarget({ ...org, kind: "webhook", target: hook("/org"), events: all })).id;
  targetIds.hang = (await store.createTarget({ ...org, kind: "webhook", target: hook("/hang"), events: ["job.failed"] })).id;
  targetIds.email = (await store.createTarget({ ...org, kind: "email", target: "alerts@example.com", events: ["job.failed"] })).id;
  const mine = async (owner, path) =>
    (await store.createTarget({ orgId: DEFAULT_ORG_ID, scope: "user", createdBy: owner, kind: "webhook", target: hook(path), events: ["job.failed"] })).id;
  targetIds.opa = await mine("OPA", "/opa");
  targetIds.opb = await mine("OPB", "/opb");

  vi.spyOn(console, "error").mockImplementation(() => {});
  await import("../index.js");
  await waitFor(async () => {
    try {
      return (await fetch(`${base}/api/health`)).ok && (await getEnvironment("env_default")) !== null;
    } catch {
      return false;
    }
  }, "the real server and its default environment");
  for (const user of ["ADMINW", "OPA", "OPB"]) {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: user, password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    cookies[user] = res.headers.get("set-cookie").split(";")[0];
  }
}, 30000);

afterAll(() => {
  receiver.server.closeAllConnections();
  receiver.server.close();
  delete process.env.JOB_POLL_MS;
});

// Submits a job as OPA and looks it up once, which is what brings its status (and
// so its failure) to the server, as the web app's polling and the stream do.
async function runJob(name, who = "OPA") {
  const submitted = await call(who, "POST", "/api/jobs", { jcl: JCL(name) });
  expect(submitted.status).toBe(201);
  const started = Date.now();
  const looked = await call(who, "GET", `/api/jobs/${submitted.body.id}`);
  return { id: submitted.body.id, status: looked.status, job: looked.body, tookMs: Date.now() - started };
}

describe("a failed job", () => {
  it("is sent to the organization's targets and to its owner's personal target, and no one else's", async () => {
    const { job } = await runJob("BADONE");
    expect(job).toMatchObject({ status: "OUTPUT", returnCode: "CC 0012" });

    await waitFor(() => received("/org", "job.failed").length > 0 && received("/opa").length > 0, "the webhooks");
    const [body] = received("/org", "job.failed");
    expect(body.text).toBe("Spoolify: Job failed: BADONE (JOB00001, owner OPA, CC 0012)");
    expect(body.event).toMatchObject({
      type: "job.failed",
      job: { name: "BADONE", owner: "OPA", status: "OUTPUT", returnCode: "CC 0012", environmentId: DEFAULT_ENVIRONMENT_ID },
    });
    expect(namesOn("/opa")).toEqual(["BADONE"]);
    expect(received("/opb")).toEqual([]);
  });

  it("is sent once, however often the job is looked at afterwards", async () => {
    const before = received("/org", "job.failed").length;
    const { id } = await runJob("BADTWICE");
    for (let i = 0; i < 3; i += 1) expect((await call("OPA", "GET", `/api/jobs/${id}`)).status).toBe(200);
    expect((await call("OPA", "GET", "/api/jobs")).status).toBe(200);
    await waitFor(() => received("/org", "job.failed").length > before, "the webhook");
    await wait(200);
    expect(namesOn("/org", "job.failed").filter((n) => n === "BADTWICE")).toEqual(["BADTWICE"]);
  });

  it("is not sent for a job that ended with CC 0000", async () => {
    const before = receiver.got.length;
    const { job } = await runJob("GOODONE");
    expect(job.returnCode).toBe("CC 0000");
    await wait(300);
    expect(receiver.got.slice(before).map((r) => r.body.event.job?.name)).not.toContain("GOODONE");
  });

  it("goes to the other operator's own target when they are the owner", async () => {
    await runJob("BADOPB", "OPB");
    await waitFor(() => received("/opb").length > 0, "OPB's webhook");
    expect(namesOn("/opb")).toEqual(["BADOPB"]);
    expect(namesOn("/opa")).not.toContain("BADOPB");
  });

  it("never delays the job's own status update, even with a webhook that never answers", async () => {
    // /hang is subscribed to job.failed and has taken every failed job so far without replying.
    const { status, job, tookMs } = await runJob("BADSLOW");
    expect(status).toBe(200);
    expect(job).toMatchObject({ status: "OUTPUT", returnCode: "CC 0012" });
    expect(tookMs).toBeLessThan(1000);
    await waitFor(() => namesOn("/hang").includes("BADSLOW"), "the hanging webhook to be tried");
    // The job is already finished and recorded while that request is still open.
    const history = await call("OPA", "GET", "/api/history");
    expect(history.body.find((h) => h.name === "BADSLOW")).toMatchObject({ status: "OUTPUT", returnCode: "CC 0012" });
  });
});

describe("a chain", () => {
  const chainSteps = (...names) => names.map((name) => JCL(name));
  const started = async (steps) => {
    const res = await call("OPA", "POST", "/api/chains", { steps });
    expect(res.status).toBe(202);
    return res.body;
  };

  it("that stops on a failed step is sent as chain.failed", async () => {
    await started(chainSteps("GOODC1", "BADC1", "NEVERC1"));
    await waitFor(() => received("/org", "chain.failed").length > 0, "chain.failed");
    const [body] = received("/org", "chain.failed");
    expect(body.text).toBe("Spoolify: Chain failed: GOODC1 → BADC1 → NEVERC1");
    expect(body.event.chain).toMatchObject({ status: "failed", owner: "OPA", error: "Step 2 ended with CC 0012" });
    expect(body.event.chain.steps.map((step) => step.state)).toEqual(["succeeded", "failed", "skipped"]);
  });

  it("that finishes every step is sent as chain.completed", async () => {
    await started(chainSteps("GOODC2", "GOODC3"));
    await waitFor(() => received("/org", "chain.completed").length > 0, "chain.completed");
    const [body] = received("/org", "chain.completed");
    expect(body.event.chain).toMatchObject({ status: "succeeded", owner: "OPA" });
    expect(body.text).toBe("Spoolify: Chain completed: GOODC2 → GOODC3");
  });

  it("is sent once, and its failed job is sent as job.failed too", async () => {
    await wait(300);
    expect(received("/org", "chain.failed")).toHaveLength(1);
    expect(received("/org", "chain.completed")).toHaveLength(1);
    expect(namesOn("/org", "job.failed")).toContain("BADC1");
  });

  it("canceled by the user is not reported", async () => {
    const before = receiver.got.length;
    const chain = await started(chainSteps("GOODC4", "GOODC5"));
    const res = await call("OPA", "POST", `/api/chains/${chain.id}/cancel`);
    expect([200, 409]).toContain(res.status);
    await wait(1500);
    const types = receiver.got.slice(before).map((r) => r.body.event.type);
    if (res.status === 200) expect(types).not.toContain("chain.completed");
  });
});

describe("a schedule", () => {
  it("that can't submit its job is sent as schedule.failed, and its error is on the schedule", async () => {
    const runAt = new Date(Date.now() + 1500).toISOString();
    const created = await call("OPA", "POST", "/api/schedules", { name: "Boom", jcl: JCL("NOSUBMIT"), runAt });
    expect(created.status).toBe(201);

    await waitFor(() => received("/org", "schedule.failed").length > 0, "schedule.failed", 15000);
    const [body] = received("/org", "schedule.failed");
    expect(body.text).toBe("Spoolify: Schedule failed: Boom");
    expect(body.event.schedule).toMatchObject({ id: created.body.id, name: "Boom", owner: "OPA", environmentId: DEFAULT_ENVIRONMENT_ID });
    expect(body.event.schedule.lastError).toBeTruthy();
    const listed = await call("OPA", "GET", `/api/schedules/${created.body.id}`);
    expect(listed.body.lastError).toBe(body.event.schedule.lastError);
    // OPA's personal target only subscribes to job.failed.
    expect(namesOn("/opa", "schedule.failed")).toEqual([]);
  });
});

describe("what an admin sees (NFR-05)", () => {
  it("shows each target's latest delivery, including an email that could not be sent", async () => {
    await waitFor(async () => {
      const { body } = await call("ADMINW", "GET", "/api/notifications");
      return body.find((t) => t.id === targetIds.email)?.lastDelivery !== null && body.find((t) => t.id === targetIds.org)?.lastDelivery !== null;
    }, "the delivery results");

    const { status, body } = await call("ADMINW", "GET", "/api/notifications");
    expect(status).toBe(200);
    const byId = Object.fromEntries(body.map((t) => [t.id, t]));
    expect(byId[targetIds.org].lastDelivery).toMatchObject({ status: "delivered", attempts: 1, error: null });
    // No SMTP_URL is set, so the email fails at once with a clear error instead of vanishing.
    expect(byId[targetIds.email].lastDelivery).toMatchObject({
      status: "failed",
      attempts: 0,
      error: "email is not set up: set SMTP_URL in server/.env",
    });
    // The webhook that never answers has no result yet: it is still trying.
    expect(byId[targetIds.hang].lastDelivery).toBeNull();
    // The admin's list holds the org's targets only; the operators' personal ones stay theirs.
    expect(body.map((t) => t.id)).not.toContain(targetIds.opa);
  });

  it("shows an operator their own target's delivery, and nothing about the organization's", async () => {
    await waitFor(async () => {
      const { body } = await call("OPA", "GET", "/api/notifications");
      return body[0]?.lastDelivery !== null;
    }, "OPA's delivery result");
    const { body } = await call("OPA", "GET", "/api/notifications");
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: targetIds.opa, scope: "user", lastDelivery: { status: "delivered" } });
  });
});

describe("the live job stream", () => {
  // The stream is what the browser listens to. A job's change must reach its
  // listeners at once, whatever the failed job's webhooks are doing.
  it("sends a failed job's update to the browser without waiting for a hanging webhook", async () => {
    const source = "wiring-stream";
    const hanging = `http://127.0.0.1:${receiver.port}/hang`;
    const store = createNotificationTargetStore();
    await store.createTarget({ orgId: DEFAULT_ORG_ID, scope: "org", createdBy: "ADMINW", kind: "webhook", target: hanging, events: ["job.failed"] });
    const notify = createNotifier();
    unsub(onJobFinished(({ job, orgId, owner }) => {
      if (isFailedJob(job)) notify(orgId, jobFailedEvent(job, owner));
    }));

    const job = { id: "STREAMJOB-JOB77", jobId: "JOB77", name: "STREAMJOB", owner: "OPA", status: "INPUT", returnCode: null, environmentId: DEFAULT_ENVIRONMENT_ID };
    await recordSubmitted(job, JCL("STREAMJOB"), source, { environmentId: DEFAULT_ENVIRONMENT_ID, orgId: DEFAULT_ORG_ID });

    let current = { ...job };
    const stream = createJobStream({
      getJobs: async () => [current],
      mapJob: (j) => j,
      record: async (j) => await recordStatus(j, source),
      pollMs: 20,
      heartbeatMs: 60000,
    });
    const messages = [];
    const res = { set() {}, flushHeaders() {}, write: (chunk) => messages.push({ at: Date.now(), chunk }) };
    const req = new EventEmitter();
    stream.handleStream(req, res);
    await wait(100); // the first poll is the baseline

    const failedAt = Date.now();
    current = { ...job, status: "OUTPUT", returnCode: "CC 0012" };
    await waitFor(() => messages.some((m) => m.chunk.includes('"CC 0012"')), "the stream message");
    const message = messages.find((m) => m.chunk.includes('"CC 0012"'));
    expect(message.at - failedAt).toBeLessThan(500);

    // And the failure still went out, to a webhook that is holding the request open.
    await waitFor(() => namesOn("/hang").includes("STREAMJOB"), "the hanging webhook to be tried");
    req.emit("close");
  });
});

function unsub(remove) {
  afterAll(remove);
}
