import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { currentUser, login } from "../lib/auth.js";
import { DEFAULT_ORG_ID, db, insertOrganization, saveUser } from "../lib/db.js";
import { MIGRATIONS } from "../lib/migrations.js";
import {
  createNotificationTargetStore,
  recordDelivery,
  targetsForEvent,
} from "../lib/notification-targets.js";
import { createNotificationRouter } from "../routes/notification-routes.js";

// SPOOL-42 (MF-03, FR-21, PRD §9.4): notification targets. Saved and listed per
// organization; "org" targets are seen by that organization's admins, "user"
// targets only by the user who made them. Nothing here sends a notification.

const PASSWORD = "notify-test-pass";
const WEBHOOK = "https://hooks.slack.com/services/T000/B000/SECRETPART123";
const TARGET_FIELDS = ["createdAt", "createdBy", "events", "id", "kind", "lastDelivery", "orgId", "scope", "target"];
const openServers = [];

process.env.SPOOLIFY_SECRET_KEY = randomBytes(32).toString("hex");

afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

// The real server's wiring: real login and currentUser, and the database store.
const app = express();
app.use(express.json());
app.use(cookieParser());
app.post("/api/login", login);
app.use(createNotificationRouter(createNotificationTargetStore(), { currentUser }));
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
  openServers.push(s);
});
const base = `http://127.0.0.1:${server.address().port}`;

async function loginAs(username, options) {
  await saveUser(username, bcrypt.hashSync(PASSWORD, 4), options);
  const agent = request.agent(base);
  await agent.post("/api/login").send({ username, password: PASSWORD }).expect(200);
  return agent;
}

await insertOrganization({ id: "org_other", name: "Other" });
const admin = await loginAs("ADMIN1", { role: "admin" });
const admin2 = await loginAs("ADMIN2", { role: "admin" });
const operator = await loginAs("OPER1", { role: "operator" });
const operator2 = await loginAs("OPER2", { role: "operator" });
const viewer = await loginAs("VIEW1", { role: "viewer" });
const otherAdmin = await loginAs("OTHERADM", { orgId: "org_other", role: "admin" });
const platformAdmin = await loginAs("PADMIN", { orgId: "org_other", role: "viewer", platformAdmin: true });

const orgWebhook = (overrides = {}) => ({
  scope: "org",
  kind: "webhook",
  target: WEBHOOK,
  events: ["job.failed"],
  ...overrides,
});
const myEmail = (overrides = {}) => ({
  scope: "user",
  kind: "email",
  target: "oper1@example.com",
  events: ["chain.failed", "chain.completed"],
  ...overrides,
});

const countTargets = async () => (await db.get("SELECT COUNT(*) AS n FROM notification_targets")).n;
const ids = (res) => res.body.map((t) => t.id);

