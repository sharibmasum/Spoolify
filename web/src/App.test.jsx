// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";
import { job, startFakeServer } from "./test/fakeServer.js";

// The whole app against a fake API and live stream (test/fakeServer.js).

let server;

beforeEach(() => {
  server = startFakeServer();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Renders the app and connects its live stream.
async function openJobs() {
  render(<App />);
  await waitFor(() => expect(server.stream).toBeDefined());
  await act(async () => server.stream.open());
}

const listed = () => screen.queryAllByRole("button", { name: /^View output for/ }).map((row) => row.getAttribute("aria-label").match(/\((.+)\)/)[1]);

describe("the job list's order (SPOOL-71)", () => {
  it("is newest first after a load in any order, after live updates and after a reload", async () => {
    server.routes["GET /api/jobs"] = [job("OLD", 1), job("MID", 9, "ACTIVE"), job("NEW", 14)];
    await openJobs();
    await waitFor(() => expect(listed()).toEqual(["JOB00014", "JOB00009", "JOB00001"]));

    await act(async () => server.stream.send(job("LIVE", 15, "INPUT")));
    expect(listed()).toEqual(["JOB00015", "JOB00014", "JOB00009", "JOB00001"]);
    // An update to a job that wasn't listed doesn't jump above newer ones.
    await act(async () => server.stream.send(job("LATE", 10)));
    await act(async () => server.stream.send(job("MID", 9)));
    expect(listed()).toEqual(["JOB00015", "JOB00014", "JOB00010", "JOB00009", "JOB00001"]);

    server.routes["GET /api/jobs"] = [job("OLD", 1), job("LIVE", 15)];
    await act(async () => server.stream.open());
    await waitFor(() => expect(listed()).toEqual(["JOB00015", "JOB00001"]));
  });
});

describe("telling the user when the list may be out of date (FR-15)", () => {
  const STOPPED = "Mainframe login failed. Live updates are stopped until the server restarts.";
  const unreachable = () => {
    throw new TypeError("Failed to fetch");
  };
  const failing = (status, error) => () => ({ status, body: { error } });
  const notice = () => screen.queryByRole("alert")?.textContent ?? null;
  const listRequests = () => server.requests.filter(({ key }) => key === "GET /api/jobs").length;
  const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.routes["GET /api/jobs"] = [job("PAYROLL", 1, "ACTIVE")];
  });

  it("SPOOL-61: shows the server's message when it stops live updates, and doesn't poll", async () => {
    await openJobs();
    await waitFor(() => expect(listed()).toEqual(["JOB00001"]));
    expect(notice()).toBeNull();

    await act(async () => server.stream.send({ error: STOPPED }, "stream-stopped"));
    expect(notice()).toBe(`${STOPPED} The jobs below may be out of date.`);
    expect(listed()).toEqual(["JOB00001"]);
    // Each list request would send the rejected mainframe password again.
    const before = listRequests();
    await advance(60000);
    expect(listRequests()).toBe(before);

    // The server restarted with a working login.
    await act(async () => server.stream.fail());
    await act(async () => server.stream.open());
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("SPOOL-61: a load that finishes after the stop doesn't hide the message", async () => {
    let answer;
    server.routes["GET /api/jobs"] = () => new Promise((resolve) => (answer = resolve));
    await openJobs();
    await act(async () => server.stream.send({ error: STOPPED }, "stream-stopped"));
    await act(async () => answer({ status: 200, body: [job("PAYROLL", 1, "ACTIVE")] }));
    expect(listed()).toEqual(["JOB00001"]);
    expect(notice()).toContain(STOPPED);
  });

  it("SPOOL-63: warns above the list while the server is down, until the stream is back", async () => {
    await openJobs();
    await waitFor(() => expect(listed()).toEqual(["JOB00001"]));

    server.routes["GET /api/jobs"] = unreachable;
    await act(async () => server.stream.fail());
    await waitFor(() => expect(notice()).toBe("Can't reach the server. Retrying… The jobs below may be out of date."));
    expect(listed()).toEqual(["JOB00001"]);

    server.routes["GET /api/jobs"] = [job("PAYROLL", 1, "OUTPUT")];
    await act(async () => server.stream.open());
    await waitFor(() => expect(screen.getByText(/CC 0000/)).toBeTruthy());
    expect(notice()).toBeNull();
  });

  it("SPOOL-63: a dropped stream while polling still works is not called unreachable", async () => {
    await openJobs();
    await act(async () => server.stream.fail());
    server.routes["GET /api/jobs"] = [job("PAYROLL", 1, "OUTPUT")];
    await advance(5000);
    expect(screen.getByText(/CC 0000/)).toBeTruthy();
    expect(notice()).toBeNull();
  });

  it.each([
    [400, "environmentId is required: your organization has more than one environment"],
    [409, "Your organization has no environment yet."],
    [500, "environment env_default is not registered"],
  ])("SPOOL-64: shows the API's own message for a %i, keeps trying, and recovers", async (status, error) => {
    server.routes["GET /api/jobs"] = failing(status, error);
    render(<App />);
    await waitFor(() => expect(server.stream).toBeDefined());
    // The stream gets the same error answer, which the browser doesn't retry.
    await act(async () => server.stream.fail({ closed: true }));
    await waitFor(() => expect(notice()).toBe(`Couldn't load jobs: ${error}`));

    server.routes["GET /api/jobs"] = [job("PAYROLL", 1)];
    await advance(10000);
    expect(listed()).toEqual(["JOB00001"]);
    expect(notice()).toBeNull();
    expect(server.streams).toHaveLength(2);
  });

  it("SPOOL-64: shows and retries a failed load even while the stream is open", async () => {
    server.routes["GET /api/jobs"] = failing(502, "Mainframe is unreachable");
    await openJobs();
    await waitFor(() => expect(notice()).toBe("Couldn't load jobs: Mainframe is unreachable"));
    server.routes["GET /api/jobs"] = [job("PAYROLL", 1)];
    await advance(10000);
    expect(listed()).toEqual(["JOB00001"]);
    const before = listRequests();
    await advance(60000);
    expect(listRequests()).toBe(before);
  });

  it.each([
    ["no answer at all", unreachable],
    ["a proxy's empty 500", () => ({ status: 500, body: null })],
  ])("SPOOL-64: still says it can't reach the server for %s", async (_, route) => {
    server.routes["GET /api/jobs"] = route;
    render(<App />);
    await waitFor(() => expect(server.stream).toBeDefined());
    await act(async () => server.stream.fail());
    await waitFor(() => expect(notice()).toBe("Can't reach the server. Retrying…"));
  });

  it("SPOOL-64: a rejected mainframe login is shown once and not retried", async () => {
    server.routes["GET /api/jobs"] = failing(401, "Mainframe authentication failed");
    await openJobs();
    await waitFor(() => expect(notice()).toBe("Couldn't load jobs: Mainframe authentication failed"));
    const before = listRequests();
    await advance(60000);
    expect(listRequests()).toBe(before);
  });
});
