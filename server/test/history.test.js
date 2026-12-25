import { spawn } from "node:child_process";
import { createServer } from "node:net";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db, getSubmittedJcl, listUnfinishedJobs, MIGRATIONS, onJobFinished, recordStatus, recordSubmitted } from "../lib/db.js";
import { createHistoryRouter } from "../routes/history-routes.js";

// Covers /api/history (docs/api.md §§8–10) with the default retention policy:
// every query parameter and their combinations, get with jcl, delete, and every
// documented 400/404. Retention limits are in history-retention.test.js.

let sourceCounter = 0;
let jobCounter = 0;
const openServers = [];

// Listens on 127.0.0.1 explicitly. supertest(app) listens on every interface but
// connects to 127.0.0.1, so on macOS a request can reach another process that
// holds the same port number on IPv4 and come back as a stray 401/404.
async function serve(app) {
  const server = app.listen(0, "127.0.0.1");
  openServers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return request(server);
}

afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

// One "server": the history router both servers mount, over a source of its own
// so tests never see each other's rows.
async function startServer() {
  const source = `history-${(sourceCounter += 1)}`;
  const app = express();
  app.use(createHistoryRouter(source));
  return { source, api: await serve(app) };
}

// Records a submitted job like the servers do, then pins its submit time.
// Returns its historyId.
async function addJob(server, { name = "HELLO", owner = "SHARIB", status = "INPUT", returnCode = null, at } = {}) {
  jobCounter += 1;
  const jobId = `JOB${String(jobCounter).padStart(5, "0")}`;
  const job = { id: `${name}-${jobId}`, jobId, name, owner, status: "INPUT", returnCode: null };
  await recordSubmitted(job, `//${name} JOB (ACCT)\n//S1 EXEC PGM=IEFBR14`, server.source);
  if (status !== "INPUT") await recordStatus({ ...job, status, returnCode }, server.source);
  const { id } = db
    .prepare("SELECT id FROM job_history WHERE source = ? ORDER BY id DESC LIMIT 1")
    .get(server.source);
  if (at) db.prepare("UPDATE job_history SET submitted_at = ? WHERE id = ?").run(at, id);
  return id;
}

const list = async (server, query = "") => (await server.api.get(`/api/history${query}`).expect(200)).body;
const ids = (rows) => rows.map((row) => row.historyId);