describe("POST /api/notifications", () => {
  it("lets an admin save an org webhook target, showing only the start of the URL", async () => {
    const res = await admin
      .post("/api/notifications")
      .send(orgWebhook({ events: ["schedule.failed", "job.failed", "job.failed"] }))
      .expect(201);
    expect(Object.keys(res.body).sort()).toEqual(TARGET_FIELDS);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^nt_[0-9a-f]{8}$/),
      orgId: DEFAULT_ORG_ID,
      scope: "org",
      kind: "webhook",
      target: "https://hooks.slack.com/…",
      // Duplicates dropped, in the documented order.
      events: ["job.failed", "schedule.failed"],
      createdBy: "ADMIN1",
      createdAt: expect.any(String),
      lastDelivery: null,
    });
    expect(Date.parse(res.body.createdAt)).not.toBeNaN();
    expect(JSON.stringify(res.body)).not.toContain("SECRETPART123");
  });

  it("keeps the webhook URL encrypted in the database", async () => {
    const { body } = await admin.post("/api/notifications").send(orgWebhook()).expect(201);
    const row = await db.get("SELECT target, target_hint FROM notification_targets WHERE id = ?", [body.id]);
    expect(row.target).toMatch(/^v1:/);
    expect(row.target).not.toContain("SECRETPART123");
    expect(row.target_hint).toBe("https://hooks.slack.com/…");
  });

  it("lets an operator save their own email target, shown in full", async () => {
    const res = await operator.post("/api/notifications").send(myEmail({ target: "  oper1@example.com " })).expect(201);
    expect(res.body).toMatchObject({
      orgId: DEFAULT_ORG_ID,
      scope: "user",
      kind: "email",
      target: "oper1@example.com",
      events: ["chain.failed", "chain.completed"],
      createdBy: "OPER1",
    });
  });

  it("needs the admin role for an org target, and saves nothing otherwise", async () => {
    const before = await countTargets();
    const res = await operator.post("/api/notifications").send(orgWebhook()).expect(403);
    expect(res.body.error).toMatch(/admin role/);
    expect(await countTargets()).toBe(before);
  });

  it("blocks viewers and logged-out callers from saving anything (FR-19)", async () => {
    const before = await countTargets();
    await viewer.post("/api/notifications").send(myEmail()).expect(403);
    await viewer.post("/api/notifications").send(orgWebhook()).expect(403);
    await request(base).post("/api/notifications").send(myEmail()).expect(401);
    expect(await countTargets()).toBe(before);
  });

  it("lets a platform admin save org targets in the organization they act in", async () => {
    const res = await platformAdmin.post("/api/notifications").send(orgWebhook()).expect(201);
    expect(res.body.orgId).toBe("org_other");
  });

  it("never lets the client choose the organization (NFR-03)", async () => {
    const res = await admin.post("/api/notifications").send(orgWebhook({ orgId: "org_other" })).expect(400);
    expect(res.body.error).toBe("Unknown field: orgId");
  });

  it.each([
    ["no scope", { scope: undefined }, 'scope must be "org" or "user"'],
    ["an unknown scope", { scope: "team" }, 'scope must be "org" or "user"'],
    ["an unknown kind", { kind: "sms" }, 'kind must be "email" or "webhook"'],
    ["an http webhook", { target: "http://hooks.example.com/x" }, /https webhook URL/],
    ["a webhook with a login in it", { target: "https://me:pw@hooks.example.com/x" }, /no user name or password/],
    ["a webhook that isn't a URL", { target: "hooks.slack.com/services/x" }, /https webhook URL/],
    ["a webhook URL that is too long", { target: `https://example.com/${"a".repeat(2048)}` }, /at most 2048/],
    ["no target", { target: undefined }, /https webhook URL/],
    ["an email address for a webhook", { target: "a@example.com" }, /https webhook URL/],
    ["a URL for an email", { kind: "email", target: WEBHOOK }, "target must be an email address"],
    ["an email with a space", { kind: "email", target: "a b@example.com" }, "target must be an email address"],
    ["an email with no domain dot", { kind: "email", target: "a@localhost" }, "target must be an email address"],
    ["no events", { events: [] }, /events must be a list of one or more of job.failed, chain.failed/],
    ["events that isn't a list", { events: "job.failed" }, /events must be a list/],
    ["an unknown event", { events: ["job.failed", "job.started"] }, /Unknown event type: job.started/],
    ["an extra field", { createdBy: "SOMEONE" }, "Unknown field: createdBy"],
  ])("rejects %s with 400", async (_, overrides, error) => {
    const before = await countTargets();
    const res = await admin.post("/api/notifications").send(orgWebhook(overrides)).expect(400);
    expect(res.body.error).toMatch(error);
    expect(await countTargets()).toBe(before);
  });

  it("rejects a body that isn't a JSON object", async () => {
    await admin.post("/api/notifications").set("Content-Type", "text/plain").send("hi").expect(415);
    const res = await admin.post("/api/notifications").send([orgWebhook()]).expect(400);
    expect(res.body.error).toBe("Body must be a JSON object");
  });

  it("fails clearly, saving nothing, when SPOOLIFY_SECRET_KEY is not set", async () => {
    const key = process.env.SPOOLIFY_SECRET_KEY;
    delete process.env.SPOOLIFY_SECRET_KEY;
    const before = await countTargets();
    try {
      const res = await admin.post("/api/notifications").send(orgWebhook()).expect(500);
      expect(res.body.error).toMatch(/^Notification targets can't be saved: set SPOOLIFY_SECRET_KEY/);
    } finally {
      process.env.SPOOLIFY_SECRET_KEY = key;
    }
    expect(await countTargets()).toBe(before);
  });
});

