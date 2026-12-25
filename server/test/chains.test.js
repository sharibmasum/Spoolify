import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordStatus, recordSubmitted } from "../lib/db.js";
import { advanceClock } from "./fixtures/clock.js";
import { createChainRunner, passed } from "../lib/jobChains.js";
import { createChainRouter } from "../routes/chain-routes.js";
import { defaultEnvironment } from "../lib/environment-scope.js";
import { DEFAULT_SCOPE } from "./fixtures/scope.js";

// Covers /api/chains (docs/api.md §Job chains) and the chain state machine:
// step transitions, the CC 0004 threshold, cancel, the 30-minute step timeout,
// and restart marking running chains failed. Time is faked (see testing.md).

const START = new Date("2026-12-01T12:00:00.000Z");
const POLL_MS = 1000;
const RUN_MS = 3000; // how long a fake job takes to reach OUTPUT
const jcl = (name) => `//${name} JOB (ACCT)\n//S1 EXEC PGM=IEFBR14`;

let sourceCounter = 0;

// One "server process": a chain runner plus the router both servers mount,
// over a fake mainframe. Each step may say how its job ends, like the mock's
// mockResult: a return code ("CC 0008", "JCL ERROR", ...), "NONE" for OUTPUT
// with no return code, or "HELD" for a job that never finishes. Default CC 0000.
async function startServer({ source = `test-${(sourceCounter += 1)}`, username } = {}) {
  const jobs = new Map();
  let jobNumber = 0;

  const submit = vi.fn(async ({ jcl: text, result = "CC 0000" }, { chainId, chainStep }) => {
    if (submit.failWith) throw new Error(submit.failWith);
    jobNumber += 1;
    const jobId = `JOB${String(jobNumber).padStart(5, "0")}`;
    const name = /^\/\/(\S+)/.exec(text)[1];
    const job = { id: `${name}-${jobId}`, jobId, name, owner: "MOCK", status: "INPUT", returnCode: null, environmentId: DEFAULT_SCOPE.environmentId };
    jobs.set(job.id, job);
    await recordSubmitted(job, text, source, { chainId, chainStep, ...DEFAULT_SCOPE });
    setTimeout(() => (job.status = "ACTIVE"), RUN_MS / 2);
    if (result !== "HELD") {
      setTimeout(async () => {
        Object.assign(job, { status: "OUTPUT", returnCode: result === "NONE" ? null : result });
        await recordStatus(job, source);
      }, RUN_MS);
    }
    return { ...job };
  });

  const getJob = vi.fn(async (id) => {
    if (getJob.failWith) throw getJob.failWith;
    const job = jobs.get(id);
    if (!job) throw Object.assign(new Error("Job not found"), { status: 404 });
    return { ...job };
  });

  const chains = createChainRunner({ source, submit, getJob, pollMs: POLL_MS });
  await chains.start();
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
  app.use(createChainRouter(chains, { write: [defaultEnvironment, ...requireAuth], stepFields: { result: () => null } }));
  return { source, submit, getJob, jobs, chains, api: request(app) };
}

// The process dies (every timer is gone) and a new one starts over the same database.
async function restart(server) {
  vi.clearAllTimers();
  return startServer({ source: server.source });
}

const startChain = (server, steps) => server.api.post("/api/chains").send({ steps });
const get = async (server, id) => (await server.api.get(`/api/chains/${id}`).expect(200)).body;
const states = (chain) => chain.steps.map((step) => step.state);
const advance = (ms) => advanceClock(ms, POLL_MS);
// Long enough for every step of a short chain to run and be noticed.
const runToEnd = () => advance(60_000);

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

