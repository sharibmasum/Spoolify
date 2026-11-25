import { GetJobs } from "@zowe/zos-jobs-for-zowe-sdk";
import { recordStatus } from "./db.js";
import { buildSession, HISTORY_SOURCE, toApiJob } from "./mainframe.js";

const POLL_MS = 5000;
const HEARTBEAT_MS = 15000;
const STREAM_STOPPED_EVENT = `event: stream-stopped\ndata: ${JSON.stringify({
  error: "Mainframe login failed. Live updates are stopped until the server restarts.",
})}\n\n`;

const clients = new Set();
const lastSeen = new Map();
let polling = false;
let authFailed = false;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fingerprint = (job) => `${job.status}|${job.returnCode}`;

function send(job) {
  lastSeen.set(job.id, fingerprint(job));
  const message = `data: ${JSON.stringify(job)}\n\n`;
  for (const client of clients) {
    client.write(message);
  }
  recordStatus(job, HISTORY_SOURCE);
}

// z/OSMF cannot push changes, so this polls only while someone is listening.
async function pollForChanges() {
  let isBaseline = true;
  let lastError = null;

  while (clients.size > 0) {
    try {
      const jobs = (await GetJobs.getJobsByParameters(buildSession(), {})).map(toApiJob);
      for (const job of jobs) {
        if (isBaseline) {
          lastSeen.set(job.id, fingerprint(job));
        } else if (lastSeen.get(job.id) !== fingerprint(job)) {
          send(job);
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
        for (const client of clients) {
          client.write(STREAM_STOPPED_EVENT);
        }
        return;
      }
      if (err.message !== lastError) console.error(`Job stream poll failed: ${err.message}`);
      lastError = err.message;
    }
    await wait(POLL_MS);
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

// Reports a job this server changed without waiting for the next poll.
export function publishJob(job) {
  if (polling) send(job);
}

export function handleStream(req, res) {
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
  }, HEARTBEAT_MS);

  req.on("close", () => {
    clients.delete(res);
    clearInterval(heartbeat);
  });
}
