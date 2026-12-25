import express from "express";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCOPE } from "./fixtures/scope.js";

// Covers the history retention policy (docs/api.md §Retention policy, SPOOL-34):
// rows past HISTORY_MAX_ROWS or HISTORY_MAX_AGE_DAYS are archived, never
// deleted, and stay reachable through the history API.
//
// lib/db.js reads the limits once, when it is imported, so each test sets the
// environment and imports fresh modules. Every import opens the same test
// database file; each test uses its own source so rows never mix.

const LIMIT_VARS = ["HISTORY_MAX_ROWS", "HISTORY_MAX_AGE_DAYS"];
const DAY_MS = 24 * 60 * 60 * 1000;
let sourceCounter = 0;
const openServers = [];

// Listens on 127.0.0.1 explicitly; see serve() in history.test.js for why.
async function serve(app) {
  const server = app.listen(0, "127.0.0.1");
  openServers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return request(server);
}

afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

// source: pass an earlier server's source to simulate a restart with new limits.
async function startServer(env = {}, source = `retention-${(sourceCounter += 1)}`) {
  for (const key of LIMIT_VARS) delete process.env[key];
  Object.assign(process.env, env);
  vi.resetModules();
  const dbModule = await import("../lib/db.js");
  const { createHistoryRouter } = await import("../routes/history-routes.js");
  const app = express();
  app.use(createHistoryRouter(source));

  let jobNumber = await countRowsIn(dbModule.db, source);
  // Submits like the servers do: recordSubmitted is what applies the policy.
  const submit = async (name = `JOB${jobNumber + 1}`) => {
    jobNumber += 1;
    const jobId = `JOB${String(jobNumber).padStart(5, "0")}`;
    const job = { id: `${name}-${jobId}`, jobId, name, owner: "SHARIB", status: "INPUT", returnCode: null, environmentId: DEFAULT_SCOPE.environmentId };
    await dbModule.recordSubmitted(job, `//${name} JOB (ACCT)\n//S1 EXEC PGM=IEFBR14`, source, DEFAULT_SCOPE);
    return job;
  };
  const countRows = async () => await countRowsIn(dbModule.db, source);
  return { ...dbModule, source, api: await serve(app), submit, countRows };
}

async function countRowsIn(db, source) {
  return (await db.get("SELECT count(*) AS n FROM job_history WHERE source = ?", [source])).n;
}

const names = (res) => res.body.map((row) => row.name);

afterEach(() => {
  for (const key of LIMIT_VARS) delete process.env[key];
  vi.useRealTimers();
});

describe("default policy (no variables set)", () => {
  it("keeps the newest 500 rows listed and archives the rest instead of deleting them", async () => {
    const server = await startServer();
    expect(server.HISTORY_MAX_ROWS).toBe(500);
    expect(server.HISTORY_MAX_AGE_DAYS).toBe(0);

    for (let i = 1; i <= 502; i += 1) await server.submit(`J${i}`);

    const current = await server.api.get("/api/history").expect(200);
    expect(current.body).toHaveLength(500);
    expect(current.body[0].name).toBe("J502");
    expect(current.body.at(-1).name).toBe("J3");

    // Under the old cap J1 and J2 were deleted. Now they are archived.
    const archived = await server.api.get("/api/history?archived=true").expect(200);
    expect(names(archived)).toEqual(["J2", "J1"]);
    expect(await server.countRows()).toBe(502);
  }, 30_000);
});

describe("archived rows are retrievable, not gone", () => {
  it("can be listed, read with their JCL, filtered and deleted", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: "2" });
    await server.submit("OLDEST");
    await server.submit("MIDDLE");
    await server.submit("NEWER");
    await server.submit("NEWEST");

    expect(names(await server.api.get("/api/history").expect(200))).toEqual(["NEWEST", "NEWER"]);

    const archived = await server.api.get("/api/history?archived=true").expect(200);
    expect(names(archived)).toEqual(["MIDDLE", "OLDEST"]);
    for (const row of archived.body) {
      expect(Date.parse(row.archivedAt)).not.toBeNaN();
    }

    const oldest = archived.body[1];
    const entry = await server.api.get(`/api/history/${oldest.historyId}`).expect(200);
    expect(entry.body).toMatchObject({ name: "OLDEST", archivedAt: oldest.archivedAt });
    expect(entry.body.jcl).toBe("//OLDEST JOB (ACCT)\n//S1 EXEC PGM=IEFBR14");

    expect(names(await server.api.get("/api/history?archived=true&name=old").expect(200))).toEqual(["OLDEST"]);

    await server.api.delete(`/api/history/${oldest.historyId}`).expect(204);
    await server.api.get(`/api/history/${oldest.historyId}`).expect(404);
    expect(await server.countRows()).toBe(3);
  });

  it("still get status updates if the job was unfinished when archived", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: "1" });
    const job = await server.submit("SLOWJOB");
    await server.submit("NEXTJOB");

    await server.recordStatus({ ...job, status: "OUTPUT", returnCode: "CC 0000" }, server.source);

    const [row] = (await server.api.get("/api/history?archived=true").expect(200)).body;
    expect(row).toMatchObject({ name: "SLOWJOB", status: "OUTPUT", returnCode: "CC 0000" });
    expect(row.finishedAt).not.toBeNull();
  });
});

describe("HISTORY_MAX_ROWS", () => {
  it("keeps that many rows listed", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: "3" });
    for (let i = 1; i <= 5; i += 1) await server.submit(`J${i}`);
    expect(names(await server.api.get("/api/history").expect(200))).toEqual(["J5", "J4", "J3"]);
    expect(names(await server.api.get("/api/history?archived=true").expect(200))).toEqual(["J2", "J1"]);
  });

  it("archives a row once and keeps its first archivedAt", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-20T10:00:00.000Z"), toFake: ["Date"] });
    const server = await startServer({ HISTORY_MAX_ROWS: "1" });
    await server.submit("FIRST");
    await server.submit("SECOND"); // archives FIRST at 10:00
    vi.setSystemTime(new Date("2026-11-20T11:00:00.000Z"));
    await server.submit("THIRD"); // archives SECOND at 11:00

    const archived = (await server.api.get("/api/history?archived=true").expect(200)).body;
    expect(archived.map((row) => [row.name, row.archivedAt])).toEqual([
      ["SECOND", "2026-11-20T11:00:00.000Z"],
      ["FIRST", "2026-11-20T10:00:00.000Z"],
    ]);
  });

  it("applies to each server's rows separately", async () => {
    const a = await startServer({ HISTORY_MAX_ROWS: "2" });
    const b = await startServer({ HISTORY_MAX_ROWS: "2" });
    await a.submit("A1");
    await a.submit("A2");
    await b.submit("B1");
    await b.submit("B2");
    await b.submit("B3");

    expect(names(await a.api.get("/api/history").expect(200))).toEqual(["A2", "A1"]);
    expect(await a.api.get("/api/history?archived=true").expect(200)).toHaveProperty("body", []);
    expect(names(await b.api.get("/api/history?archived=true").expect(200))).toEqual(["B1"]);
  });

  it("0 turns the row limit off", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: "0" });
    for (let i = 1; i <= 10; i += 1) await server.submit(`J${i}`);
    expect((await server.api.get("/api/history").expect(200)).body).toHaveLength(10);
  });

  it("raising it after a restart does not unarchive rows", async () => {
    const before = await startServer({ HISTORY_MAX_ROWS: "1" });
    await before.submit("J1");
    await before.submit("J2");
    const after = await startServer({ HISTORY_MAX_ROWS: "10" }, before.source);
    await after.submit("J3");
    expect(names(await after.api.get("/api/history").expect(200))).toEqual(["J3", "J2"]);
    expect(names(await after.api.get("/api/history?archived=true").expect(200))).toEqual(["J1"]);
  });

  it("lowering it after a restart archives the extra rows on the next submit", async () => {
    const before = await startServer({ HISTORY_MAX_ROWS: "10" });
    for (let i = 1; i <= 4; i += 1) await before.submit(`J${i}`);
    const after = await startServer({ HISTORY_MAX_ROWS: "2" }, before.source);
    expect((await after.api.get("/api/history").expect(200)).body).toHaveLength(4);
    await after.submit("J5");
    expect(names(await after.api.get("/api/history").expect(200))).toEqual(["J5", "J4"]);
    expect(names(await after.api.get("/api/history?archived=true").expect(200))).toEqual(["J3", "J2", "J1"]);
  });
});

