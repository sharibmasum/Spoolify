import express from "express";
import { ROLES, hasRole } from "../lib/auth.js";
import { asyncHandler } from "../lib/error-handler.js";

// POST, GET and DELETE /api/keys (SPOOL-52, FR-25, PRD §10): an organization's admins
// manage its API keys. Mounted by both servers, each with its own store (api-keys.js,
// or the mock's in-memory one) and its own currentUser(req) (see org-routes.js).
//
// Keys always belong to the caller's own organization, never one named by the client
// (NFR-03). An API key can't manage keys, whatever its role, so a leaked key can't
// make itself a replacement that outlives being revoked.

const FIELDS = new Set(["name", "role"]);
const MAX_NAME = 50;

export function createKeyRouter(store, { currentUser }) {
  const router = express.Router();

  // Sets req.admin, or answers 401 or 403.
  const requireAdmin = asyncHandler(async (req, res, next) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: "Not logged in" });
    if (req.apiKeyUser) return res.status(403).json({ error: "An API key can't manage API keys. Log in as an admin." });
    if (!user.platformAdmin && !hasRole(user.role, "admin")) {
      return res.status(403).json({ error: "This needs the admin role in your organization" });
    }
    req.admin = user;
    next();
  });

  router.post("/api/keys", requireAdmin, asyncHandler(async (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ error: "Content-Type must be application/json" });
    const body = req.body;
    const badRequest = (error) => res.status(400).json({ error });
    if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("Body must be a JSON object");
    const unknown = Object.keys(body).find((key) => !FIELDS.has(key));
    if (unknown) return badRequest(`Unknown field: ${unknown}`);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > MAX_NAME) {
      return badRequest(`name must be a nonempty string of at most ${MAX_NAME} characters`);
    }
    if (!ROLES.includes(body.role)) return badRequest(`role must be one of ${ROLES.join(", ")}`);

    const { orgId, username } = req.admin;
    // The one response with the full key, so nothing on the way may keep a copy.
    res.set("Cache-Control", "no-store");
    res.status(201).json(await store.createKey({ orgId, name, role: body.role, createdBy: username }));
  }));

  router.get("/api/keys", requireAdmin, asyncHandler(async (req, res) => {
    res.json(await store.listKeys(req.admin.orgId));
  }));

  router.delete("/api/keys/:id", requireAdmin, asyncHandler(async (req, res) => {
    if (!(await store.revokeKey(req.params.id, req.admin.orgId))) return res.status(404).json({ error: "API key not found" });
    res.status(204).end();
  }));

  return router;
}