describe("GET /api/notifications", () => {
  // Fresh targets for this block, so earlier tests don't change what's expected.
  const made = {};
  const create = async (agent, name, body) => {
    made[name] = (await agent.post("/api/notifications").send(body).expect(201)).body.id;
  };

  it("lists exactly what each user may see", async () => {
    await db.run("DELETE FROM notification_targets");
    await create(admin, "orgHook", orgWebhook());
    await create(admin, "adminOwn", myEmail({ target: "admin1@example.com" }));
    await create(operator, "operOwn", myEmail());
    await create(operator2, "oper2Own", myEmail({ target: "oper2@example.com", events: ["job.failed"] }));
    await create(otherAdmin, "otherOrg", orgWebhook({ target: "https://discord.com/api/webhooks/1/abc" }));

    // An admin: the organization's targets plus their own, oldest first.
    expect(ids(await admin.get("/api/notifications").expect(200))).toEqual([made.orgHook, made.adminOwn]);
    // Another admin of the same organization sees the org target, not ADMIN1's own.
    expect(ids(await admin2.get("/api/notifications").expect(200))).toEqual([made.orgHook]);
    // An operator: only their own. Not the org's, not another operator's.
    expect(ids(await operator.get("/api/notifications").expect(200))).toEqual([made.operOwn]);
    expect(ids(await operator2.get("/api/notifications").expect(200))).toEqual([made.oper2Own]);
    // Another organization's admin sees only that organization's.
    expect(ids(await otherAdmin.get("/api/notifications").expect(200))).toEqual([made.otherOrg]);
  });

  it("returns each target as it was saved, with its events", async () => {
    const [target] = (await operator2.get("/api/notifications").expect(200)).body;
    expect(target).toEqual({
      id: made.oper2Own,
      orgId: DEFAULT_ORG_ID,
      scope: "user",
      kind: "email",
      target: "oper2@example.com",
      events: ["job.failed"],
      createdBy: "OPER2",
      createdAt: expect.any(String),
      lastDelivery: null,
    });
  });

  it("is operator+: 403 for a viewer, 401 without a login", async () => {
    await viewer.get("/api/notifications").expect(403);
    await request(base).get("/api/notifications").expect(401);
  });

  it("shows a failed delivery to the admins who can see the target (NFR-05)", async () => {
    await recordDelivery(DEFAULT_ORG_ID, made.orgHook, { status: "failed", attempts: 4, lastError: "HTTP 500" });
    const [orgHook] = (await admin2.get("/api/notifications").expect(200)).body;
    expect(orgHook.lastDelivery).toEqual({ status: "failed", attempts: 4, error: "HTTP 500", at: expect.any(String) });

    // A later success replaces it and clears the error.
    await recordDelivery(DEFAULT_ORG_ID, made.orgHook, { status: "delivered", attempts: 1, lastError: "stale" });
    const [after] = (await admin2.get("/api/notifications").expect(200)).body;
    expect(after.lastDelivery).toMatchObject({ status: "delivered", attempts: 1, error: null });
  });
});

