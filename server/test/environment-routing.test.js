import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ORG_ID,
  db,
  getEnvironment,
  insertEnvironment,
  insertOrganization,
  insertSchedule,
  saveUser,
} from "../lib/db.js";
import { MIGRATIONS } from "../lib/migrations.js";
import { encryptCredentials } from "../lib/environments.js";
import { createScheduler } from "../lib/scheduler.js";

// SPOOL-40 (CC-06, FR-20, PRD §9.5): jobs, schedules, chains, history and the job
// stream are scoped to one environment. The real server (index.js) runs in this
// process against a fake z/OSMF. Only the Zowe SDK is replaced, and the fake
// keeps each host's jobs apart, so every environment is its own mainframe and the
// test can see which one each call reached. dotenv is stubbed so server/.env is
// never read; no real mainframe is called.

const zosmf = vi.hoisted(() => ({ hosts: new Map(), calls: [], next: 1 }));
vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => {
  const jobsOn = (session) => {
    const host = session.ISession.hostname;
    if (!zosmf.hosts.has(host)) zosmf.hosts.set(host, new Map());
    return zosmf.hosts.get(host);
  };
  const call = (name, session) => zosmf.calls.push({ name, host: session.ISession.hostname });
  // What z/OSMF answers for a job it doesn't have: HTTP 400, category 6, reason 10.
  const unknownJob = () =>
    Object.assign(new Error("No job"), { errorCode: "400", causeErrors: JSON.stringify({ category: 6, reason: 10 }) });
  return {
    SubmitJobs: {
      submitJcl: vi.fn(async (session, jcl) => {
        call("submit", session);
        const jobname = /^\/\/(\S+)\s+JOB/m.exec(jcl)[1].toUpperCase();
        const job = { jobname, jobid: `JOB${String(zosmf.next++).padStart(5, "0")}`, owner: "Z1", status: "INPUT" };
        jobsOn(session).set(job.jobid, job);
        return { ...job };
      }),
    },
    GetJobs: {
      // Every job finishes with CC 0000 the first time it is looked up by ID.
      getStatus: vi.fn(async (session, jobname, jobid) => {
        call("getStatus", session);
        const job = jobsOn(session).get(jobid);
        if (!job) throw unknownJob();
        Object.assign(job, { status: "OUTPUT", retcode: "CC 0000" });
        return { ...job };
      }),
      getJobsByParameters: vi.fn(async (session) => {
        call("list", session);
        return [...jobsOn(session).values()].map((job) => ({ ...job }));
      }),
    },
    CancelJobs: { cancelJob: vi.fn() },
  };
});

const PASSWORD = "routing-pass-123";
const JCL = (name = "HELLO") => `//${name} JOB (ACCT),'TEST'\n//STEP1 EXEC PGM=IEFBR14\n`;
const A = "env_a1";
const B = "env_b1";
const HOST = { [A]: "a.zosmf.test", [B]: "b.zosmf.test", env_default: "default.zosmf.test" };
let base;
const cookies = {};

async function registerEnvironment(id, orgId, name) {
  await insertEnvironment({
    id,
    orgId,
    name,
    zosmfBaseUrl: `https://${HOST[id]}`,
    credentials: encryptCredentials(id, { username: "Z1", password: "secret" }),
    status: "healthy",
    checkedAt: new Date().toISOString(),
  });
}

async function login(username) {
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie").split(";")[0];
}

function call(who, method, path, body) {
  const headers = who ? { cookie: cookies[who] } : {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function json(who, method, path, body, status) {
  const res = await call(who, method, path, body);
  const data = res.status === 204 ? null : await res.json();
  expect(res.status, `${method} ${path}: ${JSON.stringify(data)}`).toBe(status);
  return data;
}

const hostsCalled = (name) => [...new Set(zosmf.calls.filter((c) => c.name === name).map((c) => c.host))];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(100);
  }
}

