// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EnvironmentContext } from "../lib/environment.js";
import { startFakeServer } from "../test/fakeServer.js";
import Scheduler from "./Scheduler.jsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("a form error goes away with the mode it was about (SPOOL-75)", async () => {
  startFakeServer({
    "GET /api/schedules": [],
    "POST /api/schedules": () => ({ status: 400, body: { error: "Invalid cron expression: 99 * * * *" } }),
  });
  render(
    <EnvironmentContext.Provider value={{ environmentId: "env_default", role: "operator" }}>
      <Scheduler />
    </EnvironmentContext.Provider>
  );
  const choose = (label) => fireEvent.click(screen.getByRole("radio", { name: label }));
  const create = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Create schedule" })));
  const error = () => screen.queryByRole("alert")?.textContent ?? null;

  choose("Repeat on a schedule");
  fireEvent.change(screen.getByLabelText(/^Cron expression/), { target: { value: "99 * * * *" } });
  await create();
  expect(error()).toBe("Invalid cron expression: 99 * * * *");
  choose("Run once at");
  expect(error()).toBeNull();

  fireEvent.change(screen.getByLabelText(/^Run at/), { target: { value: "" } });
  await create();
  expect(error()).toBe("Pick the date and time to run the job.");
  choose("Repeat on a schedule");
  expect(error()).toBeNull();
});
