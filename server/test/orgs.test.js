import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { currentUser, login } from "../lib/auth.js";
import {
  DEFAULT_ORG_ID,
  db,
  insertChain,
  insertSchedule,
  recordSubmitted,
  saveUser,
} from "../lib/db.js";
import { MIGRATIONS } from "../lib/migrations.js";
import {
  MAX_FAILED_CHECKS,
  createEnvironmentStore,
  decryptCredentials,
  encryptCredentials,
  ensureDefaultEnvironment,
  probeZosmf,
  startHealthChecks,
} from "../lib/environments.js";
import { createOrgRouter } from "../routes/org-routes.js";
import { DEFAULT_SCOPE } from "./fixtures/scope.js";

// SPOOL-38 (CC-04, FR-17/18): organizations and environments, the migration of
// an existing install into the default organization, credentials at rest, and
// environment health checks. Real z/OSMF endpoints are replaced by local fake
// ones; no test here talks to a mainframe.

const PASSWORD = "org-test-pass";
const ENV_PASSWORD = "Zosmf-Secret-42";
const ENV_FIELDS = ["id", "orgId", "name", "zosmfBaseUrl", "status", "lastCheckedAt"];
const openServers = [];

process.env.SPOOLIFY_SECRET_KEY = randomBytes(32).toString("hex");

afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    openServers.push(server);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// A fake z/OSMF that accepts one user and password on its jobs API.
async function fakeZosmf({ user, password, status } = {}) {
  const server = http.createServer((req, res) => {
    if (status) {
      res.writeHead(status).end();
      return;
    }
    const expected = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    const ok = req.url.startsWith("/zosmf/restjobs/jobs") && req.headers.authorization === expected;
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" }).end(ok ? "[]" : "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  openServers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

// The real server's wiring: real login and currentUser, the DB store, and a
// probe the test controls (index.js uses probeZosmf).
let probeResult = "healthy";
const probe = vi.fn(async () => probeResult);
const store = createEnvironmentStore({ probe });
const app = express();
app.use(express.json());
app.use(cookieParser());
app.post("/api/login", login);
app.use(createOrgRouter(store, { currentUser }));
const server = await listen(app);
const base = `http://127.0.0.1:${server.address().port}`;

async function loginAs(username, options) {
  await saveUser(username, bcrypt.hashSync(PASSWORD, 4), options);
  const agent = request.agent(base);
  await agent.post("/api/login").send({ username, password: PASSWORD }).expect(200);
  return agent;
}

const admin = await loginAs("PADMIN", { platformAdmin: true });
const member = await loginAs("MEMBER");

const validEnv = (overrides = {}) => ({
  name: "dev",
  zosmfBaseUrl: "https://zosmf.example.com:10443",
  username: "z12345",
  password: ENV_PASSWORD,
  ...overrides,
});

beforeEach(() => {
  probeResult = "healthy";
  probe.mockClear();
});

describe("POST /api/orgs", () => {
  it("creates an organization for a platform admin", async () => {
    const res = await admin.post("/api/orgs").send({ name: "  Acme Insurance " }).expect(201);
    expect(Object.keys(res.body).sort()).toEqual(["aiEnabled", "createdAt", "id", "name"]);
    expect(res.body).toMatchObject({ id: expect.stringMatching(/^org_[0-9a-f]{8}$/), name: "Acme Insurance" });
    expect(res.headers.location).toBe(`/api/orgs/${res.body.id}`);
    expect(Date.parse(res.body.createdAt)).not.toBeNaN();
  });

  it("needs a login, then platform admin", async () => {
    await request(base).post("/api/orgs").send({ name: "X" }).expect(401);
    await member.post("/api/orgs").send({ name: "X" }).expect(403);
  });

  it("rejects bad bodies", async () => {
    await admin.post("/api/orgs").send({ name: "" }).expect(400);
    await admin.post("/api/orgs").send({ name: "x".repeat(101) }).expect(400);
    await admin.post("/api/orgs").send({ name: "Acme", id: "org_mine" }).expect(400);
    await admin.post("/api/orgs").set("Content-Type", "text/plain").send("Acme").expect(415);
  });
});

describe("GET /api/orgs", () => {
  it("returns only visible organizations and the caller's role in each", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Discovery test" }).expect(201);
    const { body: visible } = await member.get("/api/orgs").expect(200);
    expect(visible.map(({ id }) => id)).toEqual([DEFAULT_ORG_ID]);
    expect(visible[0].role).toBeDefined();
    const { body: all } = await admin.get("/api/orgs").expect(200);
    expect(all).toContainEqual({ ...org, role: null });
    await request(base).get("/api/orgs").expect(401);
  });
});

describe("GET /api/orgs/:id", () => {
  it("shows members their own organization and admins any", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Beta" }).expect(201);
    const { body: own } = await member.get(`/api/orgs/${DEFAULT_ORG_ID}`).expect(200);
    expect(own).toMatchObject({ id: DEFAULT_ORG_ID, name: "Default" });
    expect((await admin.get(`/api/orgs/${org.id}`).expect(200)).body).toEqual(org);
  });

  it("answers 404, not 403, for another organization, so IDs don't leak", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Gamma" }).expect(201);
    await member.get(`/api/orgs/${org.id}`).expect(404);
    await member.get(`/api/orgs/${org.id}/environments`).expect(404);
    await admin.get("/api/orgs/org_missing").expect(404);
    await admin.get("/api/orgs/not-an-id").expect(404);
    await request(base).get(`/api/orgs/${DEFAULT_ORG_ID}`).expect(401);
  });
});