beforeAll(async () => {
  const port = 41000 + Math.floor(Math.random() * 2000);
  base = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    PORT: String(port),
    JOB_POLL_MS: "500",
    SPOOLIFY_SECRET_KEY: "cd".repeat(32),
    // Becomes env_default, the default organization's only environment.
    MAINFRAME_HOST: HOST.env_default,
    MAINFRAME_USER: "Z1",
    MAINFRAME_PASSWORD: "secret",
  });

  // Org X has two environments, A and B. Org Y has none of them.
  await insertOrganization({ id: "org_x", name: "X" });
  await insertOrganization({ id: "org_y", name: "Y" });
  await registerEnvironment(A, "org_x", "a");
  await registerEnvironment(B, "org_x", "b");
  const hash = bcrypt.hashSync(PASSWORD, 4);
  await saveUser("OPX", hash, { orgId: "org_x", role: "operator" });
  await saveUser("VIEWX", hash, { orgId: "org_x", role: "viewer" });
  await saveUser("OPY", hash, { orgId: "org_y", role: "operator" });
  // MULTI acts in the default organization, and is also an operator in org X.
  await saveUser("MULTI", hash, { orgId: "org_x", role: "operator" });
  await saveUser("MULTI", hash, { orgId: DEFAULT_ORG_ID, role: "operator" });
  await saveUser("OPDEF", hash, { role: "operator" });
  // MIXED acts in the default organization as an operator, but is only a viewer in org X.
  await saveUser("MIXED", hash, { orgId: "org_x", role: "viewer" });
  await saveUser("MIXED", hash, { orgId: DEFAULT_ORG_ID, role: "operator" });

  await import("../index.js");
  await waitFor(async () => {
    try {
      return (await fetch(`${base}/api/health`)).ok && (await getEnvironment("env_default")) !== null;
    } catch {
      return false;
    }
  }, "the real server and its default environment");
  for (const user of ["OPX", "VIEWX", "OPY", "MULTI", "OPDEF", "MIXED"]) cookies[user] = await login(user);
}, 30000);

afterAll(() => {
  delete process.env.JOB_POLL_MS;
});

