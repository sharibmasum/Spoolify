import { vi } from "vitest";

// jsdom has no text layout, which the JCL editor measures on a timer.
Range.prototype.getClientRects ??= () => [];

// A stand-in for the API and its live stream, for tests that render the whole App.
// server.routes maps "METHOD /path" (no query) to a body, or to a function of the
// request returning { status, body } or throwing for a network failure.
export function startFakeServer(routes = {}) {
  const server = {
    routes: {
      "GET /api/me": { username: "OPER", orgId: "org_default", role: "operator" },
      "GET /api/orgs": [{ id: "org_default", name: "Default", role: "operator" }],
      "GET /api/orgs/org_default/environments": [{ id: "env_default", name: "default" }],
      "GET /api/ai/status": { enabled: false },
      "GET /api/jobs": [],
      ...routes,
    },
    requests: [],
    streams: [],
    // The connection the page is using now.
    get stream() {
      return server.streams.at(-1);
    },
  };

  vi.stubGlobal("fetch", async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url, "http://spoolify.test");
    const key = `${options.method ?? "GET"} ${pathname}`;
    server.requests.push({ key, searchParams, body: options.body });
    const route = server.routes[key];
    if (route === undefined) throw new Error(`The fake server has no route for ${key}`);
    const { status, body } = typeof route === "function" ? await route() : { status: 200, body: route };
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  });

  vi.stubGlobal(
    "EventSource",
    class FakeEventSource extends EventTarget {
      static CLOSED = 2;
      readyState = 0;
      constructor(url) {
        super();
        this.url = url;
        server.streams.push(this);
      }
      open() {
        this.readyState = 1;
        this.onopen?.();
      }
      // A status update, or a named event such as stream-stopped.
      send(data, type) {
        const event = new MessageEvent(type ?? "message", { data: JSON.stringify(data) });
        if (type) this.dispatchEvent(event);
        else this.onmessage?.(event);
      }
      // closed: the server answered with an error, so the browser won't reconnect.
      fail({ closed = false } = {}) {
        this.readyState = closed ? 2 : 0;
        this.onerror?.();
      }
      close() {
        this.readyState = 2;
      }
    }
  );
  return server;
}

export const job = (name, number, status = "OUTPUT", returnCode = status === "OUTPUT" ? "CC 0000" : null) => {
  const jobId = `JOB${String(number).padStart(5, "0")}`;
  return { id: `${name}-${jobId}`, jobId, name, owner: "OPER", status, returnCode, environmentId: "env_default" };
};
