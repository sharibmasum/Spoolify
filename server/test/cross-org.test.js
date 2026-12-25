import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../lib/db.js";
import { ORG_A, ORG_B, PASSWORD, seedTwoOrgs } from "./fixtures/two-orgs.js";
import { JCL, OPEN_WRITES, WRITE_PATTERNS, inAnHour, writeRoutes } from "./fixtures/write-routes.js";

// SPOOL-41 (CC-07, NFR-03): Gates T1 and T2 pass or fail on this file alone.
// T1: two organizations on one deployment can't see or change each other's jobs,
//     history, chains, schedules or live stream.
// T2: a viewer is refused, on the server, by every write route.
//
// The real server (index.js) runs in this process against a fake z/OSMF that keeps
// each host's jobs apart. dotenv is stubbed, so server/.env is never read and no
// mainframe is called.

const zosmf = vi.hoisted(() => ({ hosts: new Map(), changes: [], next: 1 }));
vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => {
  const jobsOn = (session) => {
    const host = session.ISession.hostname;
    if (!zosmf.hosts.has(host)) zosmf.hosts.set(host, new Map());
    return zosmf.hosts.get(host);
  };
  const find = (session, jobid) => {
    const job = jobsOn(session).get(jobid);
    // What z/OSMF answers for a job it doesn't have: HTTP 400, category 6, reason 10.
    if (!job) {
      throw Object.assign(new Error("No job"), {
        errorCode: "400",
        causeErrors: JSON.stringify({ category: 6, reason: 10 }),
      });
    }
    return { ...job };
  };
  return {
    SubmitJobs: {
      submitJcl: async (session, jcl) => {
        const jobname = /^\/\/(\S+)\s+JOB/m.exec(jcl)[1];
        const job = { jobname, jobid: `JOB${String(zosmf.next++).padStart(5, "0")}`, owner: "Z1", status: "ACTIVE" };
        jobsOn(session).set(job.jobid, job);
        zosmf.changes.push(["submit", session.ISession.hostname]);
        return { ...job };
      },
    },
    GetJobs: {
      getStatus: async (session, jobname, jobid) => find(session, jobid),
      getJobsByParameters: async (session, { jobid } = {}) =>
        [...jobsOn(session).values()].filter((job) => !jobid || job.jobid === jobid).map((job) => ({ ...job })),
      getSpoolFiles: async (session, jobname, jobid) => {
        find(session, jobid);
        return [];
      },
    },
    CancelJobs: {
      cancelJob: async (session) => {
        zosmf.changes.push(["cancel", session.ISession.hostname]);
      },
    },
  };
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(50);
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

// Talks to one server, as any of the users that logged in to it.
function client(base) {
  const cookies = {};
  async function call(who, method, path, body) {
    const headers = who ? { cookie: cookies[who] } : {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  }
  return {
    call,
    async login(username) {
      const res = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: PASSWORD }),
      });
      expect(res.status).toBe(200);
      cookies[username] = res.headers.get("set-cookie").split(";")[0];
    },
    async listen(who, environmentId) {
      const controller = new AbortController();
      const res = await fetch(`${base}/api/stream?environmentId=${environmentId}`, {
        headers: { cookie: cookies[who] },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const listener = { text: "", close: () => controller.abort() };
      (async () => {
        try {
          const decoder = new TextDecoder();
          for await (const chunk of res.body) listener.text += decoder.decode(chunk);
        } catch {
          // aborted
        }
      })();
      return listener;
    },
  };
}

// One of everything in an organization, made through the API by its operator.
async function createOneOfEach({ call }, who, environmentId) {
  const make = async (path, body) => {
    const res = await call(who, "POST", path, { ...body, environmentId });
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body.id;
  };
  const jobId = await make("/api/jobs", { jcl: JCL });
  const scheduleId = await make("/api/schedules", { name: "nightly", jcl: JCL, runAt: inAnHour() });
  const chainId = await make("/api/chains", { steps: [JCL] });
  const history = await call(who, "GET", `/api/history?environmentId=${environmentId}`);
  const historyId = history.body.find((entry) => entry.id === jobId).historyId;
  return { jobId, scheduleId, chainId, historyId };
}

