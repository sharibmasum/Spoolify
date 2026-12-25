import { GetJobs } from "@zowe/zos-jobs-for-zowe-sdk";
import { recordStatus } from "./db.js";
import { buildSession, HISTORY_SOURCE, toApiJob } from "./mainframe.js";

// How often the stream asks z/OSMF for job changes. z/OSMF cannot push status
// changes, so a job that passes through a status faster than this can skip it;
// see missedStates below. JOB_POLL_MS in server/.env overrides the default.
const DEFAULT_POLL_MS = 1500;
const MIN_POLL_MS = 500;

export function pollInterval(value = process.env.JOB_POLL_MS) {
  if (value === undefined || value === "") return DEFAULT_POLL_MS;
  const ms = Number(value);
  if (Number.isInteger(ms) && ms >= MIN_POLL_MS) return ms;
  console.error(`Ignoring JOB_POLL_MS=${value}: it must be a whole number of at least ${MIN_POLL_MS}. Using ${DEFAULT_POLL_MS}.`);
  return DEFAULT_POLL_MS;
}

export const POLL_MS = pollInterval();
const HEARTBEAT_MS = 15000;
const STOPPED_MESSAGE = "Mainframe login failed. Live updates are stopped until the server restarts.";
const STREAM_STOPPED_EVENT = `event: stream-stopped\ndata: ${JSON.stringify({ error: STOPPED_MESSAGE })}\n\n`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fingerprint = (job) => `${job.status}|${job.returnCode}`;

// A job runs INPUT -> ACTIVE -> OUTPUT. Returns the statuses a job must have
// passed through between two polls without either poll seeing them, e.g.
// ["ACTIVE"] for INPUT -> OUTPUT. A job that ended with a JCL or security
// error never ran, so for it nothing was missed. A CANCELED job may have been
// canceled before it ran (e.g. from Spoolify while still INPUT, which the next
// poll is the first to see), so it is not flagged either.
const LIFECYCLE = ["INPUT", "ACTIVE", "OUTPUT"];
export function missedStatuses(previousStatus, job) {
  const from = LIFECYCLE.indexOf(previousStatus);
  const to = LIFECYCLE.indexOf(job.status);
  if (from === -1 || to - from < 2) return [];
  if (job.status === "OUTPUT" && /ERROR$|^CANCELED$/.test(job.returnCode ?? "")) return [];
  return LIFECYCLE.slice(from + 1, to);
}

// One environment's stream. getJobs() lists that environment's jobs in z/OSMF's
// shape; mapJob turns one into the API shape. Dependencies and timing are
// injectable so the stream's polling and failure behavior can be tested without
// connecting to a mainframe.
export function createJobStream({
  getJobs,
  mapJob,
  record = (job) => recordStatus(job, HISTORY_SOURCE),
  pollMs = POLL_MS,
  heartbeatMs = HEARTBEAT_MS,
} = {}) {
  const clients = new Set();
  const lastSeen = new Map();
  let polling = false;
  let authFailed = false;

  // extra: fields sent with this message only, such as missedStates.
  function send(job, extra = {}) {
    lastSeen.set(job.id, fingerprint(job));
    const message = `data: ${JSON.stringify({ ...job, ...extra })}\n\n`;
    for (const client of clients) client.write(message);
    record(job);
  }

  // z/OSMF cannot push changes, so this polls only while someone is listening.
  async function pollForChanges() {
    let isBaseline = true;
    let lastError = null;

    while (clients.size > 0) {
      try {
        const jobs = (await getJobs()).map(mapJob);
        for (const job of jobs) {
          if (isBaseline) {
            lastSeen.set(job.id, fingerprint(job));
          } else if (lastSeen.get(job.id) !== fingerprint(job)) {
            const previous = lastSeen.get(job.id)?.split("|")[0];
            const missed = missedStatuses(previous, job);
            send(job, missed.length > 0 ? { missedStates: missed } : {});
          }
        }
        isBaseline = false;
        lastError = null;
      } catch (err) {
        // Retrying a rejected password can lock the account, so stop until the
        // server restarts, which is also the only way new credentials load.
        if (Number(err.errorCode) === 401) {
          authFailed = true;
          console.error("Job stream stopped: mainframe login failed. Fix server/.env and restart.");
          for (const client of clients) client.write(STREAM_STOPPED_EVENT);
          return;
        }
        if (err.message !== lastError) console.error(`Job stream poll failed: ${err.message}`);
        lastError = err.message;
      }
      await wait(pollMs);
    }
  }

  function startPolling() {
    if (polling || authFailed) return;
    polling = true;
    pollForChanges().finally(() => {
      polling = false;
      lastSeen.clear();
    });
  }

  // Reports a job this server changed without waiting for the next poll. The
  // server knows exactly what it did, so nothing is reported as missed.
  function publishJob(job) {
    if (polling) send(job);
  }

  function handleStream(req, res) {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.write(": connected\n\n");
    clients.add(res);
    if (authFailed) res.write(STREAM_STOPPED_EVENT);
    startPolling();

    const heartbeat = setInterval(() => {
      res.write(": heartbeat\n\n");
    }, heartbeatMs);

    req.on("close", () => {
      clients.delete(res);
      clearInterval(heartbeat);
    });
  }

  return { handleStream, publishJob };
}

// GET /api/stream for every environment (SPOOL-40). Each environment gets its own
// stream, created on first use: its own poll of its own mainframe, its own
// listeners, and its own stop after a rejected login, so one environment's
// jobs never reach another environment's listeners.
export function createEnvironmentStreams({ source = HISTORY_SOURCE } = {}) {
  const streams = new Map(); // environment id -> stream

  function streamFor(environmentId) {
    if (!streams.has(environmentId)) {
      streams.set(
        environmentId,
        createJobStream({
          getJobs: async () => GetJobs.getJobsByParameters(await buildSession(environmentId), {}),
          mapJob: (job) => toApiJob(job, environmentId),
          record: (job) => recordStatus(job, source),
        })
      );
    }
    return streams.get(environmentId);
  }

  return {
    // Needs req.environment (lib/environment-scope.js).
    handleStream: (req, res) => streamFor(req.environment.id).handleStream(req, res),
    publishJob: (job) => streams.get(job.environmentId)?.publishJob(job),
  };
}