describe("POST /api/chains", () => {
  it("starts the chain with the first step already running", async () => {
    const server = await startServer();
    const res = await startChain(server, [jcl("EXTRACT"), jcl("SORT"), jcl("REPORT")]).expect(202);

    expect(res.headers.location).toBe(`/api/chains/${res.body.id}`);
    expect(res.body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(res.body).toMatchObject({ owner: null, status: "running", error: null, finishedAt: null });
    expect(res.body.steps.map((s) => [s.step, s.name, s.state])).toEqual([
      [0, "EXTRACT", "running"],
      [1, "SORT", "pending"],
      [2, "REPORT", "pending"],
    ]);
    await advance(0); // the chain runs in the background
    expect(server.submit).toHaveBeenCalledTimes(1);
    expect(server.submit).toHaveBeenCalledWith(
      { jcl: jcl("EXTRACT"), name: "EXTRACT" },
      { owner: null, chainId: res.body.id, chainStep: 0, environmentId: "env_default", orgId: "org_default" }
    );
  });

  it("stamps the logged-in user as owner and passes it to every submit", async () => {
    const server = await startServer({ username: "ALICE" });
    const { body } = await startChain(server, [jcl("A"), jcl("B")]).expect(202);
    expect(body.owner).toBe("ALICE");

    await runToEnd();
    expect(server.submit.mock.calls.map(([, tags]) => tags.owner)).toEqual(["ALICE", "ALICE"]);
  });

  it("accepts 20 steps", async () => {
    const steps = Array.from({ length: 20 }, (_, i) => jcl(`S${i}`));
    const { body } = await startChain(await startServer(), steps).expect(202);
    expect(body.steps).toHaveLength(20);
  });

  it.each([
    ["no steps", { steps: [] }, /1 to 20/],
    ["21 steps", { steps: Array.from({ length: 21 }, () => jcl("S")) }, /1 to 20/],
    ["steps that is not an array", { steps: jcl("S") }, /1 to 20/],
    ["a later step without a JOB statement", { steps: [jcl("A"), "//S1 EXEC PGM=IEFBR14"] }, /Step 2: jcl/],
    ["a step that is not JCL", { steps: [jcl("A"), 42] }, /Step 2 must be a JCL string/],
    ["an unknown step field", { steps: [{ jcl: jcl("A"), retries: 3 }] }, /unknown field: retries/],
    ["an unknown body field", { steps: [jcl("A")], name: "X" }, /Unknown field: name/],
    ["a non-object body", [jcl("A")], /JSON object/],
  ])("rejects %s with 400 and submits nothing", async (_, body, message) => {
    const server = await startServer();
    const res = await server.api.post("/api/chains").send(body).expect(400);
    expect(res.body.error).toMatch(message);
    expect(server.submit).not.toHaveBeenCalled();
    expect(await server.chains.list(DEFAULT_SCOPE)).toEqual([]);
  });

  it("rejects a non-JSON body with 415", async () => {
    await (await startServer()).api.post("/api/chains").type("text/plain").send(jcl("A")).expect(415);
  });
});

describe("GET /api/chains", () => {
  it("lists chains newest first and gets one by id", async () => {
    const server = await startServer();
    const first = (await startChain(server, [jcl("FIRST")]).expect(202)).body;
    await advance(1000);
    const second = (await startChain(server, [jcl("SECOND")]).expect(202)).body;

    const list = (await server.api.get("/api/chains").expect(200)).body;
    expect(list.map((c) => c.id)).toEqual([second.id, first.id]);
    expect((await get(server, first.id)).steps[0].name).toBe("FIRST");
  });

  it.each(["not-a-uuid", "00000000-0000-4000-8000-000000000000"])("returns 404 for unknown id %s", async (id) => {
    const server = await startServer();
    await server.api.get(`/api/chains/${id}`).expect(404);
    await server.api.get(`/api/chains/${id}/history`).expect(404);
    await server.api.post(`/api/chains/${id}/cancel`).expect(404);
  });

  it("does not show another server's chains", async () => {
    const mine = await startServer();
    const { body } = await startChain(await startServer(), [jcl("A")]).expect(202);
    expect((await mine.api.get("/api/chains").expect(200)).body).toEqual([]);
    await mine.api.get(`/api/chains/${body.id}`).expect(404);
  });
});

describe("step state machine", () => {
  it("runs every step in order and succeeds when all pass", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B"), jcl("C")]).expect(202);

    // Step 2 is not submitted until step 1's job reaches OUTPUT.
    await advance(RUN_MS - 1);
    expect(server.submit).toHaveBeenCalledTimes(1);
    const midway = await get(server, body.id);
    expect(states(midway)).toEqual(["running", "pending", "pending"]);
    expect(midway.steps[0].job).toMatchObject({ id: "A-JOB00001", jobId: "JOB00001", status: "ACTIVE" });

    await runToEnd();
    const done = await get(server, body.id);
    expect(done).toMatchObject({ status: "succeeded", error: null });
    expect(done.finishedAt).not.toBeNull();
    expect(states(done)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(done.steps.map((s) => s.job.returnCode)).toEqual(["CC 0000", "CC 0000", "CC 0000"]);
    expect(server.submit).toHaveBeenCalledTimes(3);
  });

  it("stops at a failing middle step and skips every step after it", async () => {
    const server = await startServer();
    const steps = [jcl("EXTRACT"), { jcl: jcl("SORT"), result: "CC 0008" }, jcl("REPORT"), jcl("ARCHIVE"), jcl("NOTIFY")];
    const { body } = await startChain(server, steps).expect(202);

    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({ status: "failed", error: "Step 2 ended with CC 0008" });
    expect(states(chain)).toEqual(["succeeded", "failed", "skipped", "skipped", "skipped"]);
    expect(chain.steps[1]).toMatchObject({ job: { status: "OUTPUT", returnCode: "CC 0008" }, error: null });
    expect(chain.steps.slice(2).every((s) => s.job === null && s.error === null)).toBe(true);
    expect(server.submit).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["CC 0000", "succeeded"],
    ["CC 0004", "succeeded"],
    ["CC 0005", "failed"],
    ["CC 0008", "failed"],
    ["JCL ERROR", "failed"],
    ["ABEND S0C7", "failed"],
    ["CANCELED", "failed"],
    ["NONE", "failed"],
  ])("a step ending with %s is %s", async (result, state) => {
    const server = await startServer();
    const { body } = await startChain(server, [{ jcl: jcl("A"), result }, jcl("B")]).expect(202);

    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain.steps[0].state).toBe(state);
    expect(chain.steps[1].state).toBe(state === "succeeded" ? "succeeded" : "skipped");
    if (result === "NONE") expect(chain.error).toBe("Step 1 ended with no return code");
  });

  it("passed() accepts only CC 0000 through CC 0004", () => {
    expect(["CC 0000", "CC 0004", "CC4"].map(passed)).toEqual([true, true, true]);
    expect(["CC 0005", "CC 0008", "JCL ERROR", "ABEND S0C7", "ABEND U0016", "CANCELED", null, undefined, ""].map(passed))
      .toEqual(Array(9).fill(false));
  });

  it("fails the step and chain when a submit is rejected", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B"), jcl("C")]).expect(202);
    await advance(RUN_MS - 1); // step 1's job is about to finish; step 2 not yet submitted
    expect(server.submit).toHaveBeenCalledTimes(1);

    server.submit.failWith = "Mainframe login rejected";
    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({ status: "failed", error: "Step 2 failed: Mainframe login rejected" });
    expect(states(chain)).toEqual(["succeeded", "failed", "skipped"]);
    expect(chain.steps[1]).toMatchObject({ job: null, error: "Mainframe login rejected" });
  });

  it("keeps waiting through a transient lookup error", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B")]).expect(202);

    server.getJob.failWith = new Error("socket hang up");
    await advance(10_000);
    expect((await get(server, body.id)).status).toBe("running");

    server.getJob.failWith = undefined;
    await runToEnd();
    expect((await get(server, body.id)).status).toBe("succeeded");
  });

  it.each([401, 404])("fails the step when a lookup returns %i", async (status) => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B")]).expect(202);

    server.getJob.failWith = Object.assign(new Error(`Lookup failed with ${status}`), { status });
    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({ status: "failed", error: `Step 1 failed: Lookup failed with ${status}` });
    expect(states(chain)).toEqual(["failed", "skipped"]);
    expect(server.getJob).toHaveBeenCalledTimes(1); // no retry: retrying a rejected login can lock the account
  });
});

