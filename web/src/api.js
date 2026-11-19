// Small client for the Spoolify API (see docs/api.md).
//
// Leave VITE_API_URL unset in dev to go through the Vite proxy (see
// vite.config.js), or set it to e.g. http://localhost:4000 when the server
// sends CORS headers.
const API_URL = import.meta.env.VITE_API_URL ?? "";

// Sends a request and returns the parsed JSON body. Throws an Error whose
// message is safe to show on screen.
export async function request(path, options) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, options);
  } catch {
    throw new Error("Can't reach the server.");
  }

  if (res.status === 204) return null;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    let message;
    // The API returns errors as { "error": "..." }.
    if (body?.error) message = body.error;
    // A 5xx with no error body comes from the dev proxy when the API
    // server is down.
    else if (res.status >= 500) message = "Can't reach the server.";
    else message = `Request failed (HTTP ${res.status}).`;
    const err = new Error(message);
    err.status = res.status; // e.g. 404 when a job's output has aged off
    throw err;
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

// filters: { name, owner, status, from, to }; empty values are left out.
export function listHistory(filters = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    const v = typeof value === "string" ? value.trim() : value;
    if (v) params.set(key, v);
  }
  const query = params.toString();
  return request(`/api/history${query ? `?${query}` : ""}`);
}

// One history entry, including the original `jcl`.
export function getHistoryEntry(historyId) {
  return request(`/api/history/${encodeURIComponent(historyId)}`);
}
