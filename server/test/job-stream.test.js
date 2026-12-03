import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Controlled test for FR-15 / Gate H2: the real server's GET /api/stream
// (lib/job-stream.js) against a fake z/OSMF job list on a fake clock. No
// mainframe or network is used; only GetJobs.getJobsByParameters is replaced.

const zosmf = vi.hoisted(() => ({ jobs: [], fail: null }));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", () => ({
  GetJobs: {
    getJobsByParameters: vi.fn(async () => {
      if (zosmf.fail) throw zosmf.fail;
      return zosmf.jobs.map((job) => ({ ...job }));
    }),
  },
}));

const START = new Date("2026-12-01T12:00:00.000Z");

// Loads job-stream.js fresh (its poll interval is read once, at import).
async function loadStream(pollMs) {
  vi.resetModules();
  if (pollMs === undefined) delete process.env.JOB_POLL_MS;
  else process.env.JOB_POLL_MS = String(pollMs);
  const module = await import("../lib/job-stream.js");
  const { GetJobs } = await import("@zowe/zos-jobs-for-zowe-sdk");
  const { toApiJob } = await import("../lib/mainframe.js");
  // One environment's stream, polling the fake z/OSMF above.
  const stream = module.createJobStream({
    getJobs: () => GetJobs.getJobsByParameters(null, {}),
    mapJob: (job) => toApiJob(job, "env_default"),
  });
  return { ...module, ...stream };
}

// A browser connected to GET /api/stream. events: every job update it got,
// with the fake time it arrived.
function connect(stream) {
  const req = new EventEmitter();
  const chunks = [];
  const res = { set() {}, flushHeaders() {}, write: (chunk) => chunks.push({ at: Date.now(), chunk }) };
  stream.handleStream(req, res);
  return {
    get events() {
      return chunks
        .filter(({ chunk }) => chunk.startsWith("data: "))
        .map(({ at, chunk }) => ({ at: at - START.getTime(), ...JSON.parse(chunk.slice(6)) }));
    },
    text: () => chunks.map(({ chunk }) => chunk).join(""),
    close: () => req.emit("close"),
  };
}

// Puts a job on the fake mainframe at time t (ms after START) with z/OSMF's field names.
function jobAt(t, status, retcode = null) {
  setTimeout(() => {
    const job = { jobname: "SHORT", jobid: "JOB00042", owner: "Z12345", status, retcode };
    const index = zosmf.jobs.findIndex((j) => j.jobid === job.jobid);
    if (index === -1) zosmf.jobs.push(job);
    else zosmf.jobs[index] = job;
  }, t);
}

const advance = (ms) => vi.advanceTimersByTimeAsync(ms);
const statuses = (events) => events.map((e) => [e.status, e.returnCode, e.missedStates]);

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  Object.assign(process.env, { MAINFRAME_HOST: "zosmf.test", MAINFRAME_USER: "Z12345", MAINFRAME_PASSWORD: "test" });
  zosmf.jobs = [];
  zosmf.fail = null;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a job lifecycle shorter than the old 5-second interval", () => {
  // INPUT for 2s, ACTIVE for 2s, then OUTPUT: 4s end to end.
  function shortLifecycle(offset) {
    jobAt(offset, "INPUT");
    jobAt(offset + 2000, "ACTIVE");
    jobAt(offset + 4000, "OUTPUT", "CC 0000");
  }

  it("is observed status by status with the default interval, each within 2 seconds", async () => {
    const stream = await loadStream();
    expect(stream.POLL_MS).toBe(1500);

    // Try the job starting at every point in the poll cycle.
    for (let offset = 100; offset < 1600; offset += 100) {
      zosmf.jobs = [];
      vi.setSystemTime(START);
      const client = connect(stream);
      shortLifecycle(offset);
      await advance(8000);

      const events = client.events;
      expect(statuses(events), `job starting ${offset}ms into the cycle`).toEqual([
        ["INPUT", null, undefined],
        ["ACTIVE", null, undefined],
        ["OUTPUT", "CC 0000", undefined],
      ]);
      // NFR-02 in the controlled setting: each change reaches the client within 2s.
      expect(events[0].at - offset).toBeLessThanOrEqual(2000);
      expect(events[1].at - (offset + 2000)).toBeLessThanOrEqual(2000);
      expect(events[2].at - (offset + 4000)).toBeLessThanOrEqual(2000);

      client.close();
      await advance(stream.POLL_MS); // let the poll loop notice nobody is listening
    }
  });

  it("is reported with missedStates when the interval is too slow to see ACTIVE", async () => {
    const stream = await loadStream(5000); // the old interval
    const client = connect(stream);
    shortLifecycle(500);
    // A submit through Spoolify announces the job at once (index.js calls publishJob).
    setTimeout(() => stream.publishJob({ id: "SHORT-JOB00042", jobId: "JOB00042", jobName: "SHORT", name: "SHORT", owner: "Z12345", status: "INPUT", returnCode: null }), 500);
    await advance(12_000);

    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "CC 0000", ["ACTIVE"]],
    ]);
  });
});

