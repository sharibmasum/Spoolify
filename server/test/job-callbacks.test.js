import { spawn } from "node:child_process";
import http from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, recordStatus, recordSubmitted } from "../lib/db.js";
import { createCallbackSender, encryptCallbackUrl } from "../lib/job-callbacks.js";
import { createJobWatcher, watchInterval } from "../lib/job-watcher.js";
import { ORG_A, PASSWORD, seedTwoOrgs } from "./fixtures/two-orgs.js";
import { JCL } from "./fixtures/write-routes.js";

// SPOOL-53 (CH-05, FR-26): the callbackUrl on POST /api/jobs. The real server (index.js)
// runs in this process against a fake z/OSMF, the mock server as its own process.
// callbackUrl must be https, so both have fetch rewritten to send https://ci.test/ to a
// plain local receiver. Nothing leaves this computer.

const zosmf = vi.hoisted(() => ({ jobs: new Map(), next: 1, submits: 0 }));
vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => ({
  SubmitJobs: {
    submitJcl: async () => {
      zosmf.submits += 1;
      const job = { jobname: "HELLO", jobid: `JOB${String(zosmf.next++).padStart(5, "0")}`, owner: "Z1", status: "INPUT" };
      zosmf.jobs.set(job.jobid, job);
      return { ...job };
    },
  },
  GetJobs: {
    getStatus: async (session, name, id) => ({ ...zosmf.jobs.get(id) }),
    getJobsByParameters: async () => [...zosmf.jobs.values()].map((job) => ({ ...job })),
  },
  CancelJobs: {},
}));

const HOOK = "https://ci.test";
const SECRET = "s3cr3t-token";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const servers = {};
const got = []; // { path, body }
const replies = new Map(); // path -> status codes to answer with, in order; default 200
const logged = [];
let receiver;
let receiverBase;
let child;
let sentAtStartup;
const childLog = [];

const finish = (jobId, retcode = "CC 0000") => Object.assign(zosmf.jobs.get(jobId), { status: "OUTPUT", retcode });
const receivedOn = (path) => got.filter((entry) => entry.path === path).map((entry) => entry.body);

async function waitFor(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(25);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function connect(base) {
  await waitFor(() => fetch(`${base}/api/health`).then((res) => res.status < 500, () => false), base);
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: ORG_A.operator, password: PASSWORD }),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  return async (method, path, body) => {
    const headers = body === undefined ? { cookie } : { cookie, "Content-Type": "application/json" };
    const res = await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
}

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      got.push({ path, body: JSON.parse(raw) });
      const status = replies.get(path)?.shift() ?? 200;
      if (status !== "hang") res.writeHead(status).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiverBase = `http://127.0.0.1:${receiver.address().port}`;
  const rewrite = `const real = globalThis.fetch;
    globalThis.fetch = (url, options) => real(String(url).replace("${HOOK}", "${receiverBase}"), options);`;
  new Function(rewrite)();
  for (const method of ["log", "warn", "error"]) {
    vi.spyOn(console, method).mockImplementation((...args) => logged.push(args.join(" ")));
  }

  const port = await freePort();
  for (const key of Object.keys(process.env)) if (key.startsWith("MAINFRAME_")) delete process.env[key];
  Object.assign(process.env, { PORT: String(port), SPOOLIFY_SECRET_KEY: "cd".repeat(32), JOB_WATCH_MS: "500" });
  await seedTwoOrgs();

  // Left by a server that stopped after this job ended and before it told anyone.
  const scope = { environmentId: ORG_A.environmentId, orgId: ORG_A.id };
  const job = { id: "LEFT-JOB09999", jobId: "JOB09999", name: "LEFT", owner: ORG_A.operator, status: "INPUT", ...scope };
  const callback = encryptCallbackUrl(ORG_A.environmentId, `${HOOK}/restart`);
  await recordSubmitted(job, JCL, "mainframe", { ...scope, callback });
  await recordStatus({ ...job, status: "OUTPUT", returnCode: "CC 0004" }, "mainframe");
  await import("../index.js");
  // Checked before any other job ends, since that would send it too.
  sentAtStartup = await waitFor(() => receivedOn("/restart").length > 0, "it", 3000).then(() => true, () => false);

  const mockPort = await freePort();
  child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(rewrite)}`, fileURLToPath(new URL("../mock-server.js", import.meta.url))],
    { env: { ...process.env, MOCK_PORT: String(mockPort), SPOOLIFY_DB: ":memory:" } }
  );
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => childLog.push(String(chunk)));
  servers.real = await connect(`http://127.0.0.1:${port}`);
  servers.mock = await connect(`http://127.0.0.1:${mockPort}`);
}, 30000);

