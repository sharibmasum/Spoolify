// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localDayRange } from "../lib/localDay.js";
import { job, startFakeServer } from "../test/fakeServer.js";

const HOUR = 60 * 60 * 1000;
const originalZone = process.env.TZ;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

const entry = (historyId, name, number, submittedAt) => ({
  ...job(name, number),
  historyId,
  submittedAt,
  finishedAt: submittedAt,
  chainId: null,
  chainStep: null,
  archivedAt: null,
});

// Imported after TZ is set, because the page makes its date formats when it loads.
async function openHistory() {
  const { default: History } = await import("./History.jsx");
  // resetModules gives History its own copy of the context.
  const { EnvironmentContext: Context } = await import("../lib/environment.js");
  render(
    <Context.Provider value={{ environmentId: "env_default", role: "operator" }}>
      <History onRerun={vi.fn()} />
    </Context.Provider>
  );
}

describe("the date filter follows the browser's days (SPOOL-62)", () => {
  it("in Toronto, finds a 9:30 PM job under the date the table shows", async () => {
    process.env.TZ = "America/Toronto";
    const rows = [entry(1, "EVENING", 16, "2026-12-04T02:30:00.000Z")];
    const server = startFakeServer();
    server.routes["GET /api/history"] = () => {
      const { searchParams } = server.requests.at(-1);
      const [from, to] = ["from", "to"].map((key) => searchParams.get(key));
      return { status: 200, body: rows.filter((row) => (!from || row.submittedAt >= from) && (!to || row.submittedAt <= to)) };
    };
    await openHistory();
    const row = () => screen.queryByRole("button", { name: /^View output for EVENING/ });
    await waitFor(() => expect(row()).not.toBeNull());
    expect(row().textContent).toMatch(/Dec 3, 2026/);

    const pick = async (day) => {
      for (const label of ["From", "To"]) {
        await act(async () => fireEvent.change(screen.getByLabelText(label), { target: { value: day } }));
      }
    };
    await pick("2026-12-04");
    await waitFor(() => expect(row()).toBeNull());
    await pick("2026-12-03");
    await waitFor(() => expect(row()).not.toBeNull());

    await act(async () => fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-05" } }));
    expect(screen.getByText(/From date is after the To date/)).toBeTruthy();
  });

  it.each([
    ["UTC", "2026-12-03", "2026-12-03T00:00:00.000Z", 24],
    ["America/Toronto", "2026-12-03", "2026-12-03T05:00:00.000Z", 24],
    ["Asia/Kolkata", "2026-12-03", "2026-12-02T18:30:00.000Z", 24],
    ["Pacific/Auckland", "2026-12-31", "2026-12-30T11:00:00.000Z", 24],
    ["America/Toronto", "2026-03-08", "2026-03-08T05:00:00.000Z", 23], // clocks go forward
    ["America/Toronto", "2026-11-01", "2026-11-01T04:00:00.000Z", 25], // and back
  ])("%s %s starts at %s and lasts %i hours", (zone, day, start, hours) => {
    process.env.TZ = zone;
    const range = localDayRange(day, day);
    expect(range.from).toBe(start);
    expect(Date.parse(range.to) + 1 - Date.parse(range.from)).toBe(hours * HOUR);
  });

  it("leaves an empty date out, and passes on one it can't read", () => {
    expect(localDayRange("", "")).toEqual({ from: "", to: "" });
    expect(localDayRange("202666-12-03", "")).toEqual({ from: "202666-12-03", to: "" });
  });
});
