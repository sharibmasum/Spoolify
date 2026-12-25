import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listHistory, recordSubmitted } from "../lib/db.js";
import { advanceClock } from "./fixtures/clock.js";
import { createScheduler } from "../lib/scheduler.js";
import { createScheduleRouter } from "../routes/schedule-routes.js";
import { defaultEnvironment } from "../lib/environment-scope.js";

const DEFAULT_SCOPE = { environmentId: "env_default", orgId: "org_default" };

// Covers /api/schedules (docs/api.md §Schedules) and the scheduler's state
// machine: arming, firing, pause/resume, delete, lastError, and re-arming after
// a restart. Time is faked, so "wait a minute" is instant and deterministic.
// Only timers and Date are faked; setImmediate/nextTick stay real so the HTTP
// requests supertest makes still complete.

const START = new Date("2026-12-01T12:00:30.000Z"); // 30s into a minute
const at = (iso) => new Date(iso).toISOString();
const JCL = "//NIGHTLY JOB (ACCT)\n//S1 EXEC PGM=IEFBR14";

let sourceCounter = 0;

// One "server process": a scheduler plus the router both servers mount, over a
// source of its own so tests never see each other's schedules. submit mirrors
// the servers' real submit path: it records the job in history and returns it.
// Set submit.failWith to make the next fires reject, like a missing .env or a
// mainframe login rejection would.
async function startServer({ source = `test-${(sourceCounter += 1)}`, username } = {}) {
  let jobNumber = 0;
  const submit = vi.fn(async (jcl, { scheduleId, owner }) => {
    if (submit.failWith) throw new Error(submit.failWith);
    jobNumber += 1;
    const jobId = `JOB${String(jobNumber).padStart(5, "0")}`;
    const name = /^\/\/(\S+)/.exec(jcl)[1];
    const job = { id: `${name}-${jobId}`, jobId, name, owner: owner ?? "MOCK", status: "INPUT", returnCode: null };
    await recordSubmitted(job, jcl, source, { scheduleId });
    return job;
  });
  const scheduler = createScheduler({ source, submit });
  // The default environment, plus a logged-in user if the test names one.
  const requireAuth = username
    ? [
        (req, res, next) => {
          req.username = username;
          next();
        },
      ]
    : [];
  const app = express();
  app.use(express.json());
  app.use(createScheduleRouter(scheduler, source, { write: [defaultEnvironment, ...requireAuth] }));
  await scheduler.start();
  return { source, submit, scheduler, api: request(app) };
}

// The process dies: every armed timer is gone, and the clock moves on while
// nothing is running. Then a new process starts over the same database.
async function restartAt(server, iso) {
  vi.clearAllTimers();
  vi.setSystemTime(new Date(iso));
  return startServer({ source: server.source });
}

const advanceTo = (iso) => advanceClock(Date.parse(iso) - Date.now(), 30_000);