describe("HISTORY_MAX_AGE_DAYS", () => {
  it("archives rows submitted more than that many days ago", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-01T12:00:00.000Z"), toFake: ["Date"] });
    const server = await startServer({ HISTORY_MAX_AGE_DAYS: "30" });
    await server.submit("OLD"); // Nov 1
    vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
    await server.submit("RECENT"); // Nov 15

    // Just under 30 days after OLD: nothing is old enough yet.
    vi.setSystemTime(new Date(Date.parse("2026-11-01T12:00:00.000Z") + 30 * DAY_MS - 1));
    await server.submit("CHECK1");
    expect(await server.api.get("/api/history?archived=true").expect(200)).toHaveProperty("body", []);

    // Just over 30 days after OLD.
    vi.setSystemTime(new Date(Date.parse("2026-11-01T12:00:00.000Z") + 30 * DAY_MS + 1));
    await server.submit("CHECK2");
    expect(names(await server.api.get("/api/history?archived=true").expect(200))).toEqual(["OLD"]);
    expect(names(await server.api.get("/api/history").expect(200))).toEqual(["CHECK2", "CHECK1", "RECENT"]);
    expect(await server.countRows()).toBe(4);
  });

  it("works together with the row limit", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-01T00:00:00.000Z"), toFake: ["Date"] });
    const server = await startServer({ HISTORY_MAX_ROWS: "2", HISTORY_MAX_AGE_DAYS: "7" });
    await server.submit("ANCIENT");
    vi.setSystemTime(new Date("2026-11-20T00:00:00.000Z"));
    await server.submit("A");
    await server.submit("B");
    await server.submit("C");
    expect(names(await server.api.get("/api/history").expect(200))).toEqual(["C", "B"]);
    expect(names(await server.api.get("/api/history?archived=true").expect(200))).toEqual(["A", "ANCIENT"]);
  });

  it("is off by default", async () => {
    vi.useFakeTimers({ now: new Date("2020-01-01T00:00:00.000Z"), toFake: ["Date"] });
    const server = await startServer();
    await server.submit("VERYOLD");
    vi.setSystemTime(new Date("2026-11-20T00:00:00.000Z"));
    await server.submit("NEW");
    expect(names(await server.api.get("/api/history").expect(200))).toEqual(["NEW", "VERYOLD"]);
  });
});

describe("invalid limits", () => {
  it.each([
    ["HISTORY_MAX_ROWS", "abc"],
    ["HISTORY_MAX_ROWS", "-1"],
    ["HISTORY_MAX_ROWS", "1.5"],
    ["HISTORY_MAX_AGE_DAYS", "30d"],
  ])("%s=%s stops startup with an error naming the variable", async (key, value) => {
    await expect(startServer({ [key]: value })).rejects.toThrow(`${key} must be a whole number`);
  });

  it("treats an empty or blank value as unset", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: " ", HISTORY_MAX_AGE_DAYS: "" });
    expect(server.HISTORY_MAX_ROWS).toBe(500);
    expect(server.HISTORY_MAX_AGE_DAYS).toBe(0);
  });

  it("allows spaces around a number", async () => {
    const server = await startServer({ HISTORY_MAX_ROWS: " 25 " });
    expect(server.HISTORY_MAX_ROWS).toBe(25);
  });
});
