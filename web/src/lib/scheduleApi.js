// Client for the schedules API (see docs/api.md, "Schedules").
import { request } from "./api.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function schedulePath(id) {
  return `/api/schedules/${encodeURIComponent(id)}`;
}

export function listSchedules() {
  return request("/api/schedules");
}

// payload: { jcl, name? } plus exactly one of `cron` or `runAt` (ISO date-time).
export function createSchedule(payload) {
  return request("/api/schedules", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export function setScheduleEnabled(id, enabled) {
  return request(schedulePath(id), {
    method: "PATCH",
    headers: JSON_HEADERS,
    body: JSON.stringify({ enabled }),
  });
}

export function deleteSchedule(id) {
  return request(schedulePath(id), { method: "DELETE" });
}

// Jobs this schedule has submitted so far, newest first.
export function listScheduleJobs(id) {
  return request(`${schedulePath(id)}/history`);
}