const create = (server, body) => server.api.post("/api/schedules").send(body);
const get = async (server, id) => (await server.api.get(`/api/schedules/${id}`).expect(200)).body;
const setEnabled = (server, id, enabled) => server.api.patch(`/api/schedules/${id}`).send({ enabled });

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /api/schedules", () => {
  it("creates a cron schedule armed for its next time", async () => {
    const server = await startServer();
    const res = await create(server, { jcl: JCL, cron: "*/5 * * * *" }).expect(201);

    expect(res.headers.location).toBe(`/api/schedules/${res.body.id}`);
    expect(res.body).toMatchObject({
      owner: null,
      name: "NIGHTLY", // defaults to the JCL job name
      jcl: JCL,
      cron: "*/5 * * * *",
      runAt: null,
      enabled: true,
      createdAt: at("2026-12-01T12:00:30Z"),
      lastRunAt: null,
      nextRunAt: at("2026-12-01T12:05:00Z"),
      lastJobId: null,
      lastError: null,
    });
    expect(typeof res.body.timezone).toBe("string");
    expect(server.submit).not.toHaveBeenCalled();
  });

  it("creates a one-off schedule, normalizing runAt to UTC", async () => {
    const server = await startServer();
    const res = await create(server, { name: "  Once  ", jcl: JCL, runAt: "2026-12-01T08:00:00-05:00" }).expect(201);

    expect(res.body).toMatchObject({
      name: "Once",
      cron: null,
      runAt: at("2026-12-01T13:00:00Z"),
      enabled: true,
      nextRunAt: at("2026-12-01T13:00:00Z"),
    });
  });

  it("collapses extra whitespace in a cron expression", async () => {
    const res = await create(await startServer(), { jcl: JCL, cron: " 0   2 * * * " }).expect(201);
    expect(res.body.cron).toBe("0 2 * * *");
  });

  it("stamps the logged-in user as owner and passes it to submit", async () => {
    const server = await startServer({ username: "ALICE" });
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);
    expect(body.owner).toBe("ALICE");

    await advanceTo("2026-12-01T12:01:00Z");
    expect(server.submit).toHaveBeenCalledWith(JCL, { scheduleId: body.id, owner: "ALICE", ...DEFAULT_SCOPE });
  });

  it.each([
    ["neither cron nor runAt", { jcl: JCL }, /exactly one of cron/],
    ["both cron and runAt", { jcl: JCL, cron: "* * * * *", runAt: "2026-12-02T00:00:00Z" }, /exactly one of cron/],
    ["a 6-field (seconds) cron", { jcl: JCL, cron: "0 * * * * *" }, /5-field/],
    ["an invalid cron", { jcl: JCL, cron: "61 * * * *" }, /Invalid cron/],
    ["a runAt in the past", { jcl: JCL, runAt: "2026-12-01T12:00:00Z" }, /in the future/],
    ["a runAt without a time zone", { jcl: JCL, runAt: "2026-12-02T00:00:00" }, /time zone/],
    ["a runAt that is not a date", { jcl: JCL, runAt: "tomorrow" }, /time zone/],
    ["jcl without a JOB statement", { jcl: "//S1 EXEC PGM=IEFBR14", cron: "* * * * *" }, /JOB statement/],
    ["missing jcl", { cron: "* * * * *" }, /JOB statement/],
    ["an empty name", { name: "  ", jcl: JCL, cron: "* * * * *" }, /name/],
    ["a name over 100 characters", { name: "x".repeat(101), jcl: JCL, cron: "* * * * *" }, /name/],
    ["an unknown field", { jcl: JCL, cron: "* * * * *", owner: "BOB" }, /Unknown field: owner/],
    ["a non-object body", [JCL], /JSON object/],
  ])("rejects %s with 400", async (_, body, message) => {
    const server = await startServer();
    const res = await create(server, body).expect(400);
    expect(res.body.error).toMatch(message);
    expect(await server.scheduler.list("env_default")).toEqual([]);
  });

  it("rejects a non-JSON body with 415", async () => {
    await (await startServer()).api.post("/api/schedules").type("text/plain").send(JCL).expect(415);
  });
});

describe("GET /api/schedules", () => {
  it("lists schedules oldest first and gets one by id", async () => {
    const server = await startServer();
    const first = (await create(server, { name: "A", jcl: JCL, cron: "0 1 * * *" }).expect(201)).body;
    const second = (await create(server, { name: "B", jcl: JCL, runAt: "2026-12-05T00:00:00Z" }).expect(201)).body;

    const list = (await server.api.get("/api/schedules").expect(200)).body;
    expect(list.map((s) => s.name)).toEqual(["A", "B"]);
    expect(await get(server, second.id)).toEqual(second);
    expect(await get(server, first.id)).toEqual(first);
  });

  it.each(["999999", "abc", "0", "-1"])("returns 404 for unknown id %s", async (id) => {
    await (await startServer()).api.get(`/api/schedules/${id}`).expect(404);
  });

  it("does not show another server's schedules", async () => {
    const mine = await startServer();
    const theirs = await startServer();
    const { body } = await create(theirs, { jcl: JCL, cron: "* * * * *" }).expect(201);

    expect((await mine.api.get("/api/schedules").expect(200)).body).toEqual([]);
    await mine.api.get(`/api/schedules/${body.id}`).expect(404);
  });
});

