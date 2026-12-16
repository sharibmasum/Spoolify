import { randomUUID } from "node:crypto";
import {
  finishChain,
  getChain,
  insertChain,
  listChains,
  listHistoryForChain,
  listRunningChainIds,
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
// one environment's chains at a time.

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
  const running = new Map(); // chain id -> { canceled }

  function announce(chainId) {
    try {
      const row = getChain(chainId, source);
      if (row && onFinished) onFinished(toApiChain(row), row.org_id);
    } catch (err) {
      console.error(`Chain ${chainId} finish listener failed: ${err.message}`);
    }
  }

  // Looks the job up until it reaches OUTPUT, keeping the step's status current.
  async function waitForOutput(chainId, index, job, environmentId) {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    let lastError = null;

    while (job.status !== "OUTPUT") {
      if (Date.now() > deadline) {
        throw new Error(`Job ${job.id} did not finish within ${STEP_TIMEOUT_MS / 60000} minutes`);
      }
      await wait(pollMs);
      try {
        const latest = await getJob(job.id, environmentId);
        if (latest.status !== job.status) updateChainStep(chainId, index, jobFields(latest));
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
    const stop = (status, error) => {
      if (control.canceled) return;
      finishChain(chainId, status, error);
      announce(chainId);
    };
    try {
      for (const [index, step] of steps.entries()) {
        if (control.canceled) return;
        updateChainStep(chainId, index, { state: "running" });

        let job;
        try {
          job = await submit(step, { owner, chainId, chainStep: index, ...scope });
          updateChainStep(chainId, index, jobFields(job));
          job = await waitForOutput(chainId, index, job, scope.environmentId);
        } catch (err) {
          updateChainStep(chainId, index, { state: "failed", error: err.message });
          stop("failed", `Step ${index + 1} failed: ${err.message}`);
          return;
        }

        const ok = passed(job.returnCode);
        updateChainStep(chainId, index, { ...jobFields(job), state: ok ? "succeeded" : "failed" });
        if (!ok) {
          stop("failed", `Step ${index + 1} ended with ${job.returnCode ?? "no return code"}`);
          return;
        }
      }
      stop("succeeded");
    } finally {
      running.delete(chainId);
    }
  }

  // A chain in another environment is not found, as if it didn't exist.
  function find(id, environmentId) {
    const row = typeof id === "string" ? getChain(id, source) : null;
    if (!row || row.environment_id !== environmentId) throw new ChainError(404, "Chain not found");
    return row;
  }

  return {
    start() {
      const orphaned = listRunningChainIds(source);
      for (const id of orphaned) {
        for (const step of getChain(id, source).steps) {
          if (step.state === "running") {
            updateChainStep(id, step.step, { state: "failed", error: "The server restarted before this step finished" });
          }
        }
        finishChain(id, "failed", "The server restarted while this chain was running");
      }
      if (orphaned.length > 0) console.log(`Marked ${orphaned.length} interrupted chain(s) as failed`);
    },

    // steps are validated by the router: [{ name, jcl, ...server-specific fields }].
    // environmentId and orgId are the environment the request was scoped to.
    create({ owner = null, steps, environmentId, orgId }) {
      const id = randomUUID();
      insertChain({ id, owner, steps, environmentId, orgId }, source);
      running.set(id, { canceled: false });
      runChain(id, steps, owner, { environmentId, orgId }).catch((err) => {
        console.error(`Chain ${id} stopped unexpectedly: ${err.message}`);
        if (getChain(id, source)?.status === "running") {
          finishChain(id, "failed", err.message);
          announce(id);
        }
      });
      return toApiChain(getChain(id, source));
    },

    list(environmentId) {
      return listChains(source, environmentId).map(toApiChain);
    },

    get(id, environmentId) {
      return toApiChain(find(id, environmentId));
    },

    history(id, environmentId) {
      find(id, environmentId);
      return listHistoryForChain(id, source);
    },

    // Stops the chain before its next submit. A job already submitted keeps
    // running, and its step still updates when it finishes.
    cancel(id, environmentId) {
      const row = find(id, environmentId);
      const control = running.get(id);
      if (row.status !== "running" || !control) throw new ChainError(409, "Chain has already finished");
      control.canceled = true;
      finishChain(id, "canceled");
      return toApiChain(getChain(id, source));
    },
  };
}