describe("POST /api/orgs/:id/environments", () => {
  it("registers an environment with its checked status, and no credentials in the response", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Env Org" }).expect(201);
    const res = await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv()).expect(201);
    expect(Object.keys(res.body).sort()).toEqual([...ENV_FIELDS].sort());
    expect(res.body).toMatchObject({
      id: expect.stringMatching(/^env_[0-9a-f]{8}$/),
      orgId: org.id,
      name: "dev",
      zosmfBaseUrl: "https://zosmf.example.com:10443",
      status: "healthy",
    });
    expect(probe).toHaveBeenCalledWith("https://zosmf.example.com:10443", {
      username: "Z12345",
      password: ENV_PASSWORD,
    });
    expect(res.text).not.toContain(ENV_PASSWORD);
    expect(res.text).not.toContain("Z12345");
  });

  it("flags an environment that fails its first check", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Flag Org" }).expect(201);
    probeResult = "unreachable";
    const down = await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv({ name: "down" })).expect(201);
    probeResult = "auth_failed";
    const denied = await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv({ name: "denied" })).expect(201);
    expect([down.body.status, denied.body.status]).toEqual(["unreachable", "auth_failed"]);
  });

  it("stores credentials encrypted, bound to the environment", async () => {
    const { body: env } = await admin
      .post(`/api/orgs/${DEFAULT_ORG_ID}/environments`)
      .send(validEnv({ name: "enc" }))
      .expect(201);
    const { credentials } = await db.get("SELECT credentials FROM environments WHERE id = ?", [env.id]);
    expect(credentials).not.toContain(ENV_PASSWORD);
    expect(credentials).not.toContain("Z12345");
    expect(decryptCredentials(env.id, credentials)).toEqual({ username: "Z12345", password: ENV_PASSWORD });
    // Copied onto another row, the ciphertext no longer decrypts.
    expect(() => decryptCredentials("env_other", credentials)).toThrow();
  });

  it("refuses to store credentials without SPOOLIFY_SECRET_KEY", async () => {
    const key = process.env.SPOOLIFY_SECRET_KEY;
    delete process.env.SPOOLIFY_SECRET_KEY;
    try {
      const res = await admin.post(`/api/orgs/${DEFAULT_ORG_ID}/environments`).send(validEnv({ name: "nokey" }));
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/SPOOLIFY_SECRET_KEY/);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      process.env.SPOOLIFY_SECRET_KEY = key;
    }
  });

  it("is platform-admin only, and 404s an unknown organization", async () => {
    await request(base).post(`/api/orgs/${DEFAULT_ORG_ID}/environments`).send(validEnv()).expect(401);
    await member.post(`/api/orgs/${DEFAULT_ORG_ID}/environments`).send(validEnv()).expect(403);
    await admin.post("/api/orgs/org_missing/environments").send(validEnv()).expect(404);
  });

  it("rejects bad fields before checking anything", async () => {
    const url = `/api/orgs/${DEFAULT_ORG_ID}/environments`;
    for (const bad of [
      { zosmfBaseUrl: "http://zosmf.example.com" },
      { zosmfBaseUrl: "https://user:pw@zosmf.example.com" },
      { zosmfBaseUrl: "https://zosmf.example.com/zosmf" },
      { zosmfBaseUrl: "not a url" },
      { username: "TOOLONGID9" },
      { password: "" },
      { name: " " },
      { orgId: "org_other" },
    ]) {
      await admin.post(url).send(validEnv(bad)).expect(400);
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("answers 409 for a duplicate name in the same organization only", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Dup Org" }).expect(201);
    await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv({ name: "prod" })).expect(201);
    await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv({ name: "prod" })).expect(409);
    const { body: other } = await admin.post("/api/orgs").send({ name: "Dup Org 2" }).expect(201);
    await admin.post(`/api/orgs/${other.id}/environments`).send(validEnv({ name: "prod" })).expect(201);
  });
});

