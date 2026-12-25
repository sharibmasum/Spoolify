import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENVIRONMENT_ID, DEFAULT_ORG_ID, onJobFinished, recordStatus, recordSubmitted } from "../lib/db.js";
import { createChainRunner } from "../lib/jobChains.js";
import { chainEvent, createNotifier, isFailedJob, jobFailedEvent, scheduleFailedEvent } from "../lib/notification-events.js";
import { createScheduler } from "../lib/scheduler.js";

// SPOOL-45 (MF-06, FR-21): the rules for turning events into notifications, and
// the three places that report them: a job finishing (lib/db.js), a chain ending
// and a schedule that can't submit. Nothing here sends a real notification.
// notification-wiring.test.js checks the whole thing through the real server.

process.env.SPOOLIFY_SECRET_KEY = randomBytes(32).toString("hex");

const SCOPE = { environmentId: DEFAULT_ENVIRONMENT_ID, orgId: DEFAULT_ORG_ID };
const JCL = (name) => `//${name} JOB (ACCT)\n//S1 EXEC PGM=IEFBR14`;
let sourceCounter = 0;
const newSource = () => `events-${(sourceCounter += 1)}`;
const unsubscribe = [];

afterEach(() => {
  while (unsubscribe.length > 0) unsubscribe.pop()();
  vi.restoreAllMocks();
});

describe("isFailedJob", () => {
  it.each([
    ["OUTPUT", "CC 0008", true],
    ["OUTPUT", "CC 0005", true],
    ["OUTPUT", "CC 4095", true],
    ["OUTPUT", "ABEND S0C7", true],
    ["OUTPUT", "JCL ERROR", true],
    ["OUTPUT", "SEC ERROR", true],
    ["OUTPUT", null, true],
    ["OUTPUT", "CC 0000", false],
    ["OUTPUT", "CC 0004", false],
    ["OUTPUT", "CANCELED", false],
    ["ACTIVE", null, false],
    ["INPUT", null, false],
  ])("%s with %s: %s", (status, returnCode, failed) => {
    expect(isFailedJob({ status, returnCode })).toBe(failed);
  });
});

describe("event shapes", () => {
  it("a failed job carries the Spoolify user who submitted it, not the mainframe account", () => {
    const event = jobFailedEvent({ id: "A-JOB1", jobId: "JOB1", name: "A", owner: "Z1", status: "OUTPUT", returnCode: "CC 0008" }, "MELINA");
    expect(event).toMatchObject({ type: "job.failed", job: { id: "A-JOB1", owner: "MELINA", returnCode: "CC 0008" } });
    expect(Date.parse(event.occurredAt)).not.toBeNaN();
    expect(jobFailedEvent({ id: "A", owner: "Z1" }, null).job.owner).toBe("Z1");
  });

  it("a chain event is chain.completed or chain.failed, named after its steps", () => {
    const chain = { id: "1b2c3d4e-0000", status: "succeeded", owner: "MELINA", steps: [{ name: "COMPILE" }, { name: "LINK" }] };
    expect(chainEvent(chain)).toMatchObject({ type: "chain.completed", chain: { status: "succeeded", name: "COMPILE → LINK" } });
    expect(chainEvent({ ...chain, status: "failed" }).type).toBe("chain.failed");
    expect(chainEvent({ ...chain, steps: [{ name: null }] }).chain.name).toBe("chain 1b2c3d4e");
  });

  it("a schedule event carries the schedule", () => {
    expect(scheduleFailedEvent({ id: 3, name: "Nightly", lastError: "boom" })).toMatchObject({
      type: "schedule.failed",
      schedule: { id: 3, name: "Nightly", lastError: "boom" },
    });
  });
});

