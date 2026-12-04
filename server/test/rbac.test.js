import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_ORG_ID, MIGRATIONS, db, insertEnvironment, insertOrganization, saveUser } from "../lib/db.js";

// SPOOL-39 (CC-05, FR-19, Gate T2): per-organization roles, enforced server-side.
// These tests start the real server (index.js) as a separate process, so they check
// the routes exactly as they are wired, over plain HTTP like curl would. The server
// gets no mainframe settings and no server/.env: role checks run before any
// mainframe call, so a request that gets past them fails with "Mainframe connection
// is not configured" (500) instead of reaching a mainframe.

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const PASSWORD = "rbac-test-pass";
const DENIED = [401, 403];
let server;
let base;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startRealServer() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), SPOOLIFY_SECRET_KEY: randomBytes(32).toString("hex") };
  for (const key of Object.keys(env)) if (key.startsWith("MAINFRAME_")) delete env[key];
  // An empty working directory, so dotenv finds no .env to load.
  server = spawn(process.execPath, [join(serverDir, "index.js")], {
    cwd: mkdtempSync(join(tmpdir(), "spoolify-rbac-")),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start. ${output}`)), 10000);
    server.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("listening on port")) {
        clearTimeout(timeout);
        resolve();
      }
    });
    server.stderr.on("data", (chunk) => {
      output += chunk;
    });
    server.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited with ${code}. ${output}`));
    });
  });
}

// Sets up the user in the shared database file and returns a cookie for them.
async function loginAs(username, options) {
  saveUser(username, bcrypt.hashSync(PASSWORD, 4), options);
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie").split(";")[0];
}