describe("GET /api/history", () => {
  it("returns [] when there is no history", async () => {
    expect(await list(await startServer())).toEqual([]);
  });

  it("returns entries in the documented shape, without jcl", async () => {
    const server = await startServer();
    const id = await addJob(server, { name: "HELLOJOB", status: "OUTPUT", returnCode: "CC 0000" });
    const [entry] = await list(server);
    expect(entry).toEqual({
      historyId: id,
      id: expect.stringMatching(/^HELLOJOB-JOB\d{5}$/),
      jobId: expect.stringMatching(/^JOB\d{5}$/),
      name: "HELLOJOB",
      owner: "SHARIB",
      status: "OUTPUT",
      returnCode: "CC 0000",
      submittedAt: expect.any(String),
      finishedAt: expect.any(String),
      chainId: null,
      chainStep: null,
      archivedAt: null,
      environmentId: "env_default",
      idReused: false,
    });
    expect(entry).not.toHaveProperty("jcl");
  });

  it("lists newest first, by submit time then by row", async () => {
    const server = await startServer();
    const older = await addJob(server, { at: "2026-11-14T08:00:00.000Z" });
    const newest = await addJob(server, { at: "2026-11-14T10:00:00.000Z" });
    const middleA = await addJob(server, { at: "2026-11-14T09:00:00.000Z" });
    const middleB = await addJob(server, { at: "2026-11-14T09:00:00.000Z" });
    expect(ids(await list(server))).toEqual([newest, middleB, middleA, older]);
  });

  it("only lists this server's rows", async () => {
    const mine = await startServer();
    const other = await startServer();
    const id = await addJob(mine);
    await addJob(other);
    expect(ids(await list(mine))).toEqual([id]);
  });

  describe("owner", () => {
    it("matches exactly, ignoring case", async () => {
      const server = await startServer();
      const sharib = await addJob(server, { owner: "SHARIB" });
      await addJob(server, { owner: "SHARIBX" });
      await addJob(server, { owner: "MELINA" });
      expect(ids(await list(server, "?owner=sharib"))).toEqual([sharib]);
      expect(await list(server, "?owner=SHAR")).toEqual([]);
    });
  });

  describe("name", () => {
    it("matches a substring, ignoring case", async () => {
      const server = await startServer();
      const hello = await addJob(server, { name: "HELLOJOB" });
      const myHello = await addJob(server, { name: "MYHELLO" });
      await addJob(server, { name: "PAYROLL" });
      expect(ids(await list(server, "?name=hello"))).toEqual([myHello, hello]);
      expect(ids(await list(server, "?name=HELLOJOB"))).toEqual([hello]);
    });
  });

  describe("status", () => {
    it("matches exactly, ignoring case", async () => {
      const server = await startServer();
      const input = await addJob(server, { status: "INPUT" });
      const active = await addJob(server, { status: "ACTIVE" });
      const output = await addJob(server, { status: "OUTPUT", returnCode: "CC 0000" });
      expect(ids(await list(server, "?status=input"))).toEqual([input]);
      expect(ids(await list(server, "?status=ACTIVE"))).toEqual([active]);
      expect(ids(await list(server, "?status=Output"))).toEqual([output]);
    });

    it("rejects a status that is not INPUT, ACTIVE or OUTPUT", async () => {
      const res = await (await startServer()).api.get("/api/history?status=DONE").expect(400);
      expect(res.body).toEqual({ error: "Invalid status filter" });
    });
  });

  describe("from and to", () => {
    // Around the UTC day 2026-11-14.
    async function dayServer() {
      const server = await startServer();
      const rows = {
        before: await addJob(server, { at: "2026-11-13T23:59:59.999Z" }),
        start: await addJob(server, { at: "2026-11-14T00:00:00.000Z" }),
        morning: await addJob(server, { at: "2026-11-14T09:30:00.000Z" }),
        afternoon: await addJob(server, { at: "2026-11-14T14:30:00.000Z" }),
        end: await addJob(server, { at: "2026-11-14T23:59:59.999Z" }),
        after: await addJob(server, { at: "2026-11-15T00:00:00.000Z" }),
      };
      return { server, rows };
    }

    it("from as a date starts at 00:00 UTC that day", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?from=2026-11-14"))).toEqual([
        rows.after,
        rows.end,
        rows.afternoon,
        rows.morning,
        rows.start,
      ]);
    });

    it("to as a date includes the whole UTC day", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?to=2026-11-14"))).toEqual([
        rows.end,
        rows.afternoon,
        rows.morning,
        rows.start,
        rows.before,
      ]);
    });

    it("from and to as the same date return that whole day", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?from=2026-11-14&to=2026-11-14"))).toEqual([
        rows.end,
        rows.afternoon,
        rows.morning,
        rows.start,
      ]);
    });

    it("from as a date-time includes that exact time", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?from=2026-11-14T09:30:00Z&to=2026-11-14"))).toEqual([
        rows.end,
        rows.afternoon,
        rows.morning,
      ]);
    });

    it("to as a date-time includes that exact time and nothing after it", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?from=2026-11-14&to=2026-11-14T09:30:00Z"))).toEqual([
        rows.morning,
        rows.start,
      ]);
    });

    it("a date-time with an offset is converted to UTC", async () => {
      const { server, rows } = await dayServer();
      // 09:30 at -05:00 is 14:30 UTC.
      expect(ids(await list(server, "?from=2026-11-14T09:30:00-05:00&to=2026-11-14T09:30:00-05:00"))).toEqual([
        rows.afternoon,
      ]);
    });

    it("a date-time with milliseconds is accepted", async () => {
      const { server, rows } = await dayServer();
      expect(ids(await list(server, "?from=2026-11-14T23:59:59.999Z"))).toEqual([rows.after, rows.end]);
    });

    it("a date means the whole day, a date-time means that instant", async () => {
      const { server, rows } = await dayServer();
      // Same calendar value, different meaning: to=date keeps the afternoon job,
      // to=midnight date-time stops at the first instant of the day.
      expect(ids(await list(server, "?to=2026-11-14"))).toContain(rows.afternoon);
      expect(ids(await list(server, "?to=2026-11-14T00:00:00Z"))).toEqual([rows.start, rows.before]);
    });

    it("from after to matches nothing", async () => {
      const { server } = await dayServer();
      expect(await list(server, "?from=2026-11-15&to=2026-11-14")).toEqual([]);
    });

    it.each([
      ["from", "2026-02-30"],
      ["from", "2026-13-01"],
      ["to", "yesterday"],
      ["to", "2026-11-14T09:30:00"],
      ["from", "2026-11-14 09:30:00Z"],
      ["to", "14/11/2026"],
      ["from", ""],
    ])("rejects %s=%s", async (key, value) => {
      const res = await (await startServer())
        .api.get(`/api/history?${key}=${encodeURIComponent(value)}`)
        .expect(400);
      expect(res.body.error).toMatch(new RegExp(`^Invalid ${key} date`));
    });
  });

  describe("archived", () => {
    it("false lists the same rows as no archived parameter", async () => {
      const server = await startServer();
      await addJob(server);
      await addJob(server);
      expect(await list(server, "?archived=false")).toEqual(await list(server));
    });

    it("true lists only archived rows", async () => {
      const server = await startServer();
      const current = await addJob(server);
      const archived = await addJob(server);
      db.prepare("UPDATE job_history SET archived_at = ? WHERE id = ?").run("2026-11-20T00:00:00.000Z", archived);
      expect(ids(await list(server))).toEqual([current]);
      const rows = await list(server, "?archived=true");
      expect(ids(rows)).toEqual([archived]);
      expect(rows[0].archivedAt).toBe("2026-11-20T00:00:00.000Z");
    });

    it.each(["yes", "TRUE", "1", ""])("rejects archived=%s", async (value) => {
      const res = await (await startServer()).api.get(`/api/history?archived=${value}`).expect(400);
      expect(res.body).toEqual({ error: "Invalid archived filter: use true or false" });
    });
  });

  it("combines every filter with AND", async () => {
    const server = await startServer();
    const match = await addJob(server, {
      name: "HELLOJOB",
      owner: "SHARIB",
      status: "OUTPUT",
      returnCode: "CC 0000",
      at: "2026-11-14T12:00:00.000Z",
    });
    // Each differs from the match in exactly one filter.
    await addJob(server, { name: "PAYROLL", owner: "SHARIB", status: "OUTPUT", at: "2026-11-14T12:00:00.000Z" });
    await addJob(server, { name: "HELLOJOB", owner: "MELINA", status: "OUTPUT", at: "2026-11-14T12:00:00.000Z" });
    await addJob(server, { name: "HELLOJOB", owner: "SHARIB", status: "ACTIVE", at: "2026-11-14T12:00:00.000Z" });
    await addJob(server, { name: "HELLOJOB", owner: "SHARIB", status: "OUTPUT", at: "2026-11-12T12:00:00.000Z" });
    await addJob(server, { name: "HELLOJOB", owner: "SHARIB", status: "OUTPUT", at: "2026-11-16T12:00:00.000Z" });
    const archived = await addJob(server, {
      name: "HELLOJOB",
      owner: "SHARIB",
      status: "OUTPUT",
      at: "2026-11-14T13:00:00.000Z",
    });
    db.prepare("UPDATE job_history SET archived_at = ? WHERE id = ?").run("2026-11-20T00:00:00.000Z", archived);

    const query = "?owner=sharib&name=hello&status=output&from=2026-11-13&to=2026-11-15";
    expect(ids(await list(server, query))).toEqual([match]);
    expect(ids(await list(server, `${query}&archived=true`))).toEqual([archived]);
  });

  it("rejects an unknown query parameter", async () => {
    const res = await (await startServer()).api.get("/api/history?jobId=JOB00001").expect(400);
    expect(res.body).toEqual({ error: "Invalid query parameters" });
  });

  it("rejects a parameter given twice", async () => {
    const res = await (await startServer()).api.get("/api/history?owner=A&owner=B").expect(400);
    expect(res.body).toEqual({ error: "Invalid query parameters" });
  });
});