describe("30-minute step timeout", () => {
  it("fails a step whose job has not reached OUTPUT in 30 minutes, and skips the rest", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), { jcl: jcl("HELD"), result: "HELD" }, jcl("C")]).expect(202);
    await advance(RUN_MS + POLL_MS); // step 1 done, step 2 submitted at about 12:00:04
    const heldAt = Date.now();

    await advance(30 * 60 * 1000 - 2 * POLL_MS);
    expect(states(await get(server, body.id))).toEqual(["succeeded", "running", "pending"]);

    await advance(3 * POLL_MS);
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({
      status: "failed",
      error: "Step 2 failed: Job HELD-JOB00002 did not finish within 30 minutes",
    });
    expect(states(chain)).toEqual(["succeeded", "failed", "skipped"]);
    expect(chain.steps[1]).toMatchObject({
      job: { id: "HELD-JOB00002", status: "ACTIVE" },
      error: "Job HELD-JOB00002 did not finish within 30 minutes",
    });
    expect(Date.parse(chain.finishedAt) - heldAt).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(server.submit).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/chains/:id/cancel", () => {
  it("stops before the next step, without canceling the running job, which still updates its step", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B"), jcl("C")]).expect(202);
    await advance(RUN_MS / 2);

    const canceled = (await server.api.post(`/api/chains/${body.id}/cancel`).expect(200)).body;
    expect(canceled.status).toBe("canceled");
    expect(canceled.finishedAt).not.toBeNull();
    expect(states(canceled)).toEqual(["running", "skipped", "skipped"]);

    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({ status: "canceled", finishedAt: canceled.finishedAt, error: null });
    expect(states(chain)).toEqual(["succeeded", "skipped", "skipped"]);
    expect(chain.steps[0].job).toMatchObject({ status: "OUTPUT", returnCode: "CC 0000" });
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it("keeps the canceled status when the running step's job then fails", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [{ jcl: jcl("A"), result: "CC 0012" }, jcl("B")]).expect(202);
    await server.api.post(`/api/chains/${body.id}/cancel`).expect(200);

    await runToEnd();
    const chain = await get(server, body.id);
    expect(chain).toMatchObject({ status: "canceled", error: null });
    expect(states(chain)).toEqual(["failed", "skipped"]);
  });

  it.each([
    ["succeeded", [jcl("A")]],
    ["failed", [{ jcl: jcl("A"), result: "CC 0008" }]],
  ])("returns 409 for a chain that already %s", async (status, steps) => {
    const server = await startServer();
    const { body } = await startChain(server, steps).expect(202);
    await runToEnd();
    expect((await get(server, body.id)).status).toBe(status);

    const res = await server.api.post(`/api/chains/${body.id}/cancel`).expect(409);
    expect(res.body.error).toMatch(/already finished/);
  });

  it("returns 409 for a chain canceled twice", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A")]).expect(202);
    await server.api.post(`/api/chains/${body.id}/cancel`).expect(200);
    await server.api.post(`/api/chains/${body.id}/cancel`).expect(409);
  });
});

