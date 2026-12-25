import { createHash, randomBytes } from "node:crypto";
import { insertApiKey, listApiKeys, revokeApiKey, useApiKey } from "./db.js";
import { asyncHandler } from "./error-handler.js";

// Service-account API keys (SPOOL-52, FR-25): how a CI/CD pipeline calls the API
// without a password or a session. The routes are in routes/key-routes.js;
// docs/auth.md explains the model.
//
// The full key is returned once, at creation, and only its hash is kept. It is 32
// random bytes, so it can't be guessed and a plain SHA-256 is enough; a slow password
// hash would only slow down every request.

const PREFIX_LENGTH = 12; // "spk_" and 8 characters

export const hashKey = (key) => createHash("sha256").update(key).digest("hex");

export function newApiKey() {
  const key = `spk_${randomBytes(32).toString("base64url")}`;
  return { id: `key_${randomBytes(4).toString("hex")}`, key, prefix: key.slice(0, PREFIX_LENGTH), hash: hashKey(key) };
}

// Never includes the key or its hash.
export function toApiKey(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    role: row.role,
    prefix: row.prefix,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

// The real server's store. The mock has its own, in memory, with the same methods.
export function createApiKeyStore() {
  return {
    // fields: orgId, name, role, createdBy (already checked). The result is the only
    // time the key itself is returned.
    async createKey(fields) {
      const { key, ...stored } = newApiKey();
      return { ...toApiKey(await insertApiKey({ ...stored, ...fields })), key };
    },
    listKeys: async (orgId) => (await listApiKeys(orgId)).map(toApiKey),
    revokeKey: revokeApiKey,
    // The key's row, or null if it doesn't exist or was revoked.
    useKey: useApiKey,
  };
}

// Middleware, before every route. A request with "Authorization: Bearer <key>" acts
// as that key: req.apiKeyUser has the shape of auth.js's currentUser(req), so every
// role and environment check works on it unchanged. The key is looked up on each
// request, so revoking it applies to the next one. An unknown or revoked key is 401
// on every route, even those that need no login, so a pipeline can't mistake an
// anonymous answer for its own.
//
// Jobs, schedules and chains a key creates are owned by the user who created the key.
export function apiKeyAuth(store) {
  return asyncHandler(async (req, res, next) => {
    const [scheme, key] = (req.headers.authorization ?? "").trim().split(/\s+/);
    if (scheme.toLowerCase() !== "bearer") return next();
    const row = key ? await store.useKey(hashKey(key)) : null;
    if (!row) return res.status(401).json({ error: "Invalid or revoked API key" });
    req.apiKeyUser = {
      username: row.created_by,
      orgId: row.org_id,
      platformAdmin: false,
      role: row.role,
      roles: { [row.org_id]: row.role },
    };
    next();
  });
}