describe("GET /api/history/:id", () => {
  it("returns the entry with the exact JCL that was submitted", async () => {
    const server = await startServer();
    const id = await addJob(server, { name: "HELLOJOB" });
    const res = await server.api.get(`/api/history/${id}`).expect(200);
    expect(res.body).toMatchObject({ historyId: id, name: "HELLOJOB", archivedAt: null });
    expect(res.body.jcl).toBe("//HELLOJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14");
  });

  it.each(["999999999", "0", "-1", "abc", "1.5", "0012"])("returns 404 for id %s", async (id) => {
    const res = await (await startServer()).api.get(`/api/history/${id}`).expect(404);
    expect(res.body).toEqual({ error: "History entry not found" });
  });

  it("returns 404 for another server's entry", async () => {
    const other = await startServer();
    const id = await addJob(other);
    await (await startServer()).api.get(`/api/history/${id}`).expect(404);
  });
});

describe("DELETE /api/history/:id", () => {
  it("removes only that row", async () => {
    const server = await startServer();
    const keep = await addJob(server);
    const remove = await addJob(server);
    await server.api.delete(`/api/history/${remove}`).expect(204, "");
    await server.api.get(`/api/history/${remove}`).expect(404);
    expect(ids(await list(server))).toEqual([keep]);
  });

  it("returns 404 the second time", async () => {
    const server = await startServer();
    const id = await addJob(server);
    await server.api.delete(`/api/history/${id}`).expect(204);
    const res = await server.api.delete(`/api/history/${id}`).expect(404);
    expect(res.body).toEqual({ error: "History entry not found" });
  });

  it.each(["999999999", "abc"])("returns 404 for id %s", async (id) => {
    await (await startServer()).api.delete(`/api/history/${id}`).expect(404);
  });

  it("returns 404 for another server's entry and leaves it alone", async () => {
    const other = await startServer();
    const id = await addJob(other);
    await (await startServer()).api.delete(`/api/history/${id}`).expect(404);
    await other.api.get(`/api/history/${id}`).expect(200);
  });

  // End to end on the real mock server: deleting history must not cancel or
  // change the job itself.
  it("does not touch the live job", async () => {
    const port = await freePort();
    const mock = spawn(process.execPath, ["mock-server.js"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve, reject) => {
        mock.stdout.on("data", (chunk) => String(chunk).includes("running") && resolve());
        mock.on("exit", (code) => reject(new Error(`mock exited with ${code}`)));
      });
      const api = request(`http://127.0.0.1:${port}`);
      const { body: job } = await api
        .post("/api/jobs")
        .send({ jcl: "//KEEPME JOB (ACCT)\n//S1 EXEC PGM=IEFBR14" })
        .expect(201);
      const [entry] = (await api.get("/api/history?name=KEEPME").expect(200)).body;
      expect(entry.id).toBe(job.id);

      await api.delete(`/api/history/${entry.historyId}`).expect(204);

      await api.get(`/api/history/${entry.historyId}`).expect(404);
      const { body: live } = await api.get(`/api/jobs/${job.id}`).expect(200);
      expect(live).toMatchObject({ id: job.id, jobId: job.jobId, name: "KEEPME" });
      expect(live.returnCode).not.toBe("CANCELED");
    } finally {
      mock.kill();
    }
  }, 15000);
});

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