describe("GET /api/orgs/:id/environments", () => {
  it("lists only that organization's environments, never with credentials", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "List Org" }).expect(201);
    const created = [];
    for (const name of ["dev", "prod"]) {
      created.push((await admin.post(`/api/orgs/${org.id}/environments`).send(validEnv({ name })).expect(201)).body);
    }
    const res = await admin.get(`/api/orgs/${org.id}/environments`).expect(200);
    expect(res.body).toEqual(created);
    expect(res.text).not.toContain(ENV_PASSWORD);
    expect(res.text).not.toMatch(/credentials|password/i);

    const own = await member.get(`/api/orgs/${DEFAULT_ORG_ID}/environments`).expect(200);
    expect(own.body.every((env) => env.orgId === DEFAULT_ORG_ID)).toBe(true);
    expect(own.text).not.toContain(ENV_PASSWORD);
  });
});

describe("orgId on rows", () => {
  // SPOOL-40: a row belongs to the environment it was created in and that
  // environment's organization, whatever the owner's active organization is.
  it("comes from the environment the row was created in, and is never guessed", async () => {
    const { body: org } = await admin.post("/api/orgs").send({ name: "Row Org" }).expect(201);
    await saveUser("ROWUSER", bcrypt.hashSync(PASSWORD, 4));
    const jcl = "//ROWJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14";
    const job = { id: "ROWJOB-JOB00001", jobId: "JOB00001", name: "ROWJOB", status: "INPUT", returnCode: null };
    const scope = { environmentId: "env_rowenv", orgId: org.id };

    await recordSubmitted({ ...job, owner: "ROWUSER" }, jcl, "orgs-test", scope);
    await recordSubmitted({ ...job, owner: "NOUSER" }, jcl, "orgs-test", DEFAULT_SCOPE);
    const history = await db.all("SELECT owner, org_id, environment_id FROM job_history WHERE source = 'orgs-test' ORDER BY id");
    expect(history).toEqual([
      { owner: "ROWUSER", org_id: org.id, environment_id: "env_rowenv" },
      { owner: "NOUSER", org_id: DEFAULT_ORG_ID, environment_id: "env_default" },
    ]);

    const schedule = await insertSchedule({ owner: "ROWUSER", name: "S", jcl, cron: "0 0 * * *", ...scope }, "orgs-test");
    expect([schedule.org_id, schedule.environment_id]).toEqual([org.id, "env_rowenv"]);
    await insertChain({ id: "chain-orgs-test", owner: "ROWUSER", steps: [{ name: "A", jcl }], ...scope }, "orgs-test");
    expect(await db.get("SELECT org_id, environment_id FROM chains WHERE id = 'chain-orgs-test'")).toEqual({
      org_id: org.id,
      environment_id: "env_rowenv",
    });
  });

  it("can only be set to an organization that exists", async () => {
    await expect(async () => await saveUser("BADORG", "hash", { orgId: "org_missing" })).rejects.toThrow(/No organization/);
  });
});

