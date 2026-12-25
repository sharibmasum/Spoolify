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
