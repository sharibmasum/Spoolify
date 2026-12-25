import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isUniqueViolation } from "./database.js";
import {
  DEFAULT_ENVIRONMENT_ID,
  DEFAULT_ORG_ID,
  findEnvironmentByName,
  getEnvironment,
  getOrganization,
  insertEnvironment,
  insertOrganization,
  listAllEnvironments,
  listEnvironments,
  listOrganizations,
  recordEnvironmentCheck,
  setOrganizationAi,
} from "./db.js";

// Organizations and environments for the real server (SPOOL-38, FR-17/18).
// docs/environments.md explains the model; the routes are in routes/org-routes.js.

export const ENVIRONMENT_STATUSES = ["healthy", "unreachable", "auth_failed"];

// A health check that takes longer than this counts as unreachable.
const PROBE_TIMEOUT_MS = 10000;
// How often environments are re-checked in the background.
const CHECK_INTERVAL_MS = Number(process.env.ENV_HEALTH_CHECK_MS) || 5 * 60 * 1000;
// Background checks of an unreachable environment stop after this many failures
// in a row, so a dead endpoint is not retried forever.
export const MAX_FAILED_CHECKS = 5;

export class EnvironmentError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- Credentials at rest. AES-256-GCM with a key from SPOOLIFY_SECRET_KEY (64 hex
// characters). The environment ID is bound in as associated data, so ciphertext
// copied onto another environment's row fails to decrypt.

const KEY_PATTERN = /^[0-9a-f]{64}$/i;

function secretKey() {
  const raw = process.env.SPOOLIFY_SECRET_KEY?.trim();
  if (!raw || !KEY_PATTERN.test(raw)) {
    throw new EnvironmentError(
      500,
      "Environment credentials can't be stored: set SPOOLIFY_SECRET_KEY in server/.env to 64 hex characters (docs/environments.md)."
    );
  }
  return Buffer.from(raw, "hex");
}

export function encryptCredentials(environmentId, credentials) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  cipher.setAAD(Buffer.from(environmentId));
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((part) => (typeof part === "string" ? part : part.toString("base64"))).join(":");
}

export function decryptCredentials(environmentId, stored) {
  const [version, iv, tag, data] = stored.split(":");
  if (version !== "v1") throw new Error(`Unknown credentials format for environment ${environmentId}`);
  const decipher = createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(environmentId));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
}

// ---- Health check. One authenticated read against z/OSMF's jobs API: a 2xx means
// the endpoint answers and the credentials work.

export function probeZosmf(baseUrl, { username, password }, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const url = new URL("/zosmf/restjobs/jobs?max-jobs=1", baseUrl);
  const client = url.protocol === "http:" ? http : https;
  return new Promise((resolve) => {
    const request = client.get(
      url,
      {
        auth: `${username}:${password}`,
        headers: { "X-CSRF-ZOSMF-HEADER": "true" },
        timeout: timeoutMs,
        // Same setting the job routes use: Z Xplore has a self-signed certificate.
        rejectUnauthorized: process.env.MAINFRAME_REJECT_UNAUTHORIZED !== "false",
      },
      (response) => {
        response.resume();
        const code = response.statusCode;
        if (code >= 200 && code < 300) resolve("healthy");
        // 401: wrong user or password. 403: the user may not use z/OSMF.
        else if (code === 401 || code === 403) resolve("auth_failed");
        else resolve("unreachable");
      }
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", () => resolve("unreachable"));
  });
}

// ---- API shapes (PRD §9.1, §9.2). Credentials never leave this module.

export function toApiOrganization(row) {
  return { id: row.id, name: row.name, createdAt: row.created_at, aiEnabled: row.ai_enabled === 1 };
}

export function toApiEnvironment(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    zosmfBaseUrl: row.zosmf_base_url,
    status: row.status,
    lastCheckedAt: row.last_checked_at,
  };
}

const newId = (prefix) => `${prefix}_${randomBytes(4).toString("hex")}`;
const timestamp = () => new Date().toISOString();

