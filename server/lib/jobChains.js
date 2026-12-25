import { randomUUID } from "node:crypto";
import {
  finishChain,
  getChain,
  insertChain,
  listChains,
  listHistoryForChain,
  listRunningChains,
  updateChainStep,
} from "./db.js";

// Runs an ordered list of JCL steps: each step is submitted only after the one
// before it reaches OUTPUT with CC 0000 to CC 0004. Anything else stops the
// chain, and the steps after it are never submitted.
//
// A chain runs in the background of the server that started it, so a restart
// cannot resume one. On start, chains left running are marked failed.
//
// Every chain belongs to one environment (SPOOL-40): each step is submitted to,
// and followed in, the environment the chain was started in. The API sees only
// one environment's chains at a time: scope below is its { environmentId, orgId }.

// Gives up on a step whose job has not reached OUTPUT in this long, so a job
// held on the mainframe cannot keep a chain running forever.
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

// Lookup failures with these statuses will not fix themselves, so the chain
// stops instead of retrying. Retrying a rejected login can lock the account.
const FATAL_LOOKUP_STATUSES = new Set([401, 404]);

export class ChainError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// True only for CC 0000 through CC 0004. A missing or non-numeric code
// (JCL ERROR, ABEND S0C7, CANCELED) is a failure, never a pass.
export function passed(returnCode) {
  const match = /^CC\s*(\d{1,4})$/.exec(returnCode ?? "");
  return match !== null && Number(match[1]) <= 4;
}

function toApiStep(row) {
  return {
    step: row.step,
    name: row.name,
    state: row.state,
    job: row.job_api_id
      ? { id: row.job_api_id, jobId: row.job_id, status: row.job_status, returnCode: row.return_code }
      : null,
    error: row.error,
  };
}

function toApiChain(row) {
  return {
    id: row.id,
    owner: row.owner,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    environmentId: row.environment_id,
    steps: row.steps.map(toApiStep),
  };
}

const jobFields = (job) => ({
  job_api_id: job.id,
  job_id: job.jobId,
  job_status: job.status,
  return_code: job.returnCode ?? null,
});