afterAll(async () => {
  child?.kill();
  receiver.closeAllConnections();
  await new Promise((resolve) => receiver.close(resolve));
});

describe.each(["real", "mock"])("callbackUrl on the %s server", (which) => {
  it.each([
    ["http", "http://ci.test/x"],
    ["not a URL", "nope"],
    ["empty", ""],
    ["not a string", 5],
    ["null", null],
    ["a login in it", "https://user:pw@ci.test/x"],
    ["over 2048 characters", `https://ci.test/${"x".repeat(2048)}`],
  ])("answers 400 for %s, without submitting the job", async (_, callbackUrl) => {
    const before = zosmf.submits;
    const jobsBefore = (await servers[which]("GET", "/api/jobs")).body.length;
    const res = await servers[which]("POST", "/api/jobs", { jcl: JCL, callbackUrl });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^callbackUrl must be an https URL/);
    expect(zosmf.submits).toBe(before);
    expect((await servers[which]("GET", "/api/jobs")).body).toHaveLength(jobsBefore);
  });

  it("sends the final job object once, and never shows or logs the URL", async () => {
    const call = servers[which];
    const path = `/${which}/done`;
    const { status, body: job } = await call("POST", "/api/jobs", { jcl: JCL, callbackUrl: `${HOOK}${path}?key=${SECRET}` });
    expect(status).toBe(201);
    expect(receivedOn(path)).toEqual([]);
    // Nothing asks about the job here: the server has to notice by itself.
    if (which === "real") finish(job.jobId, "CC 0008");
    await waitFor(() => receivedOn(path).length > 0, "the callback");

    const final = (await call("GET", `/api/jobs/${job.id}`)).body;
    expect(final.status).toBe("OUTPUT");
    // The documented shape: without the real server's extra jobName, and owned by the
    // Spoolify user who submitted it, as in the 201, not the mainframe account.
    const { jobName, ...documented } = final;
    expect(receivedOn(path)[0]).toEqual({ ...documented, owner: job.owner });
    await call("GET", "/api/jobs");
    await wait(700); // longer than the watcher's interval
    expect(receivedOn(path)).toHaveLength(1);

    const history = (await call("GET", "/api/history")).body;
    for (const seen of [job, final, history, logged, childLog]) expect(JSON.stringify(seen)).not.toContain(SECRET);
  }, 15000);

  it("a job without one sends nothing", async () => {
    const before = got.length;
    const { body: job } = await servers[which]("POST", "/api/jobs", { jcl: JCL });
    if (which === "real") finish(job.jobId);
    else await servers.mock("DELETE", `/api/jobs/${job.id}`);
    await servers[which]("GET", `/api/jobs/${job.id}`);
    await wait(100);
    expect(got).toHaveLength(before);
  });
});

describe("on the real server", () => {
  it("sends a callback that a restart interrupted, then forgets the URL", async () => {
    expect(sentAtStartup).toBe(true);
    expect(receivedOn("/restart")).toEqual([
      {
        id: "LEFT-JOB09999",
        jobId: "JOB09999",
        name: "LEFT",
        owner: ORG_A.operator,
        status: "OUTPUT",
        returnCode: "CC 0004",
        environmentId: ORG_A.environmentId,
      },
    ]);
    const row = async () => await db.get("SELECT callback_url FROM job_history WHERE job_id = 'JOB09999'");
    await waitFor(async () => (await row()).callback_url === null, "the URL to be cleared");
  });

  it("the URL is encrypted while it waits", async () => {
    const { body: job } = await servers.real("POST", "/api/jobs", { jcl: JCL, callbackUrl: `${HOOK}/enc?key=${SECRET}` });
    const { callback_url: saved } = await db.get("SELECT callback_url FROM job_history WHERE job_id = ?", [job.jobId]);
    expect(saved).toMatch(/^v1:/);
    expect(saved).not.toContain(SECRET);
    finish(job.jobId);
    await waitFor(() => receivedOn("/enc").length > 0, "the callback");
  });

  it("an endpoint that never answers doesn't hold up requests or another callback", async () => {
    replies.set("/hang", ["hang"]);
    const [slow, quick] = await Promise.all(
      ["/hang", "/quick"].map(async (path) => (await servers.real("POST", "/api/jobs", { jcl: JCL, callbackUrl: `${HOOK}${path}` })).body)
    );
    finish(slow.jobId);
    await waitFor(() => receivedOn("/hang").length > 0, "the slow callback");
    finish(quick.jobId);
    const start = Date.now();
    expect((await servers.real("GET", `/api/jobs/${quick.id}`)).body.status).toBe("OUTPUT");
    expect(Date.now() - start).toBeLessThan(1000);
    await waitFor(() => receivedOn("/quick").length > 0, "the other callback", 2000);
  });
});