describe("migrating an existing install (NFR-01)", () => {
  it("moves every row into the default organization without losing any", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "spoolify-migrate-")), "old.db");
    const old = new Database(path);
    for (const sql of MIGRATIONS.slice(0, 5)) old.exec(sql);
    old.pragma("user_version = 5");
    old.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('OLDUSER', 'h', 't')").run();
    old
      .prepare(
        `INSERT INTO schedules (source, owner, name, jcl, cron_expression, created_at)
         VALUES ('mainframe', 'OLDUSER', 'NIGHTLY', '//J JOB', '0 0 * * *', 't')`
      )
      .run();
    old.prepare("INSERT INTO chains (id, source, owner, status, created_at) VALUES ('c1', 'mainframe', 'OLDUSER', 'succeeded', 't')").run();
    old.prepare("INSERT INTO chain_steps (chain_id, step, name, jcl, state) VALUES ('c1', 0, 'S', '//J JOB', 'succeeded')").run();
    old
      .prepare(
        `INSERT INTO job_history (api_id, job_id, name, owner, status, jcl, source, submitted_at, schedule_id, chain_id, chain_step)
         VALUES ('J-JOB1', 'JOB1', 'J', 'OLDUSER', 'OUTPUT', '//J JOB', 'mainframe', 't', 1, 'c1', 0)`
      )
      .run();
    const before = Object.fromEntries(
      ["users", "schedules", "chains", "chain_steps", "job_history"].map((table) => [
        table,
        old.prepare(`SELECT * FROM ${table}`).all(),
      ])
    );
    old.close();

    const { SPOOLIFY_DB, DATABASE_URL } = process.env;
    process.env.SPOOLIFY_DB = path;
    delete process.env.DATABASE_URL;
    vi.resetModules();
    try {
      const migrated = await import("../lib/db.js");
      expect(await migrated.getOrganization(DEFAULT_ORG_ID)).toMatchObject({ id: DEFAULT_ORG_ID, name: "Default", ai_enabled: 0 });
      for (const [table, rows] of Object.entries(before)) {
        const after = await migrated.db.all(`SELECT * FROM ${table}`);
        // Migration 8 (SPOOL-40) puts them in env_default, the environment the
        // real server then creates from server/.env.
        const withOrg =
          table === "chain_steps"
            ? rows
            : rows.map((row) => ({
                ...row,
                org_id: DEFAULT_ORG_ID,
                ...(table === "users" ? {} : { environment_id: "env_default" }),
              }));
        // Columns later migrations add, with the value an old row gets.
        const added = { users: { platform_admin: 0 }, job_history: { callback_url: null, id_reused: 0 } }[table];
        const expected = withOrg.map((row) => ({ ...row, ...added }));
        expect(after, table).toEqual(expected);
      }
      await migrated.db.close();
      const file = new Database(path);
      expect(file.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      file.close();
    } finally {
      process.env.SPOOLIFY_DB = SPOOLIFY_DB;
      if (DATABASE_URL) process.env.DATABASE_URL = DATABASE_URL;
      vi.resetModules();
    }
  });

  it("turns server/.env's mainframe into the default organization's environment, once", async () => {
    const saved = { ...process.env };
    await db.run("DELETE FROM environments WHERE org_id = ?", [DEFAULT_ORG_ID]);
    Object.assign(process.env, {
      MAINFRAME_HOST: "zosmf.example.com",
      MAINFRAME_PORT: "10443",
      MAINFRAME_USER: "z99999",
      MAINFRAME_PASSWORD: ENV_PASSWORD,
    });
    try {
      const env = await ensureDefaultEnvironment(store);
      expect(env).toMatchObject({
        id: "env_default", // the ID migration 8 gave existing rows (SPOOL-40)
        orgId: DEFAULT_ORG_ID,
        name: "default",
        zosmfBaseUrl: "https://zosmf.example.com:10443",
      });
      expect(await ensureDefaultEnvironment(store)).toBeNull();
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      process.env = saved;
    }
  });
});

describe("probeZosmf against two independent fake z/OSMF endpoints", () => {
  it("checks each endpoint with its own credentials", async () => {
    const a = await fakeZosmf({ user: "USERA", password: "pass-a" });
    const b = await fakeZosmf({ user: "USERB", password: "pass-b" });
    expect(await probeZosmf(a, { username: "USERA", password: "pass-a" })).toBe("healthy");
    expect(await probeZosmf(b, { username: "USERB", password: "pass-b" })).toBe("healthy");
    expect(await probeZosmf(a, { username: "USERB", password: "pass-b" })).toBe("auth_failed");
    expect(await probeZosmf(b, { username: "USERA", password: "pass-a" })).toBe("auth_failed");
  });

  it("reports unreachable for a closed port, a server error, and a timeout", async () => {
    const creds = { username: "U", password: "p" };
    expect(await probeZosmf(`http://127.0.0.1:${await freePort()}`, creds)).toBe("unreachable");
    expect(await probeZosmf(await fakeZosmf({ status: 503 }), creds)).toBe("unreachable");
    expect(await probeZosmf(await fakeZosmf({ status: 403 }), creds)).toBe("auth_failed");
    const hang = http.createServer(() => {});
    await new Promise((resolve) => hang.listen(0, "127.0.0.1", resolve));
    openServers.push(hang);
    expect(await probeZosmf(`http://127.0.0.1:${hang.address().port}`, creds, { timeoutMs: 100 })).toBe("unreachable");
    hang.closeAllConnections();
  });
});

