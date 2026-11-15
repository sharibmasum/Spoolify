import { Session, SessConstants } from "@zowe/imperative";

// Tags this server's rows in the shared job history database (see db.js).
export const HISTORY_SOURCE = "mainframe";

const REQUIRED_ENV =["MAINFRAME_HOST", "MAINFRAME_USER", "MAINFRAME_PASSWORD"];

// Builds a Zowe session from server/.env. The SDK needs a real Session instance;
// a plain object of the same fields fails once a request is made.
export function buildSession() {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Mainframe connection is not configured. Set ${missing.join(", ")} in server/.env.`);
  }

  return new Session({
    hostname: process.env.MAINFRAME_HOST,
    port: Number(process.env.MAINFRAME_PORT || 443),
    user: process.env.MAINFRAME_USER,
    password: process.env.MAINFRAME_PASSWORD,
    type: SessConstants.AUTH_TYPE_BASIC,
    protocol: SessConstants.HTTPS_PROTOCOL,
    rejectUnauthorized: process.env.MAINFRAME_REJECT_UNAUTHORIZED !== "false",
  });
}

// The response shapes below are shared with the mock server (docs/api.md).
// jobName duplicates name because SPOOL-1 and SPOOL-2 specified different fields.
export function toApiJob(job) {
  return {
    id: `${job.jobname}-${job.jobid}`,
    jobId: job.jobid,
    jobName: job.jobname,
    name: job.jobname,
    owner: job.owner,
    status: job.status,
    // z/OSMF has no final return code until the job reaches OUTPUT.
    returnCode: job.status === "OUTPUT" ? (job.retcode ?? null) : null,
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
