import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../lib/db.js";
import { createCallbackSender } from "../lib/job-callbacks.js";
import { createChainRunner } from "../lib/jobChains.js";
import { createScheduler } from "../lib/scheduler.js";
import { DEFAULT_SCOPE } from "./fixtures/scope.js";

// What happens when something changes while a query is still under way (SPOOL-57). The
// database is real; hold() only delays the query a test is about.

const JCL = "//A JOB (ACCT)";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sourceCounter = 0;
const newSource = () => `overlap-${(sourceCounter += 1)}`;
const job = (n) => ({ id: `A-JOB${n}`, jobId: `JOB${n}`, name: "A", owner: "ME", status: "OUTPUT", returnCode: "CC 0000", ...DEFAULT_SCOPE });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Delays the first query on db[method] that matches. started resolves when it is asked
// for; release() lets it go on.
function hold(method, matches) {
  const run = db[method];
  let release;
  let start;
  const released = new Promise((resolve) => (release = resolve));
  const started = new Promise((resolve) => (start = resolve));
  let used = false;
  vi.spyOn(db, method).mockImplementation(async (...args) => {
    if (!used && matches(...args)) {
      used = true;
      start();
      await released;
    }
    return run(...args);
  });
  return { started, release };
}

describe("canceling a chain", () => {
  const steps = [{ name: "A", jcl: JCL }, { name: "B", jcl: JCL }];

  it("while its next step is being marked as running never submits that step", async () => {
    let n = 0;
    const submit = vi.fn(async () => job((n += 1)));
    const chains = createChainRunner({ source: newSource(), submit, getJob: async () => job(1), pollMs: 5 });
    const save = hold("run", (sql, params) => sql.includes("chain_steps") && params.step === 1 && params.state === "running");
    const { id } = await chains.create({ steps, ...DEFAULT_SCOPE });
    await save.started;
    expect((await chains.cancel(id, DEFAULT_SCOPE)).status).toBe("canceled");
    save.release();
    await wait(50);
    expect(submit).toHaveBeenCalledTimes(1);
    const chain = await chains.get(id, DEFAULT_SCOPE);
    expect([chain.status, ...chain.steps.map((step) => step.state)]).toEqual(["canceled", "succeeded", "skipped"]);
  });

  it("while it is finishing is refused, and its result stands", async () => {
    const chains = createChainRunner({ source: newSource(), submit: async () => job(1), getJob: async () => job(1), pollMs: 5 });
    const save = hold("transaction", (() => { let calls = 0; return () => (calls += 1) === 2; })()); // 1 creates the chain, 2 ends it
    const { id } = await chains.create({ steps: steps.slice(0, 1), ...DEFAULT_SCOPE });
    await save.started;
    await expect(chains.cancel(id, DEFAULT_SCOPE)).rejects.toMatchObject({ status: 409 });
    save.release();
    await wait(50);
    expect((await chains.get(id, DEFAULT_SCOPE)).status).toBe("succeeded");
  });

  it("does not take a chain started during startup for an interrupted one", async () => {
    const source = newSource();
    const chains = createChainRunner({ source, submit: () => new Promise(() => {}), getJob: async () => job(1), pollMs: 5 });
    const { id } = await chains.create({ steps, ...DEFAULT_SCOPE });
    await chains.start();
    expect((await chains.get(id, DEFAULT_SCOPE)).status).toBe("running");
  });
});

describe("a schedule", () => {
  it("deleted while it is being resumed never fires", async () => {
    const submit = vi.fn(async () => job(1));
    const schedules = createScheduler({ source: newSource(), submit });
    const runAt = new Date(Date.now() + 300).toISOString();
    const { id } = await schedules.create({ name: "A", jcl: JCL, runAt, ...DEFAULT_SCOPE });
    await schedules.setEnabled(id, false, DEFAULT_SCOPE);
    const resume = hold("run", (sql, params) => params.enabled === 1);
    const resumed = schedules.setEnabled(id, true, DEFAULT_SCOPE).catch(() => {});
    await resume.started;
    await schedules.remove(id, DEFAULT_SCOPE);
    resume.release();
    await resumed;
    await wait(400);
    expect(submit).not.toHaveBeenCalled();
  });

  it("logs a database failure when it fires, instead of stopping the server", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const schedules = createScheduler({ source: newSource(), submit: async () => job(1) });
    await schedules.create({ name: "A", jcl: JCL, runAt: new Date(Date.now() + 100).toISOString(), ...DEFAULT_SCOPE });
    vi.spyOn(db, "get").mockRejectedValue(new Error("connection lost"));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Schedule \d+ \(A\) failed: connection lost$/)));
  });
});

describe("a job callback", () => {
  it("is sent once, even when a second look at what is due overlaps the first", async () => {
    const post = vi.fn(async () => new Response("ok"));
    const done = vi.fn(async () => {});
    let finishLook;
    const entry = { id: 1, job: job(1), url: () => "https://ci.example.com/x" };
    const looks = [async () => [entry], () => new Promise((resolve) => (finishLook = () => resolve([entry])))];
    vi.stubGlobal("fetch", post);
    const sendDue = createCallbackSender({ due: () => looks.shift()(), done });
    sendDue();
    sendDue();
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    finishLook();
    await wait(30);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