describe("background health checks", () => {
  // Adds one environment per [status, url], marks every other environment
  // auth_failed so the checker leaves them alone, and backdates the new ones
  // so the startup check includes them.
  async function addEnvironments(entries) {
    await db.run("UPDATE environments SET status = 'auth_failed'");
    const { body: org } = await admin.post("/api/orgs").send({ name: "Health Org" }).expect(201);
    const ids = [];
    for (const [i, [status, zosmfBaseUrl]] of entries.entries()) {
      probeResult = status;
      const env = validEnv({ name: `e${i}`, zosmfBaseUrl });
      ids.push((await admin.post(`/api/orgs/${org.id}/environments`).send(env).expect(201)).body.id);
    }
    await db.run("UPDATE environments SET last_checked_at = '2000-01-01T00:00:00.000Z' WHERE org_id = ?", [org.id]);
    probe.mockClear();
    return ids;
  }

  const row = async (id) => await db.get("SELECT status, failed_checks FROM environments WHERE id = ?", [id]);

  it("keeps checking healthy environments, retries unreachable ones a few times, and never retries auth_failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const results = {
      "https://ok.example.com": "healthy",
      "https://down.example.com": "unreachable",
      "https://denied.example.com": "auth_failed",
    };
    const [, down] = await addEnvironments(Object.entries(results).map(([url, status]) => [status, url]));
    const checks = {};
    const checker = createEnvironmentStore({
      probe: async (url) => {
        checks[url] = (checks[url] ?? 0) + 1;
        return results[url];
      },
    });

    const stop = await startHealthChecks(checker, { intervalMs: 10 });
    await vi.waitFor(async () => expect((await row(down)).failed_checks).toBe(MAX_FAILED_CHECKS), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop();

    expect(await row(down)).toEqual({ status: "unreachable", failed_checks: MAX_FAILED_CHECKS });
    // Its first failure was the check when it was registered.
    expect(checks["https://down.example.com"]).toBe(MAX_FAILED_CHECKS - 1);
    // Checked once at startup, in case its credentials were fixed, then left alone.
    expect(checks["https://denied.example.com"]).toBe(1);
    expect(checks["https://ok.example.com"]).toBeGreaterThan(MAX_FAILED_CHECKS);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/background health checks stopped/));
  });

  it("turns checks off without SPOOLIFY_SECRET_KEY, even when every environment was checked recently", async () => {
    const [id] = await addEnvironments([["healthy", "https://recent.example.com"]]);
    await db.run("UPDATE environments SET last_checked_at = ? WHERE id = ?", [new Date().toISOString(), id]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const key = process.env.SPOOLIFY_SECRET_KEY;
    delete process.env.SPOOLIFY_SECRET_KEY;
    try {
      const stop = await startHealthChecks(store, { intervalMs: 10 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      stop();
    } finally {
      process.env.SPOOLIFY_SECRET_KEY = key;
    }
    expect((await row(id)).status).toBe("healthy");
    expect(probe).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/health checks are off/));
  });

  it("resets the failure count when an environment recovers", async () => {
    const [id] = await addEnvironments([["unreachable", "https://flaky.example.com"]]);
    probeResult = "healthy";
    await store.checkEnvironment(await db.get("SELECT * FROM environments WHERE id = ?", [id]));
    expect(await row(id)).toEqual({ status: "healthy", failed_checks: 0 });
  });

  it("marks an environment whose credentials can't be decrypted as auth_failed", async () => {
    const [id] = await addEnvironments([["healthy", "https://moved.example.com"]]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const envRow = { ...await db.get("SELECT * FROM environments WHERE id = ?", [id]) };
    envRow.credentials = encryptCredentials("env_someone_else", { username: "X", password: "y" });
    await store.checkEnvironment(envRow);
    expect((await row(id)).status).toBe("auth_failed");
    expect(probe).not.toHaveBeenCalled();
  });
});

