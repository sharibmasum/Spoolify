import { ZosmfHeaders, ZosmfRestClient } from "@zowe/core-for-zowe-sdk";
import { EncodeUri, Headers, Session, SessConstants } from "@zowe/imperative";
import { JobsConstants } from "@zowe/zos-jobs-for-zowe-sdk";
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
export async function buildSession(environmentId) {
  const row = await getEnvironment(environmentId);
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

const DATASETS = "/zosmf/restfiles/ds";
const DATASET_NAME = /^[A-Z@#$][A-Z0-9@#$-]{0,7}(\.[A-Z@#$][A-Z0-9@#$-]{0,7})*$/i;
const MEMBER_NAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/i;

export function validateDatasetPath(req, res, next) {
  const { name, member } = req.params;
  if (name.length > 44 || !DATASET_NAME.test(name) || (member !== undefined && !MEMBER_NAME.test(member))) {
    return res.status(400).json({ error: "Invalid dataset or member name" });
  }
  req.params.name = name.toUpperCase();
  if (member !== undefined) req.params.member = member.toUpperCase();
  next();
}

export async function listDatasetMembers(session, name) {
  const path = EncodeUri.encUriPathForZos(session, `${DATASETS}/${name}/member`);
  const { items } = await ZosmfRestClient.getExpectJSON(session, path, [
    ZosmfHeaders.ACCEPT_ENCODING,
    ZosmfHeaders.X_IBM_MAX_ITEMS,
  ]);
  return items.map(({ member }) => ({ name: member }));
}

export async function listDatasets(session) {
  const { items } = await ZosmfRestClient.getExpectJSON(session, `${DATASETS}?dslevel=**`, [
    ZosmfHeaders.ACCEPT_ENCODING,
    ZosmfHeaders.X_IBM_ATTRIBUTES_BASE,
    ZosmfHeaders.X_IBM_MAX_ITEMS,
  ]);
  return items.map(({ dsname, dsorg }) => ({ name: dsname, type: dsorg ?? null }));
}

// z/OSMF returns both JES spool records and dataset member records as text.
function readMainframeText(session, path, headers = []) {
  return ZosmfRestClient.getExpectString(session, EncodeUri.encUriPathForZos(session, path), [
    Headers.TEXT_PLAIN_UTF8,
    ...headers,
  ]);
}

export function readSpoolContent(session, file) {
  const { RESOURCE, RESOURCE_SPOOL_FILES, RESOURCE_SPOOL_CONTENT } = JobsConstants;
  return readMainframeText(
    session,
    `${RESOURCE}/${file.jobname}/${file.jobid}${RESOURCE_SPOOL_FILES}/${file.id}${RESOURCE_SPOOL_CONTENT}`,
  );
}

export function readDatasetMember(session, name, member) {
  return readMainframeText(session, `${DATASETS}/${name}(${member})`, [{ "X-IBM-Data-Type": "text" }]);
}