// source: "mock" or "mainframe", matching job history.
// submit(step, { owner, chainId, chainStep, environmentId, orgId }): the same
//   submit path POST /api/jobs uses; resolves to the API job. step is
//   { jcl, ...server-specific fields }.
// getJob(id, environmentId): resolves to the API job's current state in that
//   environment. Rejects with an error whose status is 401 or 404 when looking
//   again would not help.
// pollMs: how often a running step's job is looked up.
// onFinished(chain, orgId), optional (SPOOL-45): called once when a chain ends by
// itself, succeeded or failed, with the chain in its API shape. Not called for a
// canceled chain, or one marked failed by a restart. It never delays or breaks
// the chain.
export function createChainRunner({ source, submit, getJob, pollMs, onFinished }) {
  const running = new Map(); // chain id -> { ended }: true once canceled or finished

  async function announce(chainId, scope) {
    try {
      const row = await getChain(chainId, source, scope);
      if (row && onFinished) onFinished(toApiChain(row), row.org_id);
    } catch (err) {
      console.error(`Chain ${chainId} finish listener failed: ${err.message}`);
    }
  }

  // Looks the job up until it reaches OUTPUT, keeping the step's status current.
  async function waitForOutput(chainId, index, job, scope) {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    let lastError = null;

    while (job.status !== "OUTPUT") {
      if (Date.now() > deadline) {
        throw new Error(`Job ${job.id} did not finish within ${STEP_TIMEOUT_MS / 60000} minutes`);
      }
      await wait(pollMs);
      try {
        const latest = await getJob(job.id, scope.environmentId);
        if (latest.status !== job.status) await updateChainStep(chainId, index, jobFields(latest), scope);
        job = latest;
        lastError = null;
      } catch (err) {
        if (FATAL_LOOKUP_STATUSES.has(err.status)) throw err;
        if (err.message !== lastError) console.error(`Chain ${chainId} could not check ${job.id}: ${err.message}`);
        lastError = err.message;
      }
    }
    return job;
  }

  // scope: { environmentId, orgId } of the chain.
  async function runChain(chainId, steps, owner, scope) {
    const control = running.get(chainId);
    // A canceled chain already has its final status; only its steps still update.
    // ended is set before the save, so cancel can't change a chain that is finishing.
    const stop = async (status, error = null) => {
      if (control.ended) return;
      control.ended = true;
      await finishChain(chainId, status, error, scope);
      await announce(chainId, scope);
    };
    try {
      for (const [index, step] of steps.entries()) {
        if (control.ended) return;
        await updateChainStep(chainId, index, { state: "running" }, scope);
        // Canceled during that save, so the step must not be submitted.
        if (control.ended) {
          await updateChainStep(chainId, index, { state: "skipped" }, scope);
          return;
        }

        let job;
        try {
          job = await submit(step, { owner, chainId, chainStep: index, ...scope });
          await updateChainStep(chainId, index, jobFields(job), scope);
          job = await waitForOutput(chainId, index, job, scope);
        } catch (err) {
          await updateChainStep(chainId, index, { state: "failed", error: err.message }, scope);
          await stop("failed", `Step ${index + 1} failed: ${err.message}`);
          return;
        }

        const ok = passed(job.returnCode);
        await updateChainStep(chainId, index, { ...jobFields(job), state: ok ? "succeeded" : "failed" }, scope);
        if (!ok) {
          await stop("failed", `Step ${index + 1} ended with ${job.returnCode ?? "no return code"}`);
          return;
        }
      }
      await stop("succeeded");
    } finally {
      running.delete(chainId);
    }
  }

  // A chain in another environment is not found, as if it didn't exist.
  async function find(id, scope) {
    const row = typeof id === "string" ? await getChain(id, source, scope) : null;
    if (!row) throw new ChainError(404, "Chain not found");
    return row;
  }

  return {
    async start() {
      // A chain this process has already started isn't one a restart interrupted.
      const orphaned = (await listRunningChains(source)).filter(({ id }) => !running.has(id));
      for (const { id, org_id: orgId, environment_id: environmentId } of orphaned) {
        const scope = { environmentId, orgId };
        for (const step of (await getChain(id, source, scope)).steps) {
          if (step.state === "running") {
            const error = "The server restarted before this step finished";
            await updateChainStep(id, step.step, { state: "failed", error }, scope);
          }
        }
        await finishChain(id, "failed", "The server restarted while this chain was running", scope);
      }
      if (orphaned.length > 0) console.log(`Marked ${orphaned.length} interrupted chain(s) as failed`);
    },

    // steps are validated by the router: [{ name, jcl, ...server-specific fields }].
    // environmentId and orgId are the environment the request was scoped to.
    async create({ owner = null, steps, environmentId, orgId }) {
      const scope = { environmentId, orgId };
      const id = randomUUID();
      running.set(id, { ended: false });
      try {
        await insertChain({ id, owner, steps, ...scope }, source);
      } catch (err) {
        running.delete(id);
        throw err;
      }
      const created = toApiChain(await getChain(id, source, scope));
      runChain(id, steps, owner, scope)
        .catch(async (err) => {
          console.error(`Chain ${id} stopped unexpectedly: ${err.message}`);
          if ((await getChain(id, source, scope))?.status === "running") {
            await finishChain(id, "failed", err.message, scope);
            await announce(id, scope);
          }
        })
        .catch((err) => console.error(`Chain ${id} could not be marked as failed: ${err.message}`));
      return created;
    },

    async list(scope) {
      return (await listChains(source, scope)).map(toApiChain);
    },

    async get(id, scope) {
      return toApiChain(await find(id, scope));
    },

    async history(id, scope) {
      await find(id, scope);
      return listHistoryForChain(id, source, scope);
    },

    // Stops the chain before its next submit. A job already submitted keeps
    // running, and its step still updates when it finishes.
    async cancel(id, scope) {
      const row = await find(id, scope);
      const control = running.get(id);
      if (row.status !== "running" || !control || control.ended) throw new ChainError(409, "Chain has already finished");
      control.ended = true;
      await finishChain(id, "canceled", null, scope);
      return toApiChain(await getChain(id, source, scope));
    },
  };
}
