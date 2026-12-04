import http from "node:http";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTEMPT_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  buildPayload,
  formatMessage,
  sendWebhook,
} from "../lib/notifications.js";

// Covers webhook delivery and retry/backoff (docs/notifications.md, SPOOL-43,
// NFR-05). Most tests post to a real local HTTP server that answers each
// request the way the test says, with short retry delays so they run fast.

const FAST = { retryDelaysMs: [30, 60, 120], attemptTimeoutMs: 200 };
const SECRET_PATH = "/services/T000/B000/SECRETTOKEN";

const JOB_FAILED = {
  type: "job.failed",
  occurredAt: "2026-12-03T15:00:00.000Z",
  job: { id: "PAYROLL-JOB00042", jobId: "JOB00042", name: "PAYROLL", owner: "SHARIB", status: "OUTPUT", returnCode: "CC 0008" },
};

const openServers = [];
afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

let logSpy;
afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// replies: one entry per request, in order; the last one repeats.
// A number is the status code; "hang" never answers.
async function startWebhook(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({ at: Date.now(), method: req.method, path: req.url, headers: req.headers, body: raw });
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
      if (reply === "hang") return;
      res.writeHead(reply).end(reply < 300 ? "ok" : "error");
    });
  });
  server.keepAliveTimeout = 1;
  openServers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}${SECRET_PATH}`;
  return { url, requests };
}

function captureLogs() {
  logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  return () => logSpy.mock.calls.map((args) => args.join(" "));
}

describe("delivery", () => {
  it("POSTs one JSON body straight away and reports delivered", async () => {
    const hook = await startWebhook([200]);
    const started = Date.now();
    const result = await sendWebhook(hook.url, JOB_FAILED, FAST);

    expect(result).toEqual({ status: "delivered", attempts: 1, lastError: null });
    expect(hook.requests).toHaveLength(1);
    const [request] = hook.requests;
    // NFR-05: first attempt within 10 s. It goes out with no wait at all.
    expect(request.at - started).toBeLessThan(1000);
    expect(request.method).toBe("POST");
    expect(request.path).toBe(SECRET_PATH);
    expect(request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request.body)).toEqual({
      text: "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
      content: "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
      event: JOB_FAILED,
    });
  });

  it("counts any 2xx as delivered", async () => {
    const hook = await startWebhook([204]);
    expect(await sendWebhook(hook.url, JOB_FAILED, FAST)).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("retries after a 500 and reports the attempt that worked", async () => {
    const getLogs = captureLogs();
    const hook = await startWebhook([500, 503, 200]);
    const result = await sendWebhook(hook.url, JOB_FAILED, FAST);

    expect(result).toEqual({ status: "delivered", attempts: 3, lastError: null });
    expect(hook.requests).toHaveLength(3);
    expect(new Set(hook.requests.map((r) => r.body)).size).toBe(1);
    expect(getLogs()).toEqual([
      "Notification job.failed to webhook: attempt 1 failed (HTTP 500), retrying",
      "Notification job.failed to webhook: attempt 2 failed (HTTP 503), retrying",
    ]);
  });
});

describe("failure after retries", () => {
  it("an endpoint that always 500s gets 1 try + 3 retries, then is marked failed", async () => {
    const getLogs = captureLogs();
    const hook = await startWebhook([500]);
    const result = await sendWebhook(hook.url, JOB_FAILED, { ...FAST, targetId: "nt_551" });

    expect(result).toEqual({ status: "failed", attempts: 4, lastError: "HTTP 500" });
    expect(hook.requests).toHaveLength(4);
    expect(getLogs().at(-1)).toBe("Notification job.failed to nt_551: failed after 4 attempts (HTTP 500)");
  });

  it("an endpoint that never answers times out each attempt, then is marked failed", async () => {
    captureLogs();
    const hook = await startWebhook(["hang"]);
    const result = await sendWebhook(hook.url, JOB_FAILED, FAST);

    expect(result).toEqual({ status: "failed", attempts: 4, lastError: "no reply within 200 ms" });
    expect(hook.requests).toHaveLength(4);
  });

  it("a 4xx is also retried (a webhook can be fixed between tries)", async () => {
    captureLogs();
    const hook = await startWebhook([404, 200]);
    expect(await sendWebhook(hook.url, JOB_FAILED, FAST)).toMatchObject({ status: "delivered", attempts: 2 });
  });

  it("an unreachable host is marked failed with the network error", async () => {
    captureLogs();
    const hook = await startWebhook([200]);
    const closed = openServers.pop();
    await new Promise((resolve) => closed.close(resolve));

    const result = await sendWebhook(hook.url, JOB_FAILED, FAST);
    expect(result).toEqual({ status: "failed", attempts: 4, lastError: "ECONNREFUSED" });
  });

  it("waits longer before each retry", async () => {
    captureLogs();
    const hook = await startWebhook([500]);
    await sendWebhook(hook.url, JOB_FAILED, FAST);

    const gaps = hook.requests.slice(1).map((r, i) => r.at - hook.requests[i].at);
    FAST.retryDelaysMs.forEach((delay, i) => expect(gaps[i]).toBeGreaterThanOrEqual(delay - 5));
    expect(gaps[1]).toBeGreaterThan(gaps[0]);
    expect(gaps[2]).toBeGreaterThan(gaps[1]);
  });
});

describe("default timing (NFR-05)", () => {
  it("is 1 try + at least 3 retries, with growing waits and a 10 s cap per attempt", () => {
    expect(RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < RETRY_DELAYS_MS.length; i += 1) {
      expect(RETRY_DELAYS_MS[i]).toBeGreaterThan(RETRY_DELAYS_MS[i - 1]);
    }
    expect(ATTEMPT_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("retries at 5 s, then 30 s, then 2 min after the previous try", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    captureLogs();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 500 }));

    const done = sendWebhook("https://hooks.example.test/x", JOB_FAILED);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    for (const [wait, calls] of [[5_000, 2], [30_000, 3], [120_000, 4]]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetchSpy).toHaveBeenCalledTimes(calls - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchSpy).toHaveBeenCalledTimes(calls);
    }
    expect(await done).toMatchObject({ status: "failed", attempts: 4 });
  });
});

describe("never blocks the caller", () => {
  it("returns at once while a slow webhook is still retrying", async () => {
    captureLogs();
    const hook = await startWebhook(["hang"]);
    let settled = false;
    const pending = sendWebhook(hook.url, JOB_FAILED, { retryDelaysMs: [50], attemptTimeoutMs: 300 }).then((result) => {
      settled = true;
      return result;
    });

    // Other work (job updates, SSE) keeps running while delivery waits.
    let ticks = 0;
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        ticks += 1;
        if (ticks === 10) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    expect(ticks).toBe(10);
    expect(settled).toBe(false);
    expect((await pending).status).toBe("failed");
  });
});

describe("secrets (NFR-06)", () => {
  it("never puts the webhook URL in a log line or the result", async () => {
    const getLogs = captureLogs();
    const hook = await startWebhook([200]);
    const closed = openServers.pop();
    await new Promise((resolve) => closed.close(resolve));

    const result = await sendWebhook(hook.url, JOB_FAILED, FAST);
    const everything = [...getLogs(), JSON.stringify(result)].join("\n");
    expect(getLogs()).toHaveLength(4);
    expect(everything).not.toContain("SECRETTOKEN");
    expect(everything).not.toContain("127.0.0.1");
  });

  it("removes the URL if an error message happens to contain it", async () => {
    const getLogs = captureLogs();
    const url = `https://hooks.example.test${SECRET_PATH}`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new TypeError(`fetch failed for ${url}`);
    });

    const result = await sendWebhook(url, JOB_FAILED, FAST);
    expect(result.lastError).toBe("fetch failed for <webhook URL>");
    expect(getLogs().join("\n")).not.toContain("SECRETTOKEN");
  });
});

describe("message text", () => {
  it.each([
    [JOB_FAILED, "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)"],
    [{ type: "job.failed", job: { ...JOB_FAILED.job, returnCode: null } }, "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB)"],
    [{ type: "chain.failed", chain: { name: "NIGHTLY" } }, "Spoolify: Chain failed: NIGHTLY"],
    [{ type: "chain.completed", chain: { name: "NIGHTLY" } }, "Spoolify: Chain completed: NIGHTLY"],
    [{ type: "schedule.failed", schedule: { name: "Daily backup" } }, "Spoolify: Schedule failed: Daily backup"],
    [{ type: "something.new" }, "Spoolify: something.new"],
  ])("%j reads as %s", (event, text) => {
    expect(formatMessage(event)).toBe(text);
    expect(buildPayload(event)).toEqual({ text, content: text, event });
  });
});
