import express from "express";
import { ROLES, hasRole, normalizeUsername } from "../lib/auth.js";
import { asyncHandler } from "../lib/error-handler.js";

// PATCH /api/users/:username (SPOOL-39, PRD §9.3, §10): an organization admin
// changes a user's role. Mounted by both servers, each with its own
// setRole(orgId, username, role), which returns "ok", "not_member" or
// "last_admin", and its own currentUser(req) (see org-routes.js).
//
// The role changes in the caller's own organization (currentUser(req).orgId),
// never one named by the client (NFR-03). A user who isn't a member there gets
// 404, so the response doesn't reveal who is in other organizations.

export function createUserRouter({ setRole, currentUser }) {
  const router = express.Router();

  router.patch("/api/users/:username", asyncHandler(async (req, res) => {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: "Not logged in" });
    if (!user.platformAdmin && !hasRole(user.role, "admin")) {
      return res.status(403).json({ error: "This needs the admin role in your organization" });
    }
    if (!req.is("application/json")) {
      return res.status(415).json({ error: "Content-Type must be application/json" });
    }
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length !== 1 || !ROLES.includes(body.role)) {
      return res.status(400).json({ error: `Body must be { "role": "${ROLES.join('" | "')}" }` });
    }

    const username = normalizeUsername(req.params.username);
    const result = username ? await setRole(user.orgId, username, body.role) : "not_member";
    if (result === "not_member") return res.status(404).json({ error: "User not found in this organization" });
    if (result === "last_admin") {
      return res.status(409).json({ error: "An organization must keep at least one admin" });
    }
    res.json({ username, orgId: user.orgId, role: body.role });
  }));

  return router;
}