describe("createNotifier", () => {
  const target = (overrides) => ({ id: "nt_1", scope: "org", kind: "webhook", target: "https://hooks.example.com/x", createdBy: "ADMIN1", ...overrides });
  const event = (overrides) => ({ type: "job.failed", occurredAt: "2026-12-16T00:00:00.000Z", job: { name: "A", owner: "MELINA" }, ...overrides });

  function setup(targets, { webhook, email, record } = {}) {
    const calls = { webhook: [], email: [], record: [], find: [] };
    const notify = createNotifier({
      findTargets: (orgId, type) => {
        calls.find.push([orgId, type]);
        return targets;
      },
      webhook: webhook ?? (async (url, ev, options) => (calls.webhook.push({ url, ev, options }), { status: "delivered", attempts: 1, lastError: null })),
      email: email ?? (async (to, ev, options) => (calls.email.push({ to, ev, options }), { status: "delivered", attempts: 1, lastError: null })),
      record: record ?? ((orgId, id, result) => calls.record.push([orgId, id, result])),
    });
    return { notify, calls };
  }

  it("sends to every subscribed target of the organization, by kind, and saves each result", async () => {
    const { notify, calls } = setup([target(), target({ id: "nt_2", kind: "email", target: "a@example.com" })]);
    const ev = event();
    await notify("org_x", ev);
    expect(calls.find).toEqual([["org_x", "job.failed"]]);
    expect(calls.webhook).toEqual([{ url: "https://hooks.example.com/x", ev, options: { targetId: "nt_1" } }]);
    expect(calls.email).toEqual([{ to: "a@example.com", ev, options: { targetId: "nt_2" } }]);
    expect(calls.record).toEqual([
      ["org_x", "nt_1", { status: "delivered", attempts: 1, lastError: null }],
      ["org_x", "nt_2", { status: "delivered", attempts: 1, lastError: null }],
    ]);
  });

  it("sends a personal target only its creator's own events", async () => {
    const mine = target({ id: "nt_mine", scope: "user", createdBy: "MELINA" });
    const theirs = target({ id: "nt_theirs", scope: "user", createdBy: "OTHER" });
    const org = target({ id: "nt_org" });
    const { notify, calls } = setup([mine, theirs, org]);
    await notify("org_x", event());
    expect(calls.webhook.map((c) => c.options.targetId)).toEqual(["nt_mine", "nt_org"]);

    // An event with no owner (the mock, or a schedule with no login) reaches org targets only.
    const none = setup([mine, org]);
    await none.notify("org_x", event({ job: { name: "A", owner: null } }));
    expect(none.calls.webhook.map((c) => c.options.targetId)).toEqual(["nt_org"]);
  });

  it("uses the owner of a chain or a schedule too", async () => {
    const mine = target({ id: "nt_mine", scope: "user", createdBy: "MELINA" });
    const a = setup([mine]);
    await a.notify("org_x", { type: "chain.failed", chain: { owner: "MELINA" } });
    await a.notify("org_x", { type: "schedule.failed", schedule: { owner: "MELINA" } });
    await a.notify("org_x", { type: "chain.failed", chain: { owner: "OTHER" } });
    expect(a.calls.webhook).toHaveLength(2);
  });

  it("does nothing, and says nothing, when nothing is subscribed", async () => {
    const { notify, calls } = setup([]);
    await notify("org_x", event());
    expect(calls.webhook).toEqual([]);
    expect(calls.record).toEqual([]);
  });

  it("never makes its caller wait: nothing runs until the caller's own code has finished", async () => {
    const { notify, calls } = setup([target()]);
    const done = notify("org_x", event());
    expect(calls.find).toEqual([]);
    expect(calls.webhook).toEqual([]);
    await done;
    expect(calls.webhook).toHaveLength(1);
  });

  it("one slow or failing target does not hold up or break the others", async () => {
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    const sent = [];
    const record = vi.fn();
    const notify = createNotifier({
      findTargets: () => [target({ id: "slow" }), target({ id: "broken" }), target({ id: "fine" })],
      webhook: async (url, ev, { targetId }) => {
        sent.push(targetId);
        if (targetId === "slow") await slow;
        if (targetId === "broken") throw new Error("boom");
        return { status: "delivered", attempts: 1, lastError: null };
      },
      record,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const done = notify("org_x", event());
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith("org_x", "fine", expect.anything()));
    expect(sent).toEqual(["slow", "broken", "fine"]);
    release({});
    await done;
  });

  it("never throws, even if the lookup, a send or saving the result fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const lookup = createNotifier({ findTargets: () => { throw new Error("db gone"); } });
    await expect(lookup("org_x", event())).resolves.toBeUndefined();

    const saving = createNotifier({
      findTargets: () => [target()],
      webhook: async () => ({ status: "failed", attempts: 4, lastError: "HTTP 500" }),
      record: () => { throw new Error("db locked"); },
    });
    await expect(saving("org_x", event())).resolves.toBeUndefined();
    expect(error.mock.calls.flat().join("\n")).toMatch(/db gone/);
    expect(error.mock.calls.flat().join("\n")).toMatch(/result not saved \(db locked\)/);
  });
});