describe("targetsForEvent (for MF-06 delivery)", () => {
  it("returns the organization's subscribed targets with the real address or URL", async () => {
    await db.run("DELETE FROM notification_targets");
    const store = createNotificationTargetStore();
    const hook = await store.createTarget({ ...orgWebhook(), orgId: DEFAULT_ORG_ID, createdBy: "ADMIN1" });
    const mail = await store.createTarget({ ...myEmail(), orgId: DEFAULT_ORG_ID, createdBy: "OPER1" });
    await store.createTarget({ ...orgWebhook(), orgId: "org_other", createdBy: "OTHERADM" });

    expect(await targetsForEvent(DEFAULT_ORG_ID, "job.failed")).toEqual([
      { id: hook.id, scope: "org", kind: "webhook", target: WEBHOOK, createdBy: "ADMIN1" },
    ]);
    expect(await targetsForEvent(DEFAULT_ORG_ID, "chain.completed")).toEqual([
      { id: mail.id, scope: "user", kind: "email", target: "oper1@example.com", createdBy: "OPER1" },
    ]);
    expect(await targetsForEvent(DEFAULT_ORG_ID, "schedule.failed")).toEqual([]);
  });
});

describe("migration 9", () => {
  it("adds the table to a version-8 database, which then enforces scope, kind and the org", () => {
    const old = new Database(join(mkdtempSync(join(tmpdir(), "spoolify-mig9-")), "old.db"));
    old.pragma("foreign_keys = ON");
    for (const migration of MIGRATIONS.slice(0, 8)) old.exec(migration);
    old.exec(MIGRATIONS[8]);
    old.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('U1', 'x', 'now')").run();

    const insert = (scope, kind, orgId = DEFAULT_ORG_ID) =>
      old
        .prepare(
          `INSERT INTO notification_targets (id, org_id, scope, kind, target, target_hint, events, created_by, created_at)
           VALUES (?, ?, ?, ?, 'v1:x', 'h', '["job.failed"]', 'U1', 'now')`
        )
        .run(`nt_${scope}${kind}${orgId}`, orgId, scope, kind);
    insert("org", "webhook");
    expect(() => insert("team", "webhook")).toThrow(/CHECK/);
    expect(() => insert("user", "sms")).toThrow(/CHECK/);
    expect(() => insert("user", "email", "org_missing")).toThrow(/FOREIGN KEY/);
    old.close();
  });
});

describe("the mock server", () => {
  it("has the same routes, rules and shapes", async () => {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.on("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const { port: p } = probe.address();
        probe.close(() => resolve(p));
      });
    });
    const mock = spawn(process.execPath, ["mock-server.js"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve, reject) => {
        let output = "";
        const timeout = setTimeout(() => reject(new Error(`Mock did not start. ${output}`)), 10000);
        mock.stdout.on("data", (chunk) => {
          output += chunk;
          if (output.includes("running")) {
            clearTimeout(timeout);
            resolve();
          }
        });
        mock.stderr.on("data", (chunk) => (output += chunk));
        mock.on("exit", (code) => reject(new Error(`Mock exited with ${code}. ${output}`)));
      });
      const anon = request(`http://127.0.0.1:${port}`);
      await anon.get("/api/notifications").expect(401);

      const agent = request.agent(`http://127.0.0.1:${port}`);
      await agent.post("/api/login").send({ username: "mockuser", password: "x" }).expect(200);
      const created = await agent.post("/api/notifications").send(orgWebhook()).expect(201);
      expect(Object.keys(created.body).sort()).toEqual(TARGET_FIELDS);
      expect(created.body).toMatchObject({ scope: "org", target: "https://hooks.slack.com/…", createdBy: "MOCKUSER" });
      const own = await agent.post("/api/notifications").send(myEmail()).expect(201);

      // Same errors as the real server.
      const bad = await agent.post("/api/notifications").send(orgWebhook({ events: ["nope"] })).expect(400);
      expect(bad.body.error).toMatch(/Unknown event type: nope/);
      await agent.post("/api/notifications").set("Content-Type", "text/plain").send("hi").expect(415);

      expect(ids(await agent.get("/api/notifications").expect(200))).toEqual([created.body.id, own.body.id]);
    } finally {
      mock.kill();
    }
  });
});