describe("firing", () => {
  it("fires a cron schedule at each scheduled time and records the run", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);

    await advanceTo("2026-12-01T12:00:59Z");
    expect(server.submit).not.toHaveBeenCalled();

    await advanceTo("2026-12-01T12:01:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
    expect(server.submit).toHaveBeenCalledWith(JCL, { scheduleId: body.id, owner: null, ...DEFAULT_SCOPE });
    expect(await get(server, body.id)).toMatchObject({
      enabled: true,
      lastRunAt: at("2026-12-01T12:01:00Z"),
      nextRunAt: at("2026-12-01T12:02:00Z"),
      lastJobId: "NIGHTLY-JOB00001",
      lastError: null,
    });

    await advanceTo("2026-12-01T12:03:00Z");
    expect(server.submit).toHaveBeenCalledTimes(3);
    expect((await get(server, body.id)).lastJobId).toBe("NIGHTLY-JOB00003");
  });

  it("fires a one-off schedule once at runAt, then disables it", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, runAt: "2026-12-01T12:10:00Z" }).expect(201);

    await advanceTo("2026-12-01T12:09:59.999Z");
    expect(server.submit).not.toHaveBeenCalled();

    await advanceTo("2026-12-01T12:10:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
    expect(await get(server, body.id)).toMatchObject({
      enabled: false,
      lastRunAt: at("2026-12-01T12:10:00Z"),
      nextRunAt: null,
      lastJobId: "NIGHTLY-JOB00001",
    });

    await advanceTo("2026-12-02T12:10:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it("waits past setTimeout's 24.8-day limit for a far-off runAt", async () => {
    const server = await startServer();
    await create(server, { jcl: JCL, runAt: "2027-01-15T00:00:00Z" }).expect(201);

    await advanceTo("2027-01-14T23:59:59Z");
    expect(server.submit).not.toHaveBeenCalled();
    await advanceTo("2027-01-15T00:00:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH /api/schedules/:id (pause/resume)", () => {
  it("pausing stops a cron schedule immediately and resuming re-arms it from its next time", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);

    const paused = (await setEnabled(server, body.id, false).expect(200)).body;
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null });

    await advanceTo("2026-12-01T12:05:30Z");
    expect(server.submit).not.toHaveBeenCalled();

    const resumed = (await setEnabled(server, body.id, true).expect(200)).body;
    expect(resumed).toMatchObject({ enabled: true, nextRunAt: at("2026-12-01T12:06:00Z") });

    await advanceTo("2026-12-01T12:06:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1); // the paused minutes are not replayed
  });

  it("pausing and resuming a one-off before runAt keeps its original time", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, runAt: "2026-12-01T12:10:00Z" }).expect(201);

    await setEnabled(server, body.id, false).expect(200);
    await advanceTo("2026-12-01T12:05:00Z");
    const resumed = (await setEnabled(server, body.id, true).expect(200)).body;
    expect(resumed).toMatchObject({ enabled: true, nextRunAt: at("2026-12-01T12:10:00Z") });

    await advanceTo("2026-12-01T12:10:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it("resuming a paused one-off whose runAt has passed returns 409 and leaves it paused", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, runAt: "2026-12-01T12:10:00Z" }).expect(201);
    await setEnabled(server, body.id, false).expect(200);

    await advanceTo("2026-12-01T12:15:00Z");
    const res = await setEnabled(server, body.id, true).expect(409);
    expect(res.body.error).toMatch(/runAt has passed/);
    expect(await get(server, body.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(server.submit).not.toHaveBeenCalled();
  });

  it("resuming a one-off that already fired returns 409", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, runAt: "2026-12-01T12:10:00Z" }).expect(201);
    await advanceTo("2026-12-01T12:10:00Z");

    await setEnabled(server, body.id, true).expect(409);
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it("resuming an enabled schedule does not arm it twice", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);

    await setEnabled(server, body.id, true).expect(200);
    await advanceTo("2026-12-01T12:01:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an empty body", {}],
    ["a non-boolean", { enabled: "false" }],
    ["extra fields", { enabled: true, name: "X" }],
  ])("rejects %s with 400", async (_, payload) => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);
    await server.api.patch(`/api/schedules/${body.id}`).send(payload).expect(400);
  });

  it("returns 404 for an unknown schedule", async () => {
    await setEnabled(await startServer(), 999999, false).expect(404);
  });
});

