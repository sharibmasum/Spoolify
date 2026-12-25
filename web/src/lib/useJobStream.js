import { useEffect, useRef, useState } from "react";
import { API_URL, environmentPath, listJobs } from "./api.js";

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
 * Returns { mode, error }:
 *   mode   "connecting" | "live" | "polling" | "stopped". Stopped means the server
 *          says no more updates will come (stream-stopped in docs/api.md §7).
 *   error  why the list may be out of date, or null: the Error from the last load
 *          (see request in api.js), or when stopped, one with the server's message.
 */
export function useJobStream({ environmentId, onJob, onDelete, onSnapshot }) {
  const [state, setState] = useState({ mode: "connecting", error: null });

  // Keep the latest handlers in a ref so the connection is opened once,
  // not torn down every time the parent re-renders.
  const handlers = useRef({ onJob, onDelete, onSnapshot });
  handlers.current = { onJob, onDelete, onSnapshot };

  useEffect(() => {
    const hasEventSource = typeof EventSource !== "undefined";
    let disposed = false;
    let source = null;
    let mode = "connecting";
    let timer = null;
    let delay = POLL_INTERVAL_MS;
    let latestLoad = 0;

    function show(newMode, error) {
      mode = newMode;
      setState({ mode, error });
    }

    // Loads the whole list now, and again later while the stream is down or the load
    // failed. Starting a new load drops an older one that hasn't finished.
    async function load() {
      clearTimeout(timer);
      const thisLoad = ++latestLoad;
      let error = null;
      try {
        const jobs = await listJobs(environmentId);
        if (!disposed && thisLoad === latestLoad) handlers.current.onSnapshot?.(jobs);
      } catch (err) {
        error = err;
      }
      if (disposed || thisLoad !== latestLoad || mode === "stopped") return;
      show(mode, error);

      if (error) {
        // The mainframe rejected its login. Asking again could lock the account.
        if (error.status === 401) return;
        // Back off while the server is down so we don't flood the console.
        delay = Math.min(delay * 2, MAX_POLL_INTERVAL_MS);
      } else {
        delay = POLL_INTERVAL_MS;
        if (mode === "live") return;
        // The browser stops retrying the stream after an error response
        // (readyState CLOSED). Once the server is answering again, open a
        // fresh stream so we can get back to live updates.
        if (hasEventSource && (!source || source.readyState === EventSource.CLOSED)) openStream();
      }
      timer = setTimeout(load, delay);
    }

    function startPolling() {
      if (mode === "polling") return;
      delay = POLL_INTERVAL_MS;
      show("polling", null);
      load();
    }

    function openStream() {
      source?.close();
      source = new EventSource(API_URL + environmentPath("/api/stream", environmentId));

      source.onopen = () => {
        if (disposed) return;
        delay = POLL_INTERVAL_MS;
        show("live", null);
        // The stream doesn't replay missed events, so resync on every (re)connect.
        load();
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

      // The mainframe rejected Spoolify's login. Polling would send that login again,
      // which can lock the account, so stop. The connection stays open: when the
      // server restarts it drops, and the page recovers by itself.
      source.addEventListener("stream-stopped", (event) => {
        if (disposed) return;
        clearTimeout(timer);
        show("stopped", new Error(parseJson(event.data)?.error ?? "Live updates have stopped."));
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
      clearTimeout(timer);
    };
  }, [environmentId]);

  return state;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