describe("missedStates", () => {
  it("flags a status that lasted less than one poll interval", async () => {
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "INPUT");
    jobAt(2000, "ACTIVE");
    jobAt(2400, "OUTPUT", "CC 0008"); // ACTIVE for 0.4s, between two polls
    await advance(6000);

    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "CC 0008", ["ACTIVE"]],
    ]);
  });

  it("is not set for a JCL error, which never runs", async () => {
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "INPUT");
    jobAt(2000, "OUTPUT", "JCL ERROR");
    await advance(6000);

    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "JCL ERROR", undefined],
    ]);
  });

  it("is not set for a job canceled before it ran", async () => {
    // DELETE /api/jobs/:id cancels on z/OSMF and does not publish, so the next
    // poll is the first to see the job at OUTPUT.
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "INPUT");
    jobAt(2000, "OUTPUT", "CANCELED");
    await advance(6000);

    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "CANCELED", undefined],
    ]);
  });

  it("is not set for a change this server published itself", async () => {
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "INPUT");
    await advance(2000);

    const done = { id: "SHORT-JOB00042", jobId: "JOB00042", jobName: "SHORT", name: "SHORT", owner: "Z12345", status: "OUTPUT", returnCode: "CC 0000" };
    stream.publishJob(done);
    jobAt(0, "OUTPUT", "CC 0000");
    await advance(6000);

    // One OUTPUT event (from publishJob), not flagged, and not repeated by the next poll.
    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "CC 0000", undefined],
    ]);
  });

  it("still flags the gap when polls in between failed", async () => {
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "INPUT");
    await advance(2000);

    zosmf.fail = new Error("socket hang up");
    jobAt(0, "ACTIVE");
    jobAt(2000, "OUTPUT", "CC 0000");
    await advance(4000);
    zosmf.fail = null;
    await advance(2000);

    expect(statuses(client.events)).toEqual([
      ["INPUT", null, undefined],
      ["OUTPUT", "CC 0000", ["ACTIVE"]],
    ]);
  });

  it("is not set for a job first seen part-way through", async () => {
    const stream = await loadStream();
    const client = connect(stream);
    jobAt(100, "OUTPUT", "CC 0000"); // submitted outside Spoolify and finished between polls
    await advance(3000);

    expect(statuses(client.events)).toEqual([["OUTPUT", "CC 0000", undefined]]);
  });

  it.each([
    ["INPUT", "INPUT", null, []],
    ["INPUT", "ACTIVE", null, []],
    ["ACTIVE", "OUTPUT", "CC 0000", []],
    ["INPUT", "OUTPUT", "CC 0000", ["ACTIVE"]],
    ["INPUT", "OUTPUT", "ABEND S0C7", ["ACTIVE"]],
    ["INPUT", "OUTPUT", "CANCELED", []],
    ["INPUT", "OUTPUT", "JCL ERROR", []],
    ["INPUT", "OUTPUT", "SEC ERROR", []],
    [undefined, "OUTPUT", "CC 0000", []],
  ])("missedStatuses(%s -> %s %s) is %j", async (previous, status, returnCode, expected) => {
    const { missedStatuses } = await loadStream();
    expect(missedStatuses(previous, { status, returnCode })).toEqual(expected);
  });
});

describe("JOB_POLL_MS", () => {
  it.each([
    [undefined, 1500],
    ["", 1500],
    ["2000", 2000],
    ["500", 500],
    ["499", 1500],
    ["1.5", 1500],
    ["fast", 1500],
  ])("JOB_POLL_MS=%s polls every %ims", async (value, expected) => {
    const { pollInterval } = await loadStream();
    expect(pollInterval(value)).toBe(expected);
  });

  it("sets how often the mainframe is asked", async () => {
    const { GetJobs } = await import("@zowe/zos-jobs-for-zowe-sdk");
    const stream = await loadStream(2000);
    GetJobs.getJobsByParameters.mockClear();
    const client = connect(stream);
    await advance(10_000);
    expect(GetJobs.getJobsByParameters).toHaveBeenCalledTimes(6); // t = 0, 2, 4, 6, 8, 10s
    client.close();
  });
});

describe("login failure", () => {
  it("stops polling and tells clients, so retries cannot lock the account", async () => {
    const { GetJobs } = await import("@zowe/zos-jobs-for-zowe-sdk");
    const stream = await loadStream();
    zosmf.fail = Object.assign(new Error("Unauthorized"), { errorCode: "401" });
    GetJobs.getJobsByParameters.mockClear();
    const client = connect(stream);
    await advance(10_000);

    expect(GetJobs.getJobsByParameters).toHaveBeenCalledTimes(1);
    expect(client.text()).toContain("event: stream-stopped");
  });
});