describe("DELETE /api/schedules/:id", () => {
  it("stops and removes the schedule, keeping the jobs it already submitted", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);
    await advanceTo("2026-12-01T12:01:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);

    await server.api.delete(`/api/schedules/${body.id}`).expect(204);
    await server.api.get(`/api/schedules/${body.id}`).expect(404);
    await server.api.get(`/api/schedules/${body.id}/history`).expect(404);

    await advanceTo("2026-12-01T12:05:00Z");
    expect(server.submit).toHaveBeenCalledTimes(1);
    expect((await listHistory({}, server.source, "env_default")).map((job) => job.id)).toEqual(["NIGHTLY-JOB00001"]);
  });

  it("returns 404 for an unknown schedule", async () => {
    await (await startServer()).api.delete("/api/schedules/999999").expect(404);
  });
});

describe("GET /api/schedules/:id/history", () => {
  it("lists only this schedule's jobs, newest first", async () => {
    const server = await startServer();
    const nightly = (await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201)).body;
    await create(server, { jcl: "//OTHER JOB\n//S1 EXEC PGM=IEFBR14", cron: "* * * * *" }).expect(201);
    expect((await server.api.get(`/api/schedules/${nightly.id}/history`).expect(200)).body).toEqual([]);

    await advanceTo("2026-12-01T12:02:00Z");
    const history = (await server.api.get(`/api/schedules/${nightly.id}/history`).expect(200)).body;
    expect(history.map((job) => job.name)).toEqual(["NIGHTLY", "NIGHTLY"]);
    expect(history.map((job) => job.submittedAt)).toEqual([at("2026-12-01T12:02:00Z"), at("2026-12-01T12:01:00Z")]);
  });

  it("returns 404 for an unknown schedule", async () => {
    await (await startServer()).api.get("/api/schedules/999999/history").expect(404);
  });
});

describe("lastError", () => {
  it("is set by a failed fire, keeps the schedule armed, and is cleared by the next success", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, cron: "* * * * *" }).expect(201);

    server.submit.failWith = "Mainframe login rejected";
    await advanceTo("2026-12-01T12:01:00Z");
    expect(await get(server, body.id)).toMatchObject({
      enabled: true,
      lastRunAt: at("2026-12-01T12:01:00Z"),
      nextRunAt: at("2026-12-01T12:02:00Z"),
      lastJobId: null,
      lastError: "Mainframe login rejected",
    });

    server.submit.failWith = undefined;
    await advanceTo("2026-12-01T12:02:00Z");
    expect(await get(server, body.id)).toMatchObject({
      enabled: true,
      lastJobId: "NIGHTLY-JOB00001",
      lastError: null,
    });
  });

  it("is set when a one-off's only fire fails (the one-off is then finished)", async () => {
    const server = await startServer();
    const { body } = await create(server, { jcl: JCL, runAt: "2026-12-01T12:10:00Z" }).expect(201);

    server.submit.failWith = "server/.env is missing";
    await advanceTo("2026-12-01T12:10:00Z");
    expect(await get(server, body.id)).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastJobId: null,
      lastError: "server/.env is missing",
    });
  });
});