describe("jobs", () => {
  it("a job submitted to environment A runs there and is only seen there", async () => {
    zosmf.calls.length = 0;
    const job = await json("OPX", "POST", "/api/jobs", { jcl: JCL("ONLYA"), environmentId: A }, 201);
    expect(job).toMatchObject({ name: "ONLYA", owner: "OPX", environmentId: A });
    expect(hostsCalled("submit")).toEqual([HOST[A]]);

    const inA = await json("OPX", "GET", `/api/jobs?environmentId=${A}`, undefined, 200);
    expect(inA.map((j) => j.id)).toContain(job.id);
    expect(inA.every((j) => j.environmentId === A)).toBe(true);
    expect(await json("OPX", "GET", `/api/jobs?environmentId=${B}`, undefined, 200)).toEqual([]);

    await json("OPX", "GET", `/api/jobs/${job.id}?environmentId=${B}`, undefined, 404);
    await json("OPX", "GET", `/api/jobs/${job.id}/files?environmentId=${B}`, undefined, 404);
    await json("OPX", "DELETE", `/api/jobs/${job.id}?environmentId=${B}`, undefined, 404);
    expect(await json("OPX", "GET", `/api/jobs/${job.id}?environmentId=${A}`, undefined, 200)).toMatchObject({
      id: job.id,
      environmentId: A,
    });

    const historyA = await json("OPX", "GET", `/api/history?environmentId=${A}`, undefined, 200);
    expect(historyA.map((h) => [h.id, h.environmentId])).toContainEqual([job.id, A]);
    expect(await json("OPX", "GET", `/api/history?environmentId=${B}`, undefined, 200)).toEqual([]);
    const [entry] = historyA.filter((h) => h.id === job.id);
    await json("OPX", "GET", `/api/history/${entry.historyId}?environmentId=${B}`, undefined, 404);
    await json("OPX", "DELETE", `/api/history/${entry.historyId}?environmentId=${B}`, undefined, 404);
    expect(await db.get("SELECT org_id, environment_id FROM job_history WHERE id = ?", [entry.historyId])).toEqual({
      org_id: "org_x",
      environment_id: A,
    });
  });

  it("needs environmentId when the organization has more than one environment", async () => {
    const res = await json("OPX", "POST", "/api/jobs", { jcl: JCL() }, 400);
    expect(res.error).toMatch(/environmentId is required/);
    await json("OPX", "GET", "/api/jobs", undefined, 400);
    await json("OPX", "GET", "/api/history", undefined, 400);
  });

  it("checks the role in the environment's organization, not the user's active one", async () => {
    // VIEWX is only a viewer in org X.
    await json("VIEWX", "POST", "/api/jobs", { jcl: JCL(), environmentId: A }, 403);
    // MULTI acts in the default organization, and is an operator in org X.
    const job = await json("MULTI", "POST", "/api/jobs", { jcl: JCL("MULTI"), environmentId: B }, 201);
    expect(job.environmentId).toBe(B);
    expect(await db.get("SELECT org_id FROM job_history WHERE api_id = ?", [job.id])).toEqual({ org_id: "org_x" });
    // MIXED is an operator where they act, but only a viewer in org X.
    await json("MIXED", "POST", "/api/jobs", { jcl: JCL(), environmentId: A }, 403);
    await json("MIXED", "POST", "/api/schedules", { jcl: JCL(), cron: "0 2 * * *", environmentId: A }, 403);
    await json("MIXED", "POST", "/api/chains", { steps: [JCL()], environmentId: A }, 403);
    await json("MIXED", "POST", "/api/jobs", { jcl: JCL("MIXDEF") }, 201);
  });

  it("answers 404 for an environment the caller can't see, and 400 for a malformed one", async () => {
    // OPY is in org Y only; anonymous callers see only the default organization.
    await json("OPY", "POST", "/api/jobs", { jcl: JCL(), environmentId: A }, 404);
    await json("OPY", "GET", `/api/jobs?environmentId=${A}`, undefined, 404);
    await json(null, "GET", `/api/jobs?environmentId=${A}`, undefined, 404);
    await json(null, "GET", `/api/history?environmentId=${A}`, undefined, 404);
    await json(null, "GET", `/api/stream?environmentId=${A}`, undefined, 404);
    await json("OPX", "GET", "/api/jobs?environmentId=env_nosuch", undefined, 404);
    await json("OPX", "GET", `/api/jobs?environmentId=${A}&environmentId=${B}`, undefined, 400);
    await json("OPX", "POST", "/api/jobs", { jcl: JCL(), environmentId: 42 }, 400);
    // Without a login, a write is 401 before anything about the environment.
    await json(null, "POST", "/api/jobs", { jcl: JCL(), environmentId: "env_nosuch" }, 401);
    // OPY's organization has no environment at all.
    expect((await json("OPY", "GET", "/api/schedules", undefined, 409)).error).toMatch(/no environment/);
  });
});

describe("single-environment behavior is unchanged (NFR-01)", () => {
  it("uses the organization's only environment when environmentId is left out", async () => {
    zosmf.calls.length = 0;
    const job = await json("OPDEF", "POST", "/api/jobs", { jcl: JCL("PLAIN") }, 201);
    expect(job.environmentId).toBe("env_default");
    expect(hostsCalled("submit")).toEqual([HOST.env_default]);

    // Reads without a login see the default organization's environment, as before.
    expect((await json(null, "GET", "/api/jobs", undefined, 200)).map((j) => j.id)).toContain(job.id);
    expect((await json(null, "GET", "/api/history", undefined, 200)).map((h) => h.id)).toContain(job.id);
    expect(await json(null, "GET", `/api/jobs/${job.id}`, undefined, 200)).toMatchObject({ id: job.id });

    const schedule = await json(
      "OPDEF",
      "POST",
      "/api/schedules",
      { jcl: JCL("NIGHTLY"), cron: "0 2 * * *" },
      201
    );
    expect(schedule.environmentId).toBe("env_default");
    expect((await json(null, "GET", "/api/schedules", undefined, 200)).map((s) => s.id)).toContain(schedule.id);
    await json("OPDEF", "DELETE", `/api/schedules/${schedule.id}`, undefined, 204);
  });
});