const LISTS = [
  ["jobs", "/api/jobs", "jobId"],
  ["schedules", "/api/schedules", "scheduleId"],
  ["chains", "/api/chains", "chainId"],
  ["history", "/api/history", "historyId"],
];
const idsIn = (list) => list.map((entry) => entry.historyId ?? entry.id);

// Everything that names one item, reads and writes.
const byId = ({ jobId, scheduleId, chainId, historyId }) => [
  ["GET", `/api/jobs/${jobId}`],
  ["GET", `/api/jobs/${jobId}/files`],
  ["GET", `/api/jobs/${jobId}/files/1`],
  ["DELETE", `/api/jobs/${jobId}`],
  ["POST", `/api/jobs/${jobId}/explain`],
  ["POST", `/api/jobs/${jobId}/suggest-fix`],
  ["GET", `/api/schedules/${scheduleId}`],
  ["GET", `/api/schedules/${scheduleId}/history`],
  ["PATCH", `/api/schedules/${scheduleId}`, { enabled: false }],
  ["DELETE", `/api/schedules/${scheduleId}`],
  ["GET", `/api/chains/${chainId}`],
  ["GET", `/api/chains/${chainId}/history`],
  ["POST", `/api/chains/${chainId}/cancel`],
  ["GET", `/api/history/${historyId}`],
  ["DELETE", `/api/history/${historyId}`],
];

let app;
let real;
let inA;
let inB;

beforeAll(async () => {
  const port = await freePort();
  Object.assign(process.env, { PORT: String(port), JOB_POLL_MS: "500", SPOOLIFY_SECRET_KEY: "ab".repeat(32) });
  for (const key of Object.keys(process.env)) if (key.startsWith("MAINFRAME_")) delete process.env[key];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Marked as just checked, so the server doesn't try to reach the made-up hosts.
  await seedTwoOrgs();

  // index.js exports nothing, so the app is picked up as it starts listening.
  const listen = vi.spyOn(express.application, "listen");
  await import("../index.js");
  app = listen.mock.contexts[0];

  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, "the real server");
  real = client(base);
  for (const org of [ORG_A, ORG_B]) for (const role of ["admin", "operator", "viewer"]) await real.login(org[role]);
  // AI assist is off by default (SPOOL-77), which would answer 403 for every job ID.
  await db.run("UPDATE organizations SET ai_enabled = 1");
  inA = await createOneOfEach(real, ORG_A.operator, ORG_A.environmentId);
  inB = await createOneOfEach(real, ORG_B.operator, ORG_B.environmentId);
}, 30000);

afterAll(() => {
  delete process.env.JOB_POLL_MS;
});

const rowsOf = (orgId) =>
  Promise.all(
    ["job_history", "schedules", "chains", "environments", "org_members", "notification_targets", "api_keys"].map(
      async (table) => (await db.all(`SELECT * FROM ${table} WHERE org_id = ?`, [orgId])).map((row) => JSON.stringify(row)).sort()
    )
  );

describe("Gate T1: organizations can't reach each other", () => {
  describe.each([
    ["admin", ORG_B.admin],
    ["operator", ORG_B.operator],
    ["viewer", ORG_B.viewer],
  ])("org B's %s", (role, who) => {
    it.each(LISTS)("sees org B's own %s and none of org A's", async (name, path, key) => {
      const { status, body } = await real.call(who, "GET", path);
      expect(status).toBe(200);
      expect(idsIn(body)).toContain(inB[key]);
      expect(idsIn(body)).not.toContain(inA[key]);
      expect(body.every((entry) => entry.environmentId === ORG_B.environmentId)).toBe(true);
    });

    it.each(LISTS)("gets 404 listing %s in org A's environment", async (name, path) => {
      expect((await real.call(who, "GET", `${path}?environmentId=${ORG_A.environmentId}`)).status).toBe(404);
    });

    it("gets 404 for the live stream of org A's environment", async () => {
      expect((await real.call(who, "GET", `/api/stream?environmentId=${ORG_A.environmentId}`)).status).toBe(404);
    });

    it("gets 404 for each of org A's items when naming org A's environment", async () => {
      const before = await rowsOf(ORG_A.id);
      for (const [method, path, body] of byId(inA)) {
        const res = await real.call(who, method, `${path}?environmentId=${ORG_A.environmentId}`, body);
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      expect(await rowsOf(ORG_A.id)).toEqual(before);
    });
  });

  it("org A's item IDs are 404 from inside org B, for its operator and its admin", async () => {
    const before = await rowsOf(ORG_A.id);
    zosmf.changes.length = 0;
    for (const who of [ORG_B.operator, ORG_B.admin]) {
      for (const [method, path, body] of byId(inA)) {
        expect((await real.call(who, method, path, body)).status, `${who} ${method} ${path}`).toBe(404);
      }
    }
    expect(await rowsOf(ORG_A.id)).toEqual(before);
    expect(zosmf.changes).toEqual([]);
  });

  it("org B can't submit a job, schedule or chain to org A's environment", async () => {
    const before = await rowsOf(ORG_A.id);
    zosmf.changes.length = 0;
    for (const [path, body] of [
      ["/api/jobs", { jcl: JCL }],
      ["/api/schedules", { jcl: JCL, runAt: inAnHour() }],
      ["/api/chains", { steps: [JCL] }],
    ]) {
      const res = await real.call(ORG_B.admin, "POST", path, { ...body, environmentId: ORG_A.environmentId });
      expect(res.status, path).toBe(404);
    }
    expect(await rowsOf(ORG_A.id)).toEqual(before);
    expect(zosmf.changes).toEqual([]);
  });

  it("org B's admin can't see or manage org A's organization, users, notification targets or API keys", async () => {
    const target = { scope: "org", kind: "email", target: "a@example.com", events: ["job.failed"] };
    expect((await real.call(ORG_A.admin, "POST", "/api/notifications", target)).status).toBe(201);
    const key = await real.call(ORG_A.admin, "POST", "/api/keys", { name: "ci", role: "operator" });
    expect(key.status).toBe(201);
    const before = await rowsOf(ORG_A.id);

    expect((await real.call(ORG_B.admin, "GET", "/api/notifications")).body).toEqual([]);
    expect((await real.call(ORG_B.admin, "GET", "/api/keys")).body).toEqual([]);
    expect((await real.call(ORG_B.admin, "GET", "/api/orgs")).body.map((org) => org.id)).toEqual([ORG_B.id]);
    const environment = writeRoutes({ orgId: ORG_A.id }).management[0];
    for (const [method, path, body] of [
      ["GET", `/api/orgs/${ORG_A.id}`],
      ["GET", `/api/orgs/${ORG_A.id}/environments`],
      ["POST", environment[2], environment[3]],
      ["PATCH", `/api/users/${ORG_A.viewer}`, { role: "admin" }],
      ["DELETE", `/api/keys/${key.body.id}`],
    ]) {
      expect((await real.call(ORG_B.admin, method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    expect(await rowsOf(ORG_A.id)).toEqual(before);
  });

  it("org A's jobs never reach org B's live stream", async () => {
    const a = await real.listen(ORG_A.viewer, ORG_A.environmentId);
    const b = await real.listen(ORG_B.viewer, ORG_B.environmentId);
    await wait(700); // both streams have taken their first look
    const job = (await real.call(ORG_A.operator, "POST", "/api/jobs", { jcl: JCL })).body;
    await waitFor(async () => a.text.includes(job.id), "org A's stream to show the job");
    await wait(1100); // two more polls of each environment
    a.close();
    b.close();
    expect(b.text).toContain(": connected");
    expect(b.text).not.toContain("data: ");
  });

  it("without a login, neither organization is visible", async () => {
    for (const { environmentId } of [ORG_A, ORG_B]) {
      for (const [, path] of [...LISTS, ["stream", "/api/stream"]]) {
        expect((await real.call(null, "GET", `${path}?environmentId=${environmentId}`)).status, path).toBe(404);
      }
    }
  });
});

describe("Gate T2: a viewer can't change anything", () => {
  // The routes index.js really registered, including those inside routers.
  const registered = (stack) =>
    stack.flatMap((layer) => {
      if (layer.route) {
        return Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route.path}`);
      }
      return layer.handle.stack ? registered(layer.handle.stack) : [];
    });

  it("every write route the server registers is checked below", () => {
    const writes = registered(app._router.stack).filter((route) => !/^(GET|HEAD) /.test(route));
    const checked = WRITE_PATTERNS.map((entry) => entry.join(" "));
    expect(writes.sort()).toEqual([...checked, ...OPEN_WRITES].sort());
  });

  it.each(WRITE_PATTERNS)("gets 403 from %s %s", async (method, pattern) => {
    const before = await rowsOf(ORG_A.id);
    zosmf.changes.length = 0;
    const [, , path, body] = Object.values(writeRoutes({ ...inA, orgId: ORG_A.id, username: ORG_A.operator }))
      .flat()
      .find(([m, p]) => m === method && p === pattern);
    expect((await real.call(ORG_A.viewer, method, path, body)).status).toBe(403);
    expect(await rowsOf(ORG_A.id)).toEqual(before);
    expect(zosmf.changes).toEqual([]);
  });
});

// The mock's logins are all platform admins, who may see every organization, so
// what can be checked there is that each organization's environment is separate,
// and that a caller with no login sees only the default organization.
describe("the mock server keeps organizations' environments apart too", () => {
  let child;
  let mock;
  let first;
  let second;
  const envs = {};

  beforeAll(async () => {
    const port = await freePort();
    child = spawn(process.execPath, [fileURLToPath(new URL("../mock-server.js", import.meta.url))], {
      env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:" },
      stdio: "ignore",
    });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${base}/api/health`)).status < 500, "the mock server");
    mock = client(base);
    await mock.login("MOCKER");
    for (const name of ["one", "two"]) {
      const org = (await mock.call("MOCKER", "POST", "/api/orgs", { name })).body;
      const [, , path, body] = writeRoutes({ orgId: org.id }).management[0];
      envs[name] = (await mock.call("MOCKER", "POST", path, body)).body.id;
      await mock.call("MOCKER", "PATCH", `/api/orgs/${org.id}`, { aiEnabled: true });
    }
    first = await createOneOfEach(mock, "MOCKER", envs.one);
    second = await createOneOfEach(mock, "MOCKER", envs.two);
  }, 20000);

  afterAll(() => {
    child?.kill();
  });

  it.each(LISTS)("lists only the named environment's %s", async (name, path, key) => {
    const { body } = await mock.call("MOCKER", "GET", `${path}?environmentId=${envs.two}`);
    expect(idsIn(body)).toContain(second[key]);
    expect(idsIn(body)).not.toContain(first[key]);
    expect(body.every((entry) => entry.environmentId === envs.two)).toBe(true);
  });

  it("answers 404 for the other environment's items", async () => {
    for (const [method, path, body] of byId(first)) {
      const res = await mock.call("MOCKER", method, `${path}?environmentId=${envs.two}`, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const job = await mock.call("MOCKER", "GET", `/api/jobs/${first.jobId}?environmentId=${envs.one}`);
    expect(job.status).toBe(200);
  });

  it("answers 404 without a login", async () => {
    for (const [, path] of [...LISTS, ["stream", "/api/stream"]]) {
      expect((await mock.call(null, "GET", `${path}?environmentId=${envs.one}`)).status, path).toBe(404);
    }
  });
});
