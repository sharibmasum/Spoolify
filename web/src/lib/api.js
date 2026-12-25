// Small client for the Spoolify API (see docs/api.md).
//
// Leave VITE_API_URL unset in dev to go through the Vite proxy (see
// vite.config.js), or set it to e.g. http://localhost:4000 when the server
// sends CORS headers.
export const API_URL = import.meta.env.VITE_API_URL ?? "";

function unreachable() {
  return Object.assign(new Error("Can't reach the server."), { unreachable: true });
}

// Sends a request and returns the parsed JSON body. Throws an Error whose
// message is safe to show on screen, with the HTTP status if the API answered,
// or with unreachable set if it didn't.
async function send(path, options) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      credentials: "same-origin",
    });
  } catch {
    throw unreachable();
  }

  if (res.status === 204) return null;
  const body = await res.json().catch(() => null);

  if (!res.ok) {
    // The API returns errors as { "error": "..." }. A 5xx without one comes from a
    // proxy that couldn't reach it.
    if (!body?.error && res.status >= 500) throw unreachable();
    const err = new Error(body?.error ?? `Request failed (HTTP ${res.status}).`);
    err.status = res.status;
    throw err;
  }

  return body;
}

const accessDeniedListeners = new Set();

// Calls listener after any request is refused with a 401 or 403, which can mean the
// session ended or the user's role changed (SPOOL-68). It can also mean the mainframe
// rejected its login, so check GET /api/me before acting on it. Returns a function
// that removes the listener.
export function onAccessDenied(listener) {
  accessDeniedListeners.add(listener);
  return () => accessDeniedListeners.delete(listener);
}

// send, for everything but the session calls below.
export async function request(path, options) {
  try {
    return await send(path, options);
  } catch (err) {
    if (err.status === 401 || err.status === 403) accessDeniedListeners.forEach((listener) => listener());
    throw err;
  }
}

export function environmentPath(path, environmentId) {
  if (!environmentId) return path;
  const query = new URLSearchParams({ environmentId });
  return `${path}${path.includes("?") ? "&" : "?"}${query}`;
}

function jobPath(id) {
  return `/api/jobs/${encodeURIComponent(id)}`;
}

export function listJobs(environmentId) {
  return request(environmentPath("/api/jobs", environmentId));
}

export function submitJob(jcl, environmentId) {
  return request(environmentPath("/api/jobs", environmentId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jcl }),
  });
}

export function cancelJob(id, environmentId) {
  return request(environmentPath(jobPath(id), environmentId), { method: "DELETE" });
}

export function getJob(id, environmentId) {
  return request(environmentPath(jobPath(id), environmentId));
}

export function listSpoolFiles(id, environmentId) {
  return request(environmentPath(`${jobPath(id)}/files`, environmentId));
}

export function getSpoolFile(id, fileId, environmentId) {
  return request(environmentPath(`${jobPath(id)}/files/${encodeURIComponent(fileId)}`, environmentId));
}

export function listOrganizations() {
  return request("/api/orgs");
}

export function listEnvironments(orgId) {
  return request(`/api/orgs/${encodeURIComponent(orgId)}/environments`);
}

function datasetRequest(path, environmentId) {
  return request(environmentPath(`/api/datasets${path}`, environmentId));
}

export function listDatasets(environmentId) {
  return datasetRequest("", environmentId);
}

export function listDatasetMembers(environmentId, dataset) {
  return datasetRequest(`/${encodeURIComponent(dataset)}/members`, environmentId);
}

export function getDatasetMember(environmentId, dataset, member) {
  return datasetRequest(`/${encodeURIComponent(dataset)}/members/${encodeURIComponent(member)}`, environmentId);
}

export async function getCurrentUser() {
  try {
    return await send("/api/me");
  } catch (err) {
    if (err.status === 401) return null;
    throw err;
  }
}

export function login(username, password) {
  return send("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
}

export function logout() {
  return send("/api/logout", { method: "POST" });
}

// filters: { name, owner, status, from, to }; empty values are left out.
export function listHistory(filters = {}, environmentId) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    const v = typeof value === "string" ? value.trim() : value;
    if (v) params.set(key, v);
  }
  const query = params.toString();
  return request(environmentPath(`/api/history${query ? `?${query}` : ""}`, environmentId));
}

// One history entry, including the original `jcl`.
export function getHistoryEntry(historyId, environmentId) {
  return request(environmentPath(`/api/history/${encodeURIComponent(historyId)}`, environmentId));
}

function chainPath(id) {
  return `/api/chains/${encodeURIComponent(id)}`;
}

// Starts a job chain (SPOOL-8): steps is a list of JCL strings, run in order.
// Resolves straight away with the chain; poll getChain for progress.
export function startChain(steps, environmentId) {
  return request(environmentPath("/api/chains", environmentId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ steps }),
  });
}

export function listChains(environmentId) {
  return request(environmentPath("/api/chains", environmentId));
}

export function getChain(id, environmentId) {
  return request(environmentPath(chainPath(id), environmentId));
}

export function cancelChain(id, environmentId) {
  return request(environmentPath(`${chainPath(id)}/cancel`, environmentId), { method: "POST" });
}

// AI assist (docs/ai-assist.md): { enabled, provider, model }. enabled is false if the
// environment's organization has it off.
export function getAiStatus(environmentId) {
  return request(environmentPath("/api/ai/status", environmentId));
}

// "Explain this job" (FR-23): { jobId, summary, suggestedJcl, model, generatedAt }.
// A 503 means the model gave no usable answer.
export function explainJob(id, environmentId) {
  return request(environmentPath(`${jobPath(id)}/explain`, environmentId), { method: "POST" });
}

// "Suggest a fix" (FR-24): the same shape, with suggestedJcl as complete JCL
// to review, or null. Never submits anything.
export function suggestFix(id, environmentId) {
  return request(environmentPath(`${jobPath(id)}/suggest-fix`, environmentId), { method: "POST" });
}