describe("schedules", () => {
  it("a schedule created against environment A fires against A, never B", async () => {
    zosmf.calls.length = 0;
    const runAt = new Date(Date.now() + 1000).toISOString();
    const schedule = await json("OPX", "POST", "/api/schedules", { jcl: JCL("SCHEDA"), runAt, environmentId: A }, 201);
    expect(schedule.environmentId).toBe(A);

    expect(await json("OPX", "GET", `/api/schedules?environmentId=${B}`, undefined, 200)).toEqual([]);
    await json("OPX", "GET", `/api/schedules/${schedule.id}?environmentId=${B}`, undefined, 404);
    await json("OPX", "GET", `/api/schedules/${schedule.id}/history?environmentId=${B}`, undefined, 404);
    await json("OPX", "PATCH", `/api/schedules/${schedule.id}?environmentId=${B}`, { enabled: false }, 404);
    await json("OPX", "DELETE", `/api/schedules/${schedule.id}?environmentId=${B}`, undefined, 404);

    await waitFor(
      async () => (await json("OPX", "GET", `/api/schedules/${schedule.id}?environmentId=${A}`, undefined, 200)).lastJobId,
      "the schedule to fire"
    );
    expect(hostsCalled("submit")).toEqual([HOST[A]]);
    const history = await json("OPX", "GET", `/api/schedules/${schedule.id}/history?environmentId=${A}`, undefined, 200);
    expect(history.map((h) => h.environmentId)).toEqual([A]);
  });

  it("after a restart, each schedule is re-armed in its own environment", async () => {
    // The scheduler on its own, as index.js builds it, over rows a previous
    // process left behind: one overdue one-off in each environment.
    const source = "routing-restart";
    const past = new Date(Date.now() - 60_000).toISOString();
    await insertSchedule({ name: "IN-A", jcl: JCL(), runAt: past, environmentId: A, orgId: "org_x" }, source);
    await insertSchedule({ name: "IN-B", jcl: JCL(), runAt: past, environmentId: B, orgId: "org_x" }, source);
    const submit = vi.fn(async () => ({ id: "X-JOB00001" }));
    await createScheduler({ source, submit }).start();
    await waitFor(() => submit.mock.calls.length === 2, "both overdue schedules to fire");
    const fired = {};
    for (const [, tags] of submit.mock.calls) {
      const { name } = await db.get("SELECT name FROM schedules WHERE id = ?", [tags.scheduleId]);
      fired[name] = tags.environmentId;
    }
    expect(fired).toEqual({ "IN-A": A, "IN-B": B });
  });
});

describe("chains", () => {
  it("a chain started in environment A submits and follows every step in A, never B", async () => {
    zosmf.calls.length = 0;
    const chain = await json(
      "OPX",
      "POST",
      "/api/chains",
      { steps: [JCL("STEP1"), JCL("STEP2")], environmentId: A },
      202
    );
    expect(chain.environmentId).toBe(A);
    expect(await json("OPX", "GET", `/api/chains?environmentId=${B}`, undefined, 200)).toEqual([]);
    await json("OPX", "GET", `/api/chains/${chain.id}?environmentId=${B}`, undefined, 404);
    await json("OPX", "GET", `/api/chains/${chain.id}/history?environmentId=${B}`, undefined, 404);
    await json("OPX", "POST", `/api/chains/${chain.id}/cancel?environmentId=${B}`, undefined, 404);

    await waitFor(
      async () => (await json("OPX", "GET", `/api/chains/${chain.id}?environmentId=${A}`, undefined, 200)).status === "succeeded",
      "the chain to finish"
    );
    expect(hostsCalled("submit")).toEqual([HOST[A]]);
    expect(hostsCalled("getStatus")).toEqual([HOST[A]]);
    const history = await json("OPX", "GET", `/api/chains/${chain.id}/history?environmentId=${A}`, undefined, 200);
    expect(history.map((h) => [h.chainStep, h.environmentId])).toEqual([
      [0, A],
      [1, A],
    ]);
  });
});

