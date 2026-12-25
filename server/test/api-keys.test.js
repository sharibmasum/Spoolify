import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, saveUser } from "../lib/db.js";
import { ORG_A, ORG_B, PASSWORD, seedTwoOrgs } from "./fixtures/two-orgs.js";
import { JCL, WRITE_PATTERNS, writeRoutes } from "./fixtures/write-routes.js";

// SPOOL-52 (CH-04, FR-25): service-account API keys. The real server (index.js) runs in
// this process with the Zowe SDK replaced and dotenv stubbed, so no mainframe is called.

vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => ({
  SubmitJobs: { submitJcl: async () => ({ jobname: "HELLO", jobid: "JOB00001", owner: "Z1", status: "INPUT" }) },
  GetJobs: { getJobsByParameters: async () => [] },
  CancelJobs: {},
}));

const KEY = /^spk_[A-Za-z0-9_-]{43}$/;
let base;
let mockBase;
let child;
const logged = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(url) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${url}/api/health`)).status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No server on ${url}`);
}

async function send(url, headers, method, path, body) {
  if (body !== undefined) headers = { ...headers, "Content-Type": "application/json" };
  const res = await fetch(`${url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: res.status === 204 ? null : await res.json() };
}

async function login(url, username) {
  const res = await send(url, {}, "POST", "/api/login", { username, password: PASSWORD });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  return (method, path, body) => send(url, { cookie }, method, path, body);
}

const withKey = (key, url = base) => (method, path, body) =>
  send(url, { Authorization: `Bearer ${key}` }, method, path, body);

let admin;
let adminB;

beforeAll(async () => {
  for (const method of ["log", "warn", "error"]) {
    vi.spyOn(console, method).mockImplementation((...args) => logged.push(args.join(" ")));
  }
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  Object.assign(process.env, { PORT: String(port), SPOOLIFY_SECRET_KEY: "ab".repeat(32) });
  for (const key of Object.keys(process.env)) if (key.startsWith("MAINFRAME_")) delete process.env[key];
  await seedTwoOrgs();
  await saveUser("ROOT", bcrypt.hashSync(PASSWORD, 4), { platformAdmin: true, role: "viewer" });
  await import("../index.js");

  const mockPort = await freePort();
  mockBase = `http://127.0.0.1:${mockPort}`;
  child = spawn(process.execPath, [fileURLToPath(new URL("../mock-server.js", import.meta.url))], {
    env: { ...process.env, MOCK_PORT: String(mockPort), SPOOLIFY_DB: ":memory:" },
    stdio: "ignore",
  });
  await Promise.all([waitForServer(base), waitForServer(mockBase)]);
  admin = await login(base, ORG_A.admin);
  adminB = await login(base, ORG_B.admin);
}, 30000);

afterAll(() => {
  child?.kill();
});

const create = async (role, as = admin) => (await as("POST", "/api/keys", { name: `ci ${role}`, role })).body;

