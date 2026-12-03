import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { findUserByUsername } from "./db.js";

export const SESSION_COOKIE = "spoolify_session";
const SESSION_MS = 24 * 60 * 60 * 1000;
const COOKIE_OPTIONS = { httpOnly: true, sameSite: "lax", path: "/" };

// Same rules as a job owner (docs/api.md), since the username becomes the owner.
const VALID_USERNAME = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;

// In memory on purpose: sessions reset when the server restarts, like the mock's jobs.
const sessions = new Map(); // token -> { username, expiresAt }

// Compared against when the username doesn't exist, so a wrong username takes as
// long as a wrong password and doesn't reveal which usernames are real.
const DUMMY_HASH = bcrypt.hashSync("spoolify-no-such-user", 10);

// Returns the uppercase username, or null if it isn't a valid one.
export function normalizeUsername(value) {
  if (typeof value !== "string") return null;
  const username = value.trim().toUpperCase();
  return VALID_USERNAME.test(username) ? username : null;
}

function sessionFor(req) {
  const token = req.cookies?.[SESSION_COOKIE];
  const session = token ? sessions.get(token) : undefined;
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function dropExpiredSessions() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
}

// POST /api/login
export function login(req, res) {
  const { username, password } = req.body ?? {};
  const name = normalizeUsername(username);
  const user = name ? findUserByUsername(name) : null;
  const passwordOk = bcrypt.compareSync(
    typeof password === "string" ? password : "",
    user?.password_hash ?? DUMMY_HASH
  );
  if (!user || !passwordOk) {
    return res.status(401).json({ error: "Invalid username or password" });
  }

  dropExpiredSessions();
  const token = randomUUID();
  sessions.set(token, { username: user.username, expiresAt: Date.now() + SESSION_MS });
  res.cookie(SESSION_COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_MS });
  res.json({ username: user.username });
}

// POST /api/logout
export function logout(req, res) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) sessions.delete(token);
  res.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
  res.status(204).end();
}

// GET /api/me
export function me(req, res) {
  const session = sessionFor(req);
  if (!session) return res.status(401).json({ error: "Not logged in" });
  res.json({ username: session.username });
}

// Middleware for routes that change things. Sets req.username for the handler.
export function requireAuth(req, res, next) {
  const session = sessionFor(req);
  if (!session) return res.status(401).json({ error: "Not logged in" });
  req.username = session.username;
  next();
}

// The logged-in user's organization and platform-admin flag, read fresh from the
// database on each call so a change made with seed-user applies at once.
// Returns { username, orgId, platformAdmin }, or null when not logged in.
export function currentUser(req) {
  const session = sessionFor(req);
  const user = session ? findUserByUsername(session.username) : null;
  if (!user) return null;
  return { username: user.username, orgId: user.org_id, platformAdmin: user.platform_admin === 1 };
}