describe("the job stream", () => {
  async function listen(environmentId) {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/stream?environmentId=${environmentId}`, {
      headers: { cookie: cookies.OPX },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body.getReader();
    const listener = { text: "", close: () => controller.abort() };
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          listener.text += new TextDecoder().decode(value);
        }
      } catch {
        // aborted
      }
    })();
    return listener;
  }

  it("sends environment A's jobs only to A's listeners", async () => {
    const a = await listen(A);
    const b = await listen(B);
    await wait(700); // both streams have taken their first look
    const job = await json("OPX", "POST", "/api/jobs", { jcl: JCL("STREAMA"), environmentId: A }, 201);
    await wait(1500); // three more polls of each environment
    a.close();
    b.close();
    expect(a.text).toContain(job.id);
    expect(b.text).not.toContain(job.id);
    expect(b.text).not.toContain("data: ");
  });
});

describe("migration 8", () => {
  function migrate(setup) {
    const old = new Database(join(mkdtempSync(join(tmpdir(), "spoolify-m8-")), "v7.db"));
    for (const sql of MIGRATIONS.slice(0, 7)) old.exec(sql);
    setup(old);
    old.exec(MIGRATIONS[7]);
    const rows = ["schedules", "chains", "job_history"].map((table) =>
      old.prepare(`SELECT org_id, environment_id FROM ${table} ORDER BY org_id`).all()
    );
    old.close();
    return rows;
  }

  function addRows(old, orgId) {
    old.prepare(
      `INSERT INTO schedules (source, name, jcl, cron_expression, created_at, org_id) VALUES ('mainframe', 'S', 'j', '0 0 * * *', 't', ?)`
    ).run(orgId);
    old.prepare(`INSERT INTO chains (id, source, status, created_at, org_id) VALUES (?, 'mainframe', 'succeeded', 't', ?)`).run(
      `c-${orgId}`,
      orgId
    );
    old.prepare(
      `INSERT INTO job_history (api_id, job_id, name, owner, status, jcl, source, submitted_at, org_id)
       VALUES ('J-JOB1', 'JOB1', 'J', 'U', 'OUTPUT', 'j', 'mainframe', 't', ?)`
    ).run(orgId);
  }

  it("puts default-organization rows in env_default, and other organizations' rows in no environment", () => {
    const tables = migrate((old) => {
      old.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org_two', 'Two', 't')`);
      addRows(old, DEFAULT_ORG_ID);
      addRows(old, "org_two");
    });
    for (const rows of tables) {
      expect(rows).toEqual([
        { org_id: DEFAULT_ORG_ID, environment_id: "env_default" },
        { org_id: "org_two", environment_id: null },
      ]);
    }
  });

  it("uses each organization's first environment when it already has one", () => {
    const tables = migrate((old) => {
      old.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org_two', 'Two', 't')`);
      const env = (id, orgId, created) =>
        old.exec(
          `INSERT INTO environments (id, org_id, name, zosmf_base_url, credentials, status, last_checked_at, created_at)
           VALUES ('${id}', '${orgId}', '${id}', 'https://x', 'c', 'healthy', 't', '${created}')`
        );
      env("env_first", DEFAULT_ORG_ID, "2026-01-01");
      env("env_later", DEFAULT_ORG_ID, "2026-02-01");
      env("env_two", "org_two", "2026-01-01");
      addRows(old, DEFAULT_ORG_ID);
      addRows(old, "org_two");
    });
    for (const rows of tables) {
      expect(rows).toEqual([
        { org_id: DEFAULT_ORG_ID, environment_id: "env_first" },
        { org_id: "org_two", environment_id: "env_two" },
      ]);
    }
  });
});