describe("GET /api/chains/:id/history", () => {
  it("lists the jobs this chain submitted, in step order", async () => {
    const server = await startServer();
    const { body } = await startChain(server, [jcl("A"), jcl("B"), { jcl: jcl("C"), result: "CC 0008" }, jcl("D")]).expect(202);
    await startChain(server, [jcl("OTHER")]).expect(202);
    await runToEnd();

    const history = (await server.api.get(`/api/chains/${body.id}/history`).expect(200)).body;
    expect(history.map((job) => [job.chainStep, job.name, job.returnCode])).toEqual([
      [0, "A", "CC 0000"],
      [1, "B", "CC 0000"],
      [2, "C", "CC 0008"],
    ]);
    expect(history.every((job) => job.chainId === body.id)).toBe(true);
  });
});

describe("restart", () => {
  it("marks a running chain failed: its in-flight step failed, unsubmitted steps skipped", async () => {
    const before = await startServer();
    const { body } = await startChain(before, [jcl("A"), jcl("B"), jcl("C"), jcl("D")]).expect(202);
    await advance(RUN_MS + POLL_MS + RUN_MS / 2); // A done, B submitted and still running
    expect(states(await get(before, body.id))).toEqual(["succeeded", "running", "pending", "pending"]);

    const after = await restart(before);
    const chain = await get(after, body.id);
    expect(chain).toMatchObject({ status: "failed", error: "The server restarted while this chain was running" });
    expect(chain.finishedAt).not.toBeNull();
    expect(states(chain)).toEqual(["succeeded", "failed", "skipped", "skipped"]);
    expect(chain.steps[1]).toMatchObject({
      job: { id: "B-JOB00002" }, // the job was submitted, and keeps running on the mainframe
      error: "The server restarted before this step finished",
    });

    await runToEnd();
    expect(after.submit).not.toHaveBeenCalled();
    await after.api.post(`/api/chains/${body.id}/cancel`).expect(409);
  });

  it("leaves finished chains alone", async () => {
    const before = await startServer();
    const ok = (await startChain(before, [jcl("A")]).expect(202)).body;
    const bad = (await startChain(before, [{ jcl: jcl("B"), result: "CC 0008" }, jcl("C")]).expect(202)).body;
    const stopped = (await startChain(before, [jcl("D"), jcl("E")]).expect(202)).body;
    await before.api.post(`/api/chains/${stopped.id}/cancel`).expect(200);
    await runToEnd();
    const snapshot = await Promise.all([ok, bad, stopped].map((c) => get(before, c.id)));

    const after = await restart(before);
    expect(await Promise.all([ok, bad, stopped].map((c) => get(after, c.id)))).toEqual(snapshot);
  });
});