// SPOOL-70: the mock restarts its job numbers and JES wraps its own, so two history
// rows can have the same id. The server's job with that id is the newer one.
describe("reused job IDs", () => {
  const job = { id: "ABC-JOB00016", jobId: "JOB00016", name: "ABC", owner: "SHARIB", status: "INPUT", returnCode: null };
  const submit = async (server, jcl, tags) => recordSubmitted(job, jcl, server.source, tags);
  const finish = async (server, returnCode) => recordStatus({ ...job, status: "OUTPUT", returnCode }, server.source);
  const summary = (rows) => rows.map(({ status, returnCode, idReused }) => [status, returnCode, idReused]);

  it("marks the older row, and keeps it marked if the newer one is deleted", async () => {
    const server = await startServer();
    await submit(server, "//ABC JOB 1");
    await finish(server, "CC 0008");
    expect(summary(await list(server))).toEqual([["OUTPUT", "CC 0008", false]]);
    await submit(server, "//ABC JOB 2");
    await finish(server, "CC 0000");
    const [newer, older] = await list(server);
    expect(summary([newer, older])).toEqual([["OUTPUT", "CC 0000", false], ["OUTPUT", "CC 0008", true]]);
    expect(await getSubmittedJcl(job.id, server.source, "env_default")).toBe("//ABC JOB 2");

    await server.api.delete(`/api/history/${newer.historyId}`).expect(204);
    expect((await server.api.get(`/api/history/${older.historyId}`).expect(200)).body.idReused).toBe(true);
    expect(await getSubmittedJcl(job.id, server.source, "env_default")).toBeNull();
  });

  it("never gives an unfinished older row the newer job's result", async () => {
    const server = await startServer();
    const finished = [];
    const stop = onJobFinished((entry) => finished.push(entry));
    await submit(server, "//ABC JOB 1"); // the server stopped before seeing this one finish
    await submit(server, "//ABC JOB 2");
    for (let i = 0; i < 3; i += 1) await finish(server, "CC 0012"); // every later look repeats the status
    stop();
    expect(summary(await list(server))).toEqual([["OUTPUT", "CC 0012", false], ["INPUT", null, true]]);
    expect(finished).toHaveLength(1);
    expect(await listUnfinishedJobs(server.source, "2000-01-01")).toEqual([]);
  });

  it("leaves the same ID in another environment or on the other server alone", async () => {
    db.prepare(
      "INSERT OR IGNORE INTO environments (id, org_id, name, zosmf_base_url, credentials, status, created_at) SELECT 'env_reuse', id, 'reuse', 'https://reuse.test', 'x', 'active', 't' FROM organizations LIMIT 1"
    ).run();
    const [server, other] = [await startServer(), await startServer()];
    await submit(server, "//ABC JOB 1");
    await submit(server, "//ABC JOB 2", { environmentId: "env_reuse" });
    await submit(other, "//ABC JOB 3");
    expect(summary(await list(server))).toEqual([["INPUT", null, false]]);
  });

  it("the migration marks reused IDs already in the database", () => {
    const old = new Database(":memory:");
    for (const sql of MIGRATIONS.slice(0, 11)) old.exec(sql);
    const add = old.prepare(
      `INSERT INTO job_history (api_id, job_id, name, owner, status, jcl, source, submitted_at, environment_id)
       VALUES (?, 'J', 'J', 'O', 'OUTPUT', 'x', ?, 't', ?)`
    );
    for (const row of [["A", "mock", null], ["A", "mainframe", null], ["B", "mock", null], ["A", "mock", null]]) add.run(...row);
    old.exec(MIGRATIONS[11]);
    expect(old.prepare("SELECT id_reused FROM job_history ORDER BY id").pluck().all()).toEqual([1, 0, 0, 0]);
    old.close();
  });
});