describe("createCallbackSender", () => {
  const job = { id: "J-JOB1", status: "OUTPUT", returnCode: "CC 0000" };
  function start(path, retryDelaysMs = [10, 10, 10]) {
    const due = [{ id: 1, job, url: () => `${HOOK}${path}?key=${SECRET}` }];
    const done = vi.fn(() => due.splice(0));
    return { done, sendDue: createCallbackSender({ due: () => [...due], done }, { retryDelaysMs, attemptTimeoutMs: 1000 }) };
  }

  it("retries until it is delivered, and doesn't start a second delivery meanwhile", async () => {
    replies.set("/flaky", [500, 503]);
    const { done, sendDue } = start("/flaky", [100, 100, 100]);
    sendDue();
    await waitFor(() => receivedOn("/flaky").length === 1, "the first attempt");
    sendDue();
    await waitFor(() => done.mock.calls.length > 0, "the end");
    await wait(50);
    expect(receivedOn("/flaky")).toEqual([job, job, job]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("gives up after four attempts, and the log names the job but not the URL", async () => {
    replies.set("/down", [500, 500, 500, 500, 500]);
    const { done, sendDue } = start("/down");
    sendDue();
    await waitFor(() => done.mock.calls.length > 0, "the end");
    expect(receivedOn("/down")).toHaveLength(4);
    const lines = logged.filter((line) => line.includes("Callback for J-JOB1"));
    expect(lines.at(-1)).toContain("failed after 4 attempts (HTTP 500)");
    expect(logged.join("\n")).not.toMatch(/ci\.test|s3cr3t/);
  });

  it("a URL that can't be decrypted is dropped, not thrown", async () => {
    const done = vi.fn();
    const url = () => {
      throw new Error("wrong key");
    };
    createCallbackSender({ due: () => [{ id: 7, job, url }], done })();
    await waitFor(() => done.mock.calls.length > 0, "the end");
    expect(logged.at(-1)).toBe("Callback for J-JOB1: not sent (wrong key)");
  });
});

describe("createJobWatcher", () => {
  const row = (id, environment_id = "env_a") => ({ id, api_id: `J${id}`, environment_id });
  const failing = (status) => async () => {
    throw Object.assign(new Error(`status ${status}`), { status });
  };

  it("asks nothing when no job is unfinished, and only about the last day's", async () => {
    const look = vi.fn();
    const listUnfinished = vi.fn(() => []);
    await createJobWatcher({ listUnfinished, look }).check();
    expect(look).not.toHaveBeenCalled();
    const age = Date.now() - Date.parse(listUnfinished.mock.calls[0][0]);
    expect(Math.abs(age - 24 * 60 * 60 * 1000)).toBeLessThan(5000);
  });

  it("stops asking about a job the mainframe no longer has", async () => {
    const look = vi.fn(failing(404));
    const watcher = createJobWatcher({ listUnfinished: () => [row(1), row(2)], look });
    await watcher.check();
    await watcher.check();
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("after a rejected login, asks that environment nothing more, and still asks the others", async () => {
    const look = vi.fn(async (id, environmentId) => {
      if (environmentId === "env_a") await failing(401)();
    });
    const watcher = createJobWatcher({ listUnfinished: () => [row(1), row(2), row(3, "env_b")], look });
    await watcher.check();
    await watcher.check();
    expect(look.mock.calls.map(([id]) => id)).toEqual(["J1", "J3", "J3"]);
  });

  it("tries an unreachable environment again next time, and logs it once", async () => {
    const look = vi.fn(failing(502));
    const watcher = createJobWatcher({ listUnfinished: () => [row(1), row(2)], look });
    const before = logged.length;
    await watcher.check();
    await watcher.check();
    expect(look).toHaveBeenCalledTimes(2);
    expect(logged.slice(before)).toEqual(["Watching jobs in env_a: status 502"]);
  });

  it("reads JOB_WATCH_MS: 0 turns it off, and a bad value falls back to 5 s", () => {
    expect(["", "0", "500", "499", "soon"].map(watchInterval)).toEqual([5000, 0, 500, 5000, 5000]);
  });
});
