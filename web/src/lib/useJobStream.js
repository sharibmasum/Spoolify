import { useEffect, useRef, useState } from "react";
import { environmentPath } from "./api.js";

// Base URL for the API. Leave VITE_API_URL unset in dev to go through the
// Vite proxy (see vite.config.js), or set it to e.g. http://localhost:4000
// when the server sends CORS headers.
const API_URL = import.meta.env.VITE_API_URL ?? "";
const POLL_INTERVAL_MS = 4000;
const MAX_POLL_INTERVAL_MS = 15000;

/**
 * Keeps the job list live using GET /api/stream (SSE), falling back to
 * polling GET /api/jobs whenever the stream is unavailable.
 *
 * Handlers (all optional):
 *   onJob(job)        – a job was created or changed (full job object)
 *   onDelete({ id })  – a job was removed
 *   onSnapshot(jobs)  – the full current list (on connect, reconnect and each poll)
 *
 * Returns the current mode: "connecting" | "live" | "polling".
 */
export function useJobStream({ environmentId, onJob, onDelete, onSnapshot }) {
  const [mode, setMode] = useState("connecting");

  // Keep the latest handlers in a ref so the connection is opened once,
  // not torn down every time the parent re-renders.
  const handlers = useRef({ onJob, onDelete, onSnapshot });
  handlers.current = { onJob, onDelete, onSnapshot };

  useEffect(() => {
    const hasEventSource = typeof EventSource !== "undefined";
    let disposed = false;
    let source = null;
    let pollTimer = null;
    let polling = false;
    let pollDelay = POLL_INTERVAL_MS;

    // Returns true if the server answered.
    async function fetchSnapshot() {
      try {
        const res = await fetch(API_URL + environmentPath("/api/jobs", environmentId));
        if (!res.ok) return false;
        const jobs = await res.json();
        if (!disposed && Array.isArray(jobs)) handlers.current.onSnapshot?.(jobs);
        return true;
      } catch {
        // Server unreachable: keep showing what we have and try again later.
        return false;
      }
    }

    async function poll() {
      const ok = await fetchSnapshot();
      if (disposed || !polling) return;

      if (ok) {
        pollDelay = POLL_INTERVAL_MS;
        // The browser stops retrying the stream after an error response
        // (readyState CLOSED). Once the server is answering again, open a
        // fresh stream so we can get back to live updates.
        if (hasEventSource && (!source || source.readyState === EventSource.CLOSED)) {
          openStream();
        }
      } else {
        // Back off while the server is down so we don't flood the console.
        pollDelay = Math.min(pollDelay * 2, MAX_POLL_INTERVAL_MS);
      }
      pollTimer = setTimeout(poll, pollDelay);
    }

    function startPolling() {
      if (polling) return;
      polling = true;
      pollDelay = POLL_INTERVAL_MS;
      setMode("polling");
      poll();
    }

    function stopPolling() {
      polling = false;
      clearTimeout(pollTimer);
      pollTimer = null;
    }

    function openStream() {
      source?.close();
      source = new EventSource(API_URL + environmentPath("/api/stream", environmentId));

      source.onopen = () => {
        if (disposed) return;
        setMode("live");
        stopPolling();
        // The stream doesn't replay missed events, so resync on every (re)connect.
        fetchSnapshot();
      };

      source.onmessage = (event) => {
        if (disposed) return;
        const job = parseJson(event.data);
        if (job?.id) handlers.current.onJob?.(job);
      };

      source.addEventListener("job-deleted", (event) => {
        if (disposed) return;
        const data = parseJson(event.data);
        if (data?.id) handlers.current.onDelete?.(data);
      });

      // On a dropped connection the browser reconnects by itself, so we
      // don't close or reopen the stream here; we just poll until onopen
      // fires again.
      source.onerror = () => {
        if (!disposed) startPolling();
      };
    }

    if (hasEventSource) {
      openStream();
    } else {
      startPolling();
    }

    return () => {
      disposed = true;
      source?.close();
      stopPolling();
    };
  }, [environmentId]);

  return mode;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
