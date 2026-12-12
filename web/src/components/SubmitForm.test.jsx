// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../lib/api.js", () => ({ submitJob: vi.fn() }));

import { submitJob } from "../lib/api.js";
import { EnvironmentContext } from "../lib/environment.js";
import SubmitForm from "./SubmitForm.jsx";

// RA-05 (FR-24, PRD §3): an AI-suggested fix arrives in the submit form the
// same way a History re-run does, and only the person's Submit click runs it.
const suggested = "//PAYROLL JOB (ACCT)\n//IN DD DSN=PAY.INPUT,DISP=OLD\n";
const note = "Loaded an AI-suggested fix for PAYROLL (JOB00042). It is AI-generated: review every line, then Submit only if it's right.";

describe("SubmitForm with suggested JCL", () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.resetAllMocks();
    // jsdom has no layout. CodeMirror measures text ranges when the editor
    // redraws its selection, and only logs the error, but stub it to keep
    // the output clean.
    Range.prototype.getClientRects ??= () => [];
    Range.prototype.getBoundingClientRect ??= () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  });

  it("shows the JCL and the note in the editor, and submits nothing until Submit is clicked", async () => {
    submitJob.mockResolvedValue({ id: "PAYROLL-JOB00043", jobId: "JOB00043", name: "PAYROLL" });
    const onSubmitted = vi.fn();
    const { container } = render(
      <EnvironmentContext.Provider value={{ environmentId: "env_test", role: "operator" }}>
        <SubmitForm initialJcl={suggested} initialNote={note} onSubmitted={onSubmitted} />
      </EnvironmentContext.Provider>
    );

    expect(screen.getByRole("status").textContent).toBe(note);
    expect(container.querySelector(".cm-content").textContent).toContain("DISP=OLD");
    expect(submitJob).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(submitJob).toHaveBeenCalledTimes(1));
    expect(submitJob).toHaveBeenCalledWith(suggested, "env_test");
    await waitFor(() => expect(onSubmitted).toHaveBeenCalled());
  });
});