describe.each(["real", "mock"])("managing keys on the %s server", (which) => {
  let as;
  let url;
  let orgId;

  beforeAll(async () => {
    url = which === "real" ? base : mockBase;
    as = await login(url, ORG_A.admin);
    orgId = which === "real" ? ORG_A.id : "org_default";
  });

  it("returns the full key once, at creation, and only its prefix afterwards", async () => {
    const created = await as("POST", "/api/keys", { name: "  GitHub Actions ", role: "operator" });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const { key, ...rest } = created.body;
    expect(key).toMatch(KEY);
    expect(rest).toEqual({
      id: expect.stringMatching(/^key_[0-9a-f]{8}$/),
      orgId,
      name: "GitHub Actions",
      role: "operator",
      prefix: key.slice(0, 12),
      createdBy: ORG_A.admin,
      createdAt: expect.any(String),
      lastUsedAt: null,
      revokedAt: null,
    });

    const list = await as("GET", "/api/keys");
    expect(list.body.find((entry) => entry.id === rest.id)).toEqual(rest);
    expect(JSON.stringify(list.body)).not.toContain(key);
  });

  it("a key acts in its organization with its role, and its last use is shown", async () => {
    const { id, key } = await create("viewer", as);
    const me = await withKey(key, url)("GET", "/api/me");
    expect(me).toMatchObject({ status: 200, body: { username: ORG_A.admin, orgId, role: "viewer" } });
    const entry = (await as("GET", "/api/keys")).body.find((row) => row.id === id);
    expect(entry.lastUsedAt).not.toBeNull();
  });

  it("a revoked key is refused on its next request, and stays listed as revoked", async () => {
    const { id, key } = await create("operator", as);
    expect((await withKey(key, url)("GET", "/api/me")).status).toBe(200);
    expect((await as("DELETE", `/api/keys/${id}`)).status).toBe(204);
    // Also on reads that need no login at all.
    for (const path of ["/api/me", "/api/jobs", "/api/history"]) {
      const res = await withKey(key, url)("GET", path);
      expect(res).toMatchObject({ status: 401, body: { error: "Invalid or revoked API key" } });
    }
    const revokedAt = (await as("GET", "/api/keys")).body.find((row) => row.id === id).revokedAt;
    expect(revokedAt).not.toBeNull();
    expect((await as("DELETE", `/api/keys/${id}`)).status).toBe(204);
    expect((await as("GET", "/api/keys")).body.find((row) => row.id === id).revokedAt).toBe(revokedAt);
  });

  it("refuses a wrong or empty key, even next to a valid session", async () => {
    for (const value of ["Bearer spk_wrong", "Bearer", "bearer nope"]) {
      expect((await send(url, { Authorization: value }, "GET", "/api/jobs")).status, value).toBe(401);
    }
    // Another scheme is not an API key, and changes nothing.
    expect((await send(url, { Authorization: "Basic abc" }, "GET", "/api/history")).status).toBe(200);
  });

  it("a key can't create, list or revoke keys, even with the admin role", async () => {
    const { id, key } = await create("admin", as);
    const call = withKey(key, url);
    for (const [method, path, body] of [
      ["POST", "/api/keys", { name: "more", role: "admin" }],
      ["GET", "/api/keys"],
      ["DELETE", `/api/keys/${id}`],
    ]) {
      expect((await call(method, path, body)).status, method).toBe(403);
    }
  });

  it.each([
    [400, {}],
    [400, { name: "x" }],
    [400, { name: "x", role: "owner" }],
    [400, { name: " ", role: "viewer" }],
    [400, { name: "x".repeat(51), role: "viewer" }],
    [400, { name: "x", role: "viewer", orgId: "org_b" }],
    [400, []],
  ])("answers %i for %j", async (status, body) => {
    expect((await as("POST", "/api/keys", body)).status).toBe(status);
  });

  it("answers 415 without JSON, 404 for an unknown key and 401 without a login", async () => {
    expect((await as("POST", "/api/keys")).status).toBe(415);
    expect((await as("DELETE", "/api/keys/key_nosuch")).status).toBe(404);
    expect((await send(url, {}, "GET", "/api/keys")).status).toBe(401);
  });
});

describe("on the real server", () => {
  it("a viewer key gets 403 from every write route, like a viewer user", async () => {
    const call = withKey((await create("viewer")).key);
    const routes = Object.values(writeRoutes({ scheduleId: 1, chainId: "x", orgId: ORG_A.id })).flat();
    expect(routes).toHaveLength(WRITE_PATTERNS.length);
    for (const [method, , path, body] of routes) {
      expect((await call(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("an operator key submits a job, owned by the key's creator", async () => {
    const res = await withKey((await create("operator")).key)("POST", "/api/jobs", { jcl: JCL });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ owner: ORG_A.admin, environmentId: ORG_A.environmentId });
  });

  it("a key works only in its own organization", async () => {
    const { id, key } = await create("admin");
    const path = `/api/jobs?environmentId=${ORG_B.environmentId}`;
    expect((await withKey(key)("GET", path)).status).toBe(404);
    expect((await withKey(key)("GET", `/api/orgs/${ORG_B.id}`)).status).toBe(404);
    // Org B's admin can neither see nor revoke it.
    expect((await adminB("GET", "/api/keys")).body).toEqual([]);
    expect((await adminB("DELETE", `/api/keys/${id}`)).status).toBe(404);
    expect((await withKey(key)("GET", "/api/me")).status).toBe(200);
  });

  it("a platform admin's key has only the key's role, not platform rights", async () => {
    const root = await login(base, "ROOT");
    const { key } = await create("admin", root);
    expect((await withKey(key)("POST", "/api/orgs", { name: "Sneaky" })).status).toBe(403);
    expect((await withKey(key)("GET", `/api/orgs/${ORG_A.id}`)).status).toBe(404);
  });

  it("operators and viewers can't manage keys", async () => {
    for (const user of [ORG_A.operator, ORG_A.viewer]) {
      const as = await login(base, user);
      expect((await as("POST", "/api/keys", { name: "x", role: "viewer" })).status).toBe(403);
      expect((await as("GET", "/api/keys")).status).toBe(403);
      expect((await as("DELETE", "/api/keys/key_00000000")).status).toBe(403);
    }
  });

  it("the key itself is never saved or logged", async () => {
    const { key } = await create("operator");
    await withKey(key)("POST", "/api/jobs", { jcl: "no job card" });
    expect(JSON.stringify(db.prepare("SELECT * FROM api_keys").all())).not.toContain(key);
    expect(logged.join("\n")).not.toContain("spk_");
  });
});