function call(cookie, method, path, body) {
  const headers = cookie ? { cookie } : {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const JCL = "//HELLO JOB (ACCT),'TEST'\n//STEP1 EXEC PGM=IEFBR14\n";
const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();
const env = (name) => ({
  name,
  // Nothing listens here, so the registration check finds it unreachable at once.
  zosmfBaseUrl: "https://127.0.0.1:9",
  username: "Z12345",
  password: "Zosmf-Secret-42",
});

// Seeded straight into the database, since only operators can create them.
function seedScheduleAndChain() {
  const scheduleId = db
    .prepare(
      `INSERT INTO schedules (source, owner, name, jcl, run_at, enabled, created_at, environment_id)
       VALUES ('mainframe', 'OPER1', 'seeded', ?, ?, 0, ?, 'env_default')`
    )
    .run(JCL, inAnHour(), new Date().toISOString()).lastInsertRowid;
  const chainId = "00000000-0000-4000-8000-000000000001";
  db.prepare(
    `INSERT INTO chains (id, source, owner, status, created_at, environment_id)
     VALUES (?, 'mainframe', 'OPER1', 'running', ?, 'env_default')`
  ).run(chainId, new Date().toISOString());
  return { scheduleId, chainId };
}

// Every write route on the real server, with a request a permitted user could send.
function writeRoutes({ scheduleId, chainId, orgId }) {
  return {
    jobs: [
      ["POST", "/api/jobs", { jcl: JCL }],
      ["DELETE", "/api/jobs/JOB00001"],
    ],
    schedulesAndChains: [
      ["POST", "/api/schedules", { name: "nightly", jcl: JCL, runAt: inAnHour() }],
      ["PATCH", `/api/schedules/${scheduleId}`, { enabled: false }],
      ["DELETE", `/api/schedules/${scheduleId}`],
      ["POST", "/api/chains", { steps: [{ jcl: JCL }] }],
      ["POST", `/api/chains/${chainId}/cancel`],
    ],
    history: [["DELETE", "/api/history/999999"]],
    management: [
      ["POST", `/api/orgs/${orgId}/environments`, env("mgmt")],
      ["PATCH", "/api/users/OPER1", { role: "operator" }],
      ["POST", "/api/orgs", { name: "Another org" }],
    ],
  };
}

let ids;
let viewer;
let operator;
let admin;

beforeAll(async () => {
  await startRealServer();
  ids = { ...seedScheduleAndChain(), orgId: DEFAULT_ORG_ID };
  viewer = await loginAs("VIEW1", { role: "viewer" });
  operator = await loginAs("OPER1", { role: "operator" });
  admin = await loginAs("ADMIN1", { role: "admin" });
});

afterAll(() => {
  server?.kill();
});

describe("a viewer", () => {
  const routes = () => Object.values(writeRoutes(ids)).flat();

  it.each([
    ["POST", "/api/jobs"],
    ["DELETE", "/api/jobs/:id"],
    ["POST", "/api/schedules"],
    ["PATCH", "/api/schedules/:id"],
    ["DELETE", "/api/schedules/:id"],
    ["POST", "/api/chains"],
    ["POST", "/api/chains/:id/cancel"],
    ["DELETE", "/api/history/:id"],
    ["POST", "/api/orgs/:id/environments"],
    ["PATCH", "/api/users/:username"],
    ["POST", "/api/orgs"],
  ])("gets 403 from %s %s", async (method, pattern) => {
    const index = routes().findIndex(([m, path]) => m === method && pathMatches(pattern, path));
    const [, path, body] = routes()[index];
    const res = await call(viewer, method, path, body);
    expect(res.status).toBe(403);
  });

  it("changed nothing", async () => {
    const schedule = db.prepare("SELECT enabled FROM schedules WHERE id = ?").get(ids.scheduleId);
    expect(schedule).toEqual({ enabled: 0 });
    expect(db.prepare("SELECT status FROM chains WHERE id = ?").get(ids.chainId)).toEqual({ status: "running" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM environments WHERE name = 'mgmt'").get().n).toBe(0);
  });

  it("can still read", async () => {
    for (const path of ["/api/schedules", "/api/chains", "/api/history", `/api/orgs/${DEFAULT_ORG_ID}`]) {
      expect((await call(viewer, "GET", path)).status).toBe(200);
    }
    expect(await (await call(viewer, "GET", "/api/me")).json()).toEqual({
      username: "VIEW1",
      orgId: DEFAULT_ORG_ID,
      role: "viewer",
    });
  });
});

function pathMatches(pattern, path) {
  const regex = new RegExp(`^${pattern.replace(/:[a-z]+/g, "[^/]+")}$`);
  return regex.test(path);
}

describe("an operator", () => {
  it("gets past the role check on every job, schedule, chain and history route", async () => {
    const { jobs, schedulesAndChains, history } = writeRoutes(ids);
    const statuses = [];
    for (const [method, path, body] of [...jobs, ...schedulesAndChains, ...history]) {
      statuses.push([method, path, (await call(operator, method, path, body)).status]);
    }
    for (const [, , status] of statuses) expect(DENIED).not.toContain(status);
    // The job routes fail only at the (deliberately missing) mainframe connection.
    expect(statuses.slice(0, 2).map(([, , status]) => status)).toEqual([500, 500]);
    // Cancel gets 409 because the seeded chain was never started by this server's
    // runner; the history row doesn't exist. Both are past the role check.
    expect(statuses.slice(2).map(([, , status]) => status)).toEqual([201, 200, 204, 202, 409, 404]);
  });

  it.each([
    ["POST", "/api/orgs/org_default/environments", env("op")],
    ["PATCH", "/api/users/VIEW1", { role: "operator" }],
    ["POST", "/api/orgs", { name: "Operator org" }],
  ])("gets 403 from %s %s", async (method, path, body) => {
    expect((await call(operator, method, path, body)).status).toBe(403);
  });
});

describe("an admin", () => {
  it("registers an environment in their organization", async () => {
    const res = await call(admin, "POST", `/api/orgs/${DEFAULT_ORG_ID}/environments`, env("admin-env"));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ orgId: DEFAULT_ORG_ID, name: "admin-env", status: "unreachable" });
  });

  it("changes a role, which applies to the user's next request", async () => {
    await loginAs("PROMO", { role: "viewer" });
    const promo = await loginAs("PROMO");
    expect((await call(promo, "POST", "/api/schedules", { name: "x", jcl: JCL, runAt: inAnHour() })).status).toBe(403);

    const res = await call(admin, "PATCH", "/api/users/promo", { role: "operator" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: "PROMO", orgId: DEFAULT_ORG_ID, role: "operator" });
    expect((await call(promo, "POST", "/api/schedules", { name: "x", jcl: JCL, runAt: inAnHour() })).status).toBe(201);
  });

  it("can't leave the organization without an admin", async () => {
    const res = await call(admin, "PATCH", "/api/users/ADMIN1", { role: "operator" });
    expect(res.status).toBe(409);
    expect(await (await call(admin, "GET", "/api/me")).json()).toMatchObject({ role: "admin" });
  });

  it("gets 404 for a user who isn't in the organization, and 400 for a bad body", async () => {
    insertOrganization({ id: "org_elsewhere", name: "Elsewhere" });
    saveUser("OUTSIDER", bcrypt.hashSync(PASSWORD, 4), { orgId: "org_elsewhere" });
    expect((await call(admin, "PATCH", "/api/users/OUTSIDER", { role: "viewer" })).status).toBe(404);
    expect((await call(admin, "PATCH", "/api/users/NOBODY", { role: "viewer" })).status).toBe(404);
    expect((await call(admin, "PATCH", "/api/users/VIEW1", { role: "owner" })).status).toBe(400);
    expect((await call(admin, "PATCH", "/api/users/VIEW1", { role: "viewer", orgId: "org_elsewhere" })).status).toBe(
      400
    );
  });
});

describe("without a login", () => {
  it("every write route returns 401", async () => {
    for (const [method, path, body] of Object.values(writeRoutes(ids)).flat()) {
      expect((await call(null, method, path, body)).status, `${method} ${path}`).toBe(401);
    }
  });
});

describe("roles are per organization", () => {
  // SPLIT is an admin in org A and a viewer in org B.
  let split;

  beforeAll(async () => {
    insertOrganization({ id: "org_a", name: "A" });
    insertOrganization({ id: "org_b", name: "B" });
    saveUser("SPLIT", bcrypt.hashSync(PASSWORD, 4), { orgId: "org_b", role: "viewer" });
    split = await loginAs("SPLIT", { orgId: "org_a", role: "admin" });
    saveUser("BMEMBER", bcrypt.hashSync(PASSWORD, 4), { orgId: "org_b" });
    // Job and history routes act in an environment (SPOOL-40), so org B needs
    // one. Its credentials are never read: the role check comes first.
    insertEnvironment({
      id: "env_bonly",
      orgId: "org_b",
      name: "b-only",
      zosmfBaseUrl: "https://127.0.0.1:9",
      credentials: "unused",
      status: "unreachable",
      checkedAt: new Date().toISOString(),
    });
  });

  it("acting in org A, SPLIT is an admin there and a viewer in org B", async () => {
    expect(await (await call(split, "GET", "/api/me")).json()).toEqual({ username: "SPLIT", orgId: "org_a", role: "admin" });
    expect((await call(split, "POST", "/api/orgs/org_a/environments", env("a-env"))).status).toBe(201);
    expect((await call(split, "POST", "/api/orgs/org_b/environments", env("b-env"))).status).toBe(403);
    // Past the role check: the job goes to org A's environment, whose mainframe
    // (nothing listens there) can't be reached.
    expect((await call(split, "POST", "/api/jobs", { jcl: JCL })).status).toBe(502);
    // PATCH works in the org SPLIT acts in, not in org B.
    expect((await call(split, "PATCH", "/api/users/BMEMBER", { role: "viewer" })).status).toBe(404);
  });

  it("acting in org B, the same user is only a viewer", async () => {
    saveUser("SPLIT", bcrypt.hashSync(PASSWORD, 4), { orgId: "org_b" });
    expect(await (await call(split, "GET", "/api/me")).json()).toEqual({ username: "SPLIT", orgId: "org_b", role: "viewer" });
    expect((await call(split, "POST", "/api/jobs", { jcl: JCL })).status).toBe(403);
    expect((await call(split, "DELETE", "/api/history/1")).status).toBe(403);
    expect((await call(split, "PATCH", "/api/users/BMEMBER", { role: "viewer" })).status).toBe(403);
    expect((await call(split, "POST", "/api/orgs/org_b/environments", env("b-env"))).status).toBe(403);
    // Still an admin in org A, which the path names.
    expect((await call(split, "POST", "/api/orgs/org_a/environments", env("a-env-2"))).status).toBe(201);
  });

  it("a user who isn't in org B gets 404 for it, not 403", async () => {
    expect((await call(admin, "GET", "/api/orgs/org_b")).status).toBe(404);
    expect((await call(admin, "POST", "/api/orgs/org_b/environments", env("x"))).status).toBe(404);
  });
});

describe("migration 7", () => {
  it("makes every existing user an operator of their organization", () => {
    const file = join(mkdtempSync(join(tmpdir(), "spoolify-m7-")), "v6.db");
    const old = new Database(file);
    old.pragma("foreign_keys = ON");
    for (const sql of MIGRATIONS.slice(0, 6)) old.exec(sql);
    old.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org_two', 'Two', 'now')`);
    old.exec(`INSERT INTO users (username, password_hash, created_at) VALUES ('OLD1', 'h', 'now')`);
    old.exec(`INSERT INTO users (username, password_hash, created_at, org_id) VALUES ('OLD2', 'h', 'now', 'org_two')`);
    old.exec(MIGRATIONS[6]);
    expect(old.prepare("SELECT username, org_id, role FROM org_members ORDER BY username").all()).toEqual([
      { username: "OLD1", org_id: DEFAULT_ORG_ID, role: "operator" },
      { username: "OLD2", org_id: "org_two", role: "operator" },
    ]);
    old.close();
  });
});
