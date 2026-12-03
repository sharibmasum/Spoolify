import { Session, SessConstants } from "@zowe/imperative";
import { DEFAULT_ENVIRONMENT_ID, getEnvironment } from "./db.js";
import { decryptCredentials } from "./environments.js";

// Tags this server's rows in the shared job history database (see db.js).
export const HISTORY_SOURCE = "mainframe";

// The message toHttpError in index.js turns into a 500.
const NOT_CONFIGURED = "Mainframe connection is not configured";

// Builds a Zowe session for one registered environment (SPOOL-40), with that
// environment's own z/OSMF URL and stored credentials. server/.env is not read:
// its mainframe becomes the default environment at startup (environments.js).
// The SDK needs a real Session instance; a plain object of the same fields fails
// once a request is made.
export function buildSession(environmentId) {
  const row = getEnvironment(environmentId);
  if (!row) {
    const hint =
      environmentId === DEFAULT_ENVIRONMENT_ID
        ? " Set MAINFRAME_HOST, MAINFRAME_USER, MAINFRAME_PASSWORD and SPOOLIFY_SECRET_KEY in server/.env and restart, so the server registers it (docs/environments.md)."
        : "";
    throw new Error(`${NOT_CONFIGURED}: environment ${environmentId} is not registered.${hint}`);
  }

  let credentials;
  try {
    credentials = decryptCredentials(row.id, row.credentials);
  } catch (err) {
    throw new Error(`${NOT_CONFIGURED}: the credentials of environment ${row.id} can't be read. ${err.message}`);
  }
  const url = new URL(row.zosmf_base_url);
  return new Session({
    hostname: url.hostname,
    port: Number(url.port || 443),
    user: credentials.username,
    password: credentials.password,
    type: SessConstants.AUTH_TYPE_BASIC,
    protocol: SessConstants.HTTPS_PROTOCOL,
    rejectUnauthorized: process.env.MAINFRAME_REJECT_UNAUTHORIZED !== "false",
  });
}

// The response shapes below are shared with the mock server (docs/api.md).
// jobName duplicates name because SPOOL-1 and SPOOL-2 specified different fields.
// environmentId is the environment the job was read from or submitted to (§9.5).
export function toApiJob(job, environmentId) {
  return {
    id: `${job.jobname}-${job.jobid}`,
    jobId: job.jobid,
    jobName: job.jobname,
    name: job.jobname,
    owner: job.owner,
    status: job.status,
    // z/OSMF has no final return code until the job reaches OUTPUT.
    returnCode: job.status === "OUTPUT" ? (job.retcode ?? null) : null,
    environmentId,
  };
}

export function toApiFile(file) {
  return {
    id: String(file.id),
    ddName: file.ddname,
    stepName: file.stepname,
    procStep: file.procstep ?? null,
  };
}
