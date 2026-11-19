// Small client for the Spoolify API (see docs/api.md).
//
// Leave VITE_API_URL unset in dev to go through the Vite proxy (see
// vite.config.js), or set it to e.g. http://localhost:4000 when the server
// sends CORS headers.
const API_URL = import.meta.env.VITE_API_URL ?? "";

// Sends a request and returns the parsed JSON body. Throws an Error whose
// message is safe to show on screen.
async function request(path, options) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      credentials: "same-origin",
    });
  } catch {
    throw new Error("Can't reach the server.");
  }

  if (res.status === 204) return null;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    // The API returns errors as { "error": "..." }.
    if (res.status === 401) {
      const error = new Error(body?.error ?? "Not logged in");
      error.status = 401;
      throw error;
    }
    if (body?.error) throw new Error(body.error);
    // A 5xx with no error body comes from the dev proxy when the API
    // server is down.
    if (res.status >= 500) throw new Error("Can't reach the server.");
    throw new Error(`Request failed (HTTP ${res.status}).`);
  }
  return body;
}

function jobPath(id) {
  return `/api/jobs/${encodeURIComponent(id)}`;
}

export function submitJob(jcl) {
  return request("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jcl }),
  });
}

export function cancelJob(id) {
  return request(jobPath(id), { method: "DELETE" });
}

export function getJob(id) {
  return request(jobPath(id));
}

export function listSpoolFiles(id) {
  return request(`${jobPath(id)}/files`);
}

export function getSpoolFile(id, fileId) {
  return request(`${jobPath(id)}/files/${encodeURIComponent(fileId)}`);
}

export async function getCurrentUser() {
  try {
    return await request("/api/me");
  } catch (err) {
    if (err.status === 401) return null;
    throw err;
  }
}

export function login(username, password) {
  return request("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
}

export function logout() {
  return request("/api/logout", { method: "POST" });
}