// Client for the schedules API (see docs/api.md, "Schedules").
import { environmentPath, request } from "./api.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function schedulePath(id) {
  return `/api/schedules/${encodeURIComponent(id)}`;
}

export function listSchedules(environmentId) {
  return request(environmentPath("/api/schedules", environmentId));
}

// payload: { jcl, name? } plus exactly one of `cron` or `runAt` (ISO date-time).
export function createSchedule(payload, environmentId) {
  return request(environmentPath("/api/schedules", environmentId), {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export function setScheduleEnabled(id, enabled, environmentId) {
  return request(environmentPath(schedulePath(id), environmentId), {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ enabled }),
  });
}

export function deleteSchedule(id, environmentId) {
  return request(environmentPath(schedulePath(id), environmentId), { method: "DELETE" });
}

// Jobs this schedule has submitted so far, newest first.
export function listScheduleJobs(id, environmentId) {
  return request(environmentPath(`${schedulePath(id)}/history`, environmentId));
}