// The DB-backed store the org router uses on the real server. The mock passes
// its own in-memory store with the same methods (mock-server.js).
export function createEnvironmentStore({ probe = probeZosmf } = {}) {
  async function checkEnvironment(row) {
    let status;
    try {
      status = await probe(row.zosmf_base_url, decryptCredentials(row.id, row.credentials));
    } catch (err) {
      // A key change or a damaged row: the environment can't be used, so say so.
      console.error(`Health check of environment ${row.id} failed: ${err.message}`);
      status = "auth_failed";
    }
    const updated = await recordEnvironmentCheck(row.id, status);
    if (status !== "healthy" && !shouldCheck(updated)) {
      console.warn(
        `Environment ${row.id} (${row.zosmf_base_url}) is ${status}; background health checks stopped. ` +
          "They resume when the server restarts."
      );
    }
    return updated;
  }

  return {
    async createOrganization(name) {
      return toApiOrganization(await insertOrganization({ id: newId("org"), name }));
    },

    async getOrganization(id) {
      const row = await getOrganization(id);
      return row ? toApiOrganization(row) : null;
    },

    async setAiEnabled(id, enabled) {
      return toApiOrganization(await setOrganizationAi(id, enabled));
    },

    async listOrganizations() {
      return (await listOrganizations()).map(toApiOrganization);
    },

    async listEnvironments(orgId) {
      return (await listEnvironments(orgId)).map(toApiEnvironment);
    },

    async getEnvironment(id) {
      const row = await getEnvironment(id);
      return row ? toApiEnvironment(row) : null;
    },

    // Checks the endpoint before saving, so the response carries a real status.
    // id is only given for the default environment (ensureDefaultEnvironment).
    async createEnvironment(orgId, { name, zosmfBaseUrl, username, password }, { id = newId("env") } = {}) {
      if (await findEnvironmentByName(orgId, name)) {
        throw new EnvironmentError(409, `This organization already has an environment named ${name}`);
      }
      const credentials = encryptCredentials(id, { username, password });
      const status = await probe(zosmfBaseUrl, { username, password });
      try {
        return toApiEnvironment(
          await insertEnvironment({ id, orgId, name, zosmfBaseUrl, credentials, status, checkedAt: timestamp() })
        );
      } catch (err) {
        // Two requests with the same name raced past the check above.
        if (isUniqueViolation(err)) {
          throw new EnvironmentError(409, `This organization already has an environment named ${name}`);
        }
        throw err;
      }
    },

    checkEnvironment,
  };
}

// auth_failed is not retried automatically: repeating a bad password can get the
// mainframe user ID revoked. Unreachable is retried up to MAX_FAILED_CHECKS times.
function shouldCheck(row) {
  if (row.status === "healthy") return true;
  if (row.status === "auth_failed") return false;
  return row.failed_checks < MAX_FAILED_CHECKS;
}

// Checks every environment once at start (skipping any checked in the last
// minute, such as one ensureDefaultEnvironment just added), then re-checks the ones shouldCheck
// allows every CHECK_INTERVAL_MS. Resolves to a stop function.
export async function startHealthChecks(store, { intervalMs = CHECK_INTERVAL_MS } = {}) {
  let running = false;
  const run = async (listRows) => {
    if (running) return;
    running = true;
    try {
      const rows = await listRows();
      await Promise.all(rows.map((row) => store.checkEnvironment(row)));
    } catch (err) {
      console.error(`Environment health checks failed: ${err.message}`);
    } finally {
      running = false;
    }
  };

  // Without the key every check would fail to decrypt and mark the environment
  // auth_failed, so with any environment saved, a missing key turns checks off.
  const all = await listAllEnvironments();
  if (all.length > 0) {
    try {
      secretKey();
    } catch (err) {
      console.warn(`${err.message} Environment health checks are off.`);
      return () => {};
    }
  }
  const recent = new Date(Date.now() - 60 * 1000).toISOString();
  run(() => all.filter((row) => row.last_checked_at < recent));
  const timer = setInterval(() => run(async () => (await listAllEnvironments()).filter(shouldCheck)), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

// Moves a pre-Phase 2 install's one mainframe from server/.env into the default
// organization as its first environment (NFR-01), with the ID env_default that
// migration 8 gave that organization's existing schedules, chains and history.
// Does nothing once that organization has an environment, or when .env or
// SPOOLIFY_SECRET_KEY is missing.
export async function ensureDefaultEnvironment(store) {
  const { MAINFRAME_HOST, MAINFRAME_PORT, MAINFRAME_USER, MAINFRAME_PASSWORD } = process.env;
  if (!MAINFRAME_HOST || !MAINFRAME_USER || !MAINFRAME_PASSWORD) return null;
  if ((await listEnvironments(DEFAULT_ORG_ID)).length > 0) return null;
  try {
    secretKey();
  } catch (err) {
    console.warn(`${err.message} The default environment was not created.`);
    return null;
  }
  const zosmfBaseUrl = new URL(`https://${MAINFRAME_HOST}:${MAINFRAME_PORT || 443}`).origin;
  return store.createEnvironment(
    DEFAULT_ORG_ID,
    { name: "default", zosmfBaseUrl, username: MAINFRAME_USER, password: MAINFRAME_PASSWORD },
    { id: DEFAULT_ENVIRONMENT_ID }
  );
}

