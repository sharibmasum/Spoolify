import { expect, it, vi } from "vitest";
import { handleError } from "../lib/error-handler.js";

// SPOOL-66. Bad JSON and oversized bodies are checked on both real servers in
// mock-server.test.js; this covers failures those can't produce on purpose.
function run(err, headersSent = false) {
  const res = { headersSent, status: vi.fn(() => res), json: vi.fn() };
  const next = vi.fn();
  handleError(err, {}, res, next);
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
}

it("an unexpected error is logged, and its text is not sent", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const err of [new Error("SELECT failed: secret"), Object.assign(new Error("secret"), { status: 502 })]) {
    expect(run(err)).toMatchObject({ status: 500, body: { error: "Internal server error" } });
    expect(log).toHaveBeenLastCalledWith(err);
  }
});

it("leaves a response that has already started to Express", () => {
  const err = new Error("late");
  const { status, next } = run(err, true);
  expect(status).toBeUndefined();
  expect(next).toHaveBeenCalledWith(err);
});
