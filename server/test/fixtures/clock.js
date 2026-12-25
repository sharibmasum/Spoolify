import { vi } from "vitest";
import { db } from "../../lib/db.js";

// Moves vitest's fake clock without outrunning the database. A Postgres query takes real
// time, which a fake clock skips, so the clock moves in steps and after each one waits
// for every query that is under way.

let queries = 0;
for (const method of ["all", "get", "run", "transaction"]) {
  const run = db[method];
  db[method] = async (...args) => {
    queries += 1;
    try {
      return await run(...args);
    } finally {
      queries -= 1;
    }
  };
}

async function databaseIdle() {
  // Twice in a row, since the end of one query is often what starts the next.
  for (let idle = 0; idle < 2; idle = queries === 0 ? idle + 1 : 0) await new Promise((resolve) => setImmediate(resolve));
}

// stepMs: no more than the time between two timers that must not run together. A long
// move takes bigger steps, to keep the test quick.
export async function advanceClock(ms, stepMs) {
  await databaseIdle();
  const step = Math.max(stepMs, ms / 500);
  let left = ms;
  do {
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
    await databaseIdle();
    left -= step;
  } while (left > 0);
}