describe("a job finishing (lib/db.js onJobFinished)", () => {
  const job = (name, overrides) => ({ id: `${name}-JOB1`, jobId: "JOB1", name, owner: "Z1", status: "INPUT", returnCode: null, environmentId: DEFAULT_ENVIRONMENT_ID, ...overrides });

  function listen() {
    const seen = [];
    unsubscribe.push(onJobFinished((entry) => seen.push(entry)));
    return seen;
  }

  it("reports a job once, when it reaches OUTPUT, with its organization and Spoolify owner", async () => {
    const source = newSource();
    const seen = listen();
    const submitted = job("NIGHTLY");
    await recordSubmitted(submitted, JCL("NIGHTLY"), source, SCOPE);
    // The history row's owner is the Spoolify user who submitted it.
    const row = job("OWNED", { id: "OWNED-JOB2", jobId: "JOB2", owner: "MELINA" });
    await recordSubmitted(row, JCL("OWNED"), source, SCOPE);

    await recordStatus({ ...submitted, status: "ACTIVE" }, source);
    expect(seen).toEqual([]);

    await recordStatus({ ...row, status: "OUTPUT", returnCode: "CC 0008" }, source);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ orgId: DEFAULT_ORG_ID, owner: "MELINA", job: { id: "OWNED-JOB2", status: "OUTPUT", returnCode: "CC 0008" } });

    // Looking at the finished job again (stream, GET /api/jobs, chain polling) reports nothing more.
    await recordStatus({ ...row, status: "OUTPUT", returnCode: "CC 0008" }, source);
    await recordStatus([{ ...row, status: "OUTPUT", returnCode: "CC 0008" }], source);
    expect(seen).toHaveLength(1);
  });

  it("reports every job of a batch that finishes, and none that were not submitted through Spoolify", async () => {
    const source = newSource();
    const seen = listen();
    const a = job("A", { id: "A-JOB1" });
    const b = job("B", { id: "B-JOB2", jobId: "JOB2" });
    await recordSubmitted(a, JCL("A"), source, SCOPE);
    await recordSubmitted(b, JCL("B"), source, SCOPE);
    await recordStatus(
      [
        { ...a, status: "OUTPUT", returnCode: "CC 0000" },
        { ...b, status: "OUTPUT", returnCode: "ABEND S0C7" },
        job("STRANGER", { id: "STRANGER-JOB9", status: "OUTPUT", returnCode: "CC 0012" }),
      ],
      source
    );
    expect(seen.map((entry) => entry.job.id)).toEqual(["A-JOB1", "B-JOB2"]);
  });

  it("reports the environment's organization, and keeps two environments' same job ID apart", async () => {
    const source = newSource();
    const seen = listen();
    const j = job("TWIN");
    await recordSubmitted(j, JCL("TWIN"), source, { environmentId: "env_a", orgId: DEFAULT_ORG_ID });
    await recordSubmitted(j, JCL("TWIN"), source, { environmentId: "env_b", orgId: DEFAULT_ORG_ID });
    await recordStatus({ ...j, status: "OUTPUT", returnCode: "CC 0008", environmentId: "env_b" }, source);
    expect(seen).toHaveLength(1);
    await recordStatus({ ...j, status: "OUTPUT", returnCode: "CC 0008", environmentId: "env_a" }, source);
    expect(seen).toHaveLength(2);
  });

  it("a listener that throws cannot break saving the status or the other listeners", async () => {
    const source = newSource();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    unsubscribe.push(onJobFinished(() => { throw new Error("listener bug"); }));
    const seen = listen();
    const j = job("SAFE");
    await recordSubmitted(j, JCL("SAFE"), source, SCOPE);
    await recordStatus({ ...j, status: "OUTPUT", returnCode: "CC 0008" }, source);
    expect(seen).toHaveLength(1);
    expect(error).toHaveBeenCalledWith("Job finished listener failed: listener bug");
  });

  it("stops reporting once the listener is removed", async () => {
    const source = newSource();
    const seen = [];
    const remove = onJobFinished((entry) => seen.push(entry));
    remove();
    const j = job("GONE");
    await recordSubmitted(j, JCL("GONE"), source, SCOPE);
    await recordStatus({ ...j, status: "OUTPUT", returnCode: "CC 0008" }, source);
    expect(seen).toEqual([]);
  });
});