// SPOOL-77: AI assist per organization. What the switch does is in explain.test.js.
describe("PATCH /api/orgs/:id", () => {
  it("starts off, and only that organization's admin or a platform admin can change it", async () => {
    const org = (await admin.post("/api/orgs").send({ name: "AI org" }).expect(201)).body;
    const path = `/api/orgs/${org.id}`;
    expect(org.aiEnabled).toBe(false);
    const agents = {};
    for (const role of ["admin", "operator", "viewer"]) {
      agents[role] = await loginAs(`AI${role.slice(0, 5).toUpperCase()}`, { orgId: org.id, role });
    }

    expect((await agents.admin.patch(path).send({ aiEnabled: true }).expect(200)).body).toEqual({ ...org, aiEnabled: true });
    for (const role of ["operator", "viewer"]) await agents[role].patch(path).send({ aiEnabled: false }).expect(403);
    await request(base).patch(path).send({ aiEnabled: false }).expect(401);
    await member.patch(path).send({ aiEnabled: false }).expect(404);
    await agents.admin.patch(`/api/orgs/${DEFAULT_ORG_ID}`).send({ aiEnabled: true }).expect(404);

    expect((await agents.viewer.get(path).expect(200)).body.aiEnabled).toBe(true);
    expect((await admin.get(`/api/orgs/${DEFAULT_ORG_ID}`).expect(200)).body.aiEnabled).toBe(false);
    await admin.patch(path).send({ aiEnabled: false }).expect(200);
    expect((await agents.viewer.get(path).expect(200)).body.aiEnabled).toBe(false);
  });

  it.each([{}, { aiEnabled: "true" }, { aiEnabled: null }, { aiEnabled: 1 }, { aiEnabled: true, name: "X" }])(
    "rejects %j with 400",
    async (body) => {
      await admin.patch(`/api/orgs/${DEFAULT_ORG_ID}`).send(body).expect(400);
      expect((await admin.get(`/api/orgs/${DEFAULT_ORG_ID}`)).body.aiEnabled).toBe(false);
    }
  );
});

describe("mock server parity", () => {
  it("serves the same organization and environment shapes", async () => {
    const port = await freePort();
    const mock = spawn(process.execPath, ["mock-server.js"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:", SPOOLIFY_SECRET_KEY: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve, reject) => {
        mock.stdout.on("data", (chunk) => String(chunk).includes("running") && resolve());
        mock.on("exit", (code) => reject(new Error(`mock exited with ${code}`)));
      });
      const anon = request(`http://127.0.0.1:${port}`);
      await anon.post("/api/orgs").send({ name: "X" }).expect(401);
      const api = request.agent(`http://127.0.0.1:${port}`);
      await api.post("/api/login").send({ username: "mockuser", password: "x" }).expect(200);

      const { body: org } = await api.post("/api/orgs").send({ name: "Mock Org" }).expect(201);
      expect(Object.keys(org).sort()).toEqual(["aiEnabled", "createdAt", "id", "name"]);
      expect((await api.get(`/api/orgs/${org.id}`).expect(200)).body).toEqual(org);
      expect(org.aiEnabled).toBe(false);
      await anon.patch(`/api/orgs/${org.id}`).send({ aiEnabled: true }).expect(401);
      await api.patch(`/api/orgs/${org.id}`).send({ aiEnabled: "yes" }).expect(400);
      expect((await api.patch(`/api/orgs/${org.id}`).send({ aiEnabled: true }).expect(200)).body).toEqual({ ...org, aiEnabled: true });
      expect((await api.get(`/api/orgs/${org.id}`).expect(200)).body.aiEnabled).toBe(true);

      const res = await api.post(`/api/orgs/${org.id}/environments`).send(validEnv()).expect(201);
      expect(Object.keys(res.body).sort()).toEqual([...ENV_FIELDS].sort());
      expect(res.body).toMatchObject({ orgId: org.id, status: "healthy" });
      await api.post(`/api/orgs/${org.id}/environments`).send(validEnv()).expect(409);
      await api.post(`/api/orgs/${org.id}/environments`).send(validEnv({ zosmfBaseUrl: "http://x" })).expect(400);

      const list = await api.get(`/api/orgs/${org.id}/environments`).expect(200);
      expect(list.body).toEqual([res.body]);
      expect(list.text).not.toContain(ENV_PASSWORD);

      const defaults = (await api.get(`/api/orgs/${DEFAULT_ORG_ID}/environments`).expect(200)).body;
      expect(defaults).toHaveLength(1);
      expect(Object.keys(defaults[0]).sort()).toEqual([...ENV_FIELDS].sort());
    } finally {
      mock.kill();
    }
  }, 15000);
});