describe("restart", () => {
  it("re-arms a recurring schedule for its next time without catching up on missed runs", async () => {
    const before = await startServer();
    const { body } = await create(before, { jcl: JCL, cron: "* * * * *" }).expect(201);

    const after = await restartAt(before, "2026-12-01T12:05:30Z"); // missed 12:01–12:05
    await advanceClock(0, 1);
    expect(after.submit).not.toHaveBeenCalled();
    expect(await get(after, body.id)).toMatchObject({ enabled: true, nextRunAt: at("2026-12-01T12:06:00Z") });

    await advanceTo("2026-12-01T12:06:00Z");
    expect(after.submit).toHaveBeenCalledTimes(1);
  });

  it("fires a one-off whose runAt passed while down exactly once, immediately on start", async () => {
    const before = await startServer();
    const { body } = await create(before, { jcl: JCL, runAt: "2026-12-01T12:02:00Z" }).expect(201);

    const after = await restartAt(before, "2026-12-01T12:05:00Z");
    await advanceClock(0, 1);
    expect(after.submit).toHaveBeenCalledTimes(1);
    expect(await get(after, body.id)).toMatchObject({
      enabled: false,
      lastRunAt: at("2026-12-01T12:05:00Z"),
      nextRunAt: null,
      lastJobId: "NIGHTLY-JOB00001",
    });

    await advanceTo("2026-12-02T00:00:00Z");
    const again = await restartAt(after, "2026-12-02T00:00:00Z");
    await advanceTo("2026-12-03T00:00:00Z");
    expect(after.submit).toHaveBeenCalledTimes(1);
    expect(again.submit).not.toHaveBeenCalled();
  });

  it("re-arms a one-off whose runAt is still ahead for that time, not immediately", async () => {
    const before = await startServer();
    const { body } = await create(before, { jcl: JCL, runAt: "2026-12-01T13:00:00Z" }).expect(201);

    const after = await restartAt(before, "2026-12-01T12:30:00Z");
    await advanceClock(0, 1);
    expect(after.submit).not.toHaveBeenCalled();
    expect((await get(after, body.id)).nextRunAt).toBe(at("2026-12-01T13:00:00Z"));

    await advanceTo("2026-12-01T13:00:00Z");
    expect(after.submit).toHaveBeenCalledTimes(1);
  });

  it("does not arm paused schedules", async () => {
    const before = await startServer();
    const cronSchedule = (await create(before, { jcl: JCL, cron: "* * * * *" }).expect(201)).body;
    const oneOff = (await create(before, { jcl: JCL, runAt: "2026-12-01T12:02:00Z" }).expect(201)).body;
    await setEnabled(before, cronSchedule.id, false).expect(200);
    await setEnabled(before, oneOff.id, false).expect(200);

    const after = await restartAt(before, "2026-12-01T12:05:00Z");
    await advanceTo("2026-12-01T13:00:00Z");
    expect(after.submit).not.toHaveBeenCalled();
    expect(await get(after, cronSchedule.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(await get(after, oneOff.id)).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("keeps lastError across a restart until the next successful fire", async () => {
    const before = await startServer();
    const { body } = await create(before, { jcl: JCL, cron: "* * * * *" }).expect(201);
    before.submit.failWith = "Mainframe login rejected";
    await advanceTo("2026-12-01T12:01:00Z");

    const after = await restartAt(before, "2026-12-01T12:01:30Z");
    expect((await get(after, body.id)).lastError).toBe("Mainframe login rejected");

    await advanceTo("2026-12-01T12:02:00Z");
    expect(await get(after, body.id)).toMatchObject({ lastError: null, lastJobId: "NIGHTLY-JOB00001" });
  });
});