describe("a chain ending (jobChains.js onFinished)", () => {
  // A fake mainframe where every job is already finished when it is submitted.
  function runner(results, onFinished) {
    let n = 0;
    const submit = async (step, { chainId, chainStep }) => {
      n += 1;
      const name = /^\/\/(\S+)/.exec(step.jcl)[1];
      const job = { id: `${name}-JOB${n}`, jobId: `JOB${n}`, name, owner: "Z1", status: "OUTPUT", returnCode: results[chainStep] ?? "CC 0000" };
      return job;
    };
    return createChainRunner({ source: newSource(), submit, getJob: async () => { throw new Error("not needed"); }, pollMs: 5, onFinished });
  }
  const steps = (...names) => names.map((name) => ({ name, jcl: JCL(name) }));
  const finishedChain = (onFinished) => new Promise((resolve) => onFinished.mockImplementationOnce((...args) => resolve(args)));

  it("reports a chain that succeeded, once, with its organization", async () => {
    const onFinished = vi.fn();
    const chains = runner({}, onFinished);
    const done = finishedChain(onFinished);
    const started = await chains.create({ owner: "MELINA", steps: steps("BUILD", "DEPLOY"), ...SCOPE });
    const [chain, orgId] = await done;
    expect(orgId).toBe(DEFAULT_ORG_ID);
    expect(chain).toMatchObject({ id: started.id, status: "succeeded", owner: "MELINA" });
    expect(chainEvent(chain)).toMatchObject({ type: "chain.completed", chain: { name: "BUILD → DEPLOY" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it("reports a chain that stopped on a failed step, with the reason", async () => {
    const onFinished = vi.fn();
    const chains = runner({ 1: "CC 0008" }, onFinished);
    const done = finishedChain(onFinished);
    await chains.create({ owner: "MELINA", steps: steps("BUILD", "DEPLOY", "NEVER"), ...SCOPE });
    const [chain] = await done;
    expect(chain).toMatchObject({ status: "failed", error: "Step 2 ended with CC 0008" });
    expect(chain.steps.map((step) => step.state)).toEqual(["succeeded", "failed", "skipped"]);
    expect(chainEvent(chain).type).toBe("chain.failed");
  });

  it("reports a chain whose submit failed", async () => {
    const onFinished = vi.fn();
    const chains = createChainRunner({
      source: newSource(),
      submit: async () => { throw new Error("mainframe login rejected"); },
      getJob: async () => { throw new Error("not needed"); },
      pollMs: 5,
      onFinished,
    });
    const done = finishedChain(onFinished);
    await chains.create({ owner: "MELINA", steps: steps("BUILD"), ...SCOPE });
    const [chain] = await done;
    expect(chain).toMatchObject({ status: "failed", error: "Step 1 failed: mainframe login rejected" });
  });

  it("does not report a canceled chain", async () => {
    const onFinished = vi.fn();
    // The first job never finishes, so the chain is still running when it is canceled.
    const chains = createChainRunner({
      source: newSource(),
      submit: async () => ({ id: "HELD-JOB1", jobId: "JOB1", name: "HELD", owner: "Z1", status: "INPUT", returnCode: null }),
      getJob: async () => ({ id: "HELD-JOB1", jobId: "JOB1", name: "HELD", owner: "Z1", status: "INPUT", returnCode: null }),
      pollMs: 5,
      onFinished,
    });
    const started = await chains.create({ owner: "MELINA", steps: steps("HELD", "NEXT"), ...SCOPE });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await chains.cancel(started.id, SCOPE);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onFinished).not.toHaveBeenCalled();
  });

  it("a listener that throws cannot break the chain", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const chains = runner({}, () => { throw new Error("listener bug"); });
    const started = await chains.create({ owner: "MELINA", steps: steps("BUILD"), ...SCOPE });
    await vi.waitFor(async () => expect((await chains.get(started.id, SCOPE)).status).toBe("succeeded"));
    // The listener runs after the chain's result is saved.
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/finish listener failed: listener bug/)));
  });
});

describe("a schedule that can't submit (scheduler.js onFailed)", () => {
  function scheduler(submit, onFailed) {
    return createScheduler({ source: newSource(), submit, onFailed });
  }
  const oneOff = (overrides) => ({ owner: "MELINA", name: "Nightly", jcl: JCL("NIGHTLY"), runAt: new Date(Date.now() + 60).toISOString(), ...SCOPE, ...overrides });

  afterEach(() => vi.useRealTimers());

  it("reports a fire whose submit failed, with the schedule's error and organization", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onFailed = vi.fn();
    const created = await scheduler(async () => { throw new Error("Mainframe connection is not configured"); }, onFailed).create(oneOff());
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1), { timeout: 2000 });
    const [schedule, orgId] = onFailed.mock.calls[0];
    expect(orgId).toBe(DEFAULT_ORG_ID);
    expect(schedule).toMatchObject({ id: created.id, name: "Nightly", owner: "MELINA", lastError: "Mainframe connection is not configured", environmentId: SCOPE.environmentId });
    expect(scheduleFailedEvent(schedule).type).toBe("schedule.failed");
  });

  it("reports nothing when the fire submitted its job", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const onFailed = vi.fn();
    const submit = vi.fn(async () => ({ id: "NIGHTLY-JOB1" }));
    await scheduler(submit, onFailed).create(oneOff());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("a listener that throws cannot stop the schedule from recording its error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = scheduler(async () => { throw new Error("nope"); }, () => { throw new Error("listener bug"); });
    const created = await s.create(oneOff());
    await vi.waitFor(async () => expect((await s.get(created.id, SCOPE)).lastError).toBe("nope"), { timeout: 2000 });
  });
});
