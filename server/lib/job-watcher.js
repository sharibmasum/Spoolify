// Notices when a job ends even if nobody is looking (SPOOL-53). z/OSMF can't push
// changes, and the live stream only polls while a browser is connected, so without
// this a job's callback, and the notification for a failed overnight job (SPOOL-45),
// would wait until someone next opened Spoolify.
//
// Every JOB_WATCH_MS it looks up each job Spoolify submitted in the last day that
// hasn't finished yet. With none, it asks the mainframe nothing.

// Leaves room for the first attempt within NFR-05's 10 seconds.
const DEFAULT_WATCH_MS = 5000;
const MIN_WATCH_MS = 500;
// A job that hasn't ended a day later was probably purged, so stop asking about it.
const WATCH_FOR_MS = 24 * 60 * 60 * 1000;

// 0 turns watching off.
export function watchInterval(value = process.env.JOB_WATCH_MS) {
  if (value === undefined || value === "") return DEFAULT_WATCH_MS;
  const ms = Number(value);
  if (ms === 0 || (Number.isInteger(ms) && ms >= MIN_WATCH_MS)) return ms;
  console.error(`Ignoring JOB_WATCH_MS=${value}: it must be 0 or at least ${MIN_WATCH_MS}. Using ${DEFAULT_WATCH_MS}.`);
  return DEFAULT_WATCH_MS;
}

// listUnfinished(since): history rows ({ id, api_id, environment_id }) with no final
// status, submitted after since (an ISO time).
// look(apiId, environmentId): looks the job up and records its status, which is what
// tells the listeners (db.js onJobFinished). Rejects with a status of 401 or 404 when
// asking again won't help.
export function createJobWatcher({ listUnfinished, look, watchMs = watchInterval() }) {
  const gone = new Set(); // history row IDs the mainframe no longer knows
  const rejected = new Set(); // environments whose login failed
  const lastErrors = new Map(); // environment id -> the last message logged

  async function checkEnvironment(environmentId, rows) {
    for (const row of rows) {
      try {
        await look(row.api_id, environmentId);
        lastErrors.delete(environmentId);
      } catch (err) {
        if (err.status === 404) {
          gone.add(row.id);
          continue;
        }
        if (lastErrors.get(environmentId) !== err.message) {
          console.error(`Watching jobs in ${environmentId}: ${err.message}`);
          lastErrors.set(environmentId, err.message);
        }
        // Repeating a rejected password can lock the mainframe account, so stop until
        // the server restarts, as the live stream does.
        if (err.status === 401) rejected.add(environmentId);
        return; // the environment's other jobs would fail the same way
      }
    }
  }

  async function check() {
    const since = new Date(Date.now() - WATCH_FOR_MS).toISOString();
    const byEnvironment = new Map();
    for (const row of await listUnfinished(since)) {
      if (gone.has(row.id) || rejected.has(row.environment_id)) continue;
      if (!byEnvironment.has(row.environment_id)) byEnvironment.set(row.environment_id, []);
      byEnvironment.get(row.environment_id).push(row);
    }
    await Promise.all([...byEnvironment].map(([id, rows]) => checkEnvironment(id, rows)));
  }

  return {
    check,
    start() {
      if (watchMs === 0) return;
      const next = () =>
        setTimeout(() => {
          check()
            .catch((err) => console.error(`Watching jobs failed: ${err.message}`))
            .finally(next);
        }, watchMs).unref();
      next();
    },
  };
}
