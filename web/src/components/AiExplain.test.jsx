// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../lib/api.js", () => ({
  cancelJob: vi.fn(),
  explainJob: vi.fn(),
  getAiStatus: vi.fn(),
  submitJob: vi.fn(),
  suggestFix: vi.fn(),
}));

import { cancelJob, explainJob, getAiStatus, submitJob, suggestFix } from "../lib/api.js";
import { EnvironmentContext } from "../lib/environment.js";
import AiExplain from "./AiExplain.jsx";

// RA-04 (FR-23, NFR-04) and RA-05 (FR-24): the AI assist panel in OutputViewer.
const job = { id: "PAYROLL-JOB00042", jobId: "JOB00042", name: "PAYROLL", status: "OUTPUT", returnCode: "ABEND S0C7" };

// The panel as it sits in the dashboard: inside the selected environment, with
// the user's role in that environment's organization.
function renderPanel({ role = "operator", ...props } = {}) {
  return render(
    <EnvironmentContext.Provider value={{ environmentId: "env_test", role }}>
      <AiExplain job={job} {...props} />
    </EnvironmentContext.Provider>
  );
}

describe("AiExplain", () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.resetAllMocks();
    getAiStatus.mockResolvedValue({ enabled: true, provider: "mock", model: "mock" });
  });

  it("shows nothing when AI assist is off", async () => {
    getAiStatus.mockResolvedValue({ enabled: false });
    const { container } = renderPanel();
    await vi.waitFor(() => expect(getAiStatus).toHaveBeenCalledWith("env_test")); // whose organization decides (SPOOL-77)
    expect(container.textContent).toBe("");
  });

  it("shows nothing to a viewer, who can't explain jobs (SPOOL-55)", async () => {
    const { container } = renderPanel({ role: "viewer" });
    await vi.waitFor(() => expect(getAiStatus).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("shows a loading state, then the answer marked as AI-generated", async () => {
    let finish;
    explainJob.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Explain this job" }));
    expect(screen.getByRole("button", { name: "Explaining…" }).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toMatch(/Asking the AI model/);
    expect(explainJob).toHaveBeenCalledWith(job.id, "env_test");

    finish({
      jobId: job.id,
      summary: "STEP1 abended with S0C7, shown by IEF450I.",
      suggestedJcl: null,
      model: "anthropic/test-model",
      generatedAt: "2026-12-04T15:00:00.000Z",
    });
    expect(await screen.findByText("AI-generated")).not.toBeNull();
    expect(screen.getByText("STEP1 abended with S0C7, shown by IEF450I.")).not.toBeNull();
    expect(screen.getByText(/anthropic\/test-model/)).not.toBeNull();
  });

  it("says 'No AI suggestion available.' when the model gives no answer, never a blank", async () => {
    explainJob.mockRejectedValue(Object.assign(new Error("No AI suggestion available."), { status: 503 }));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Explain this job" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No AI suggestion available.");
    expect(screen.queryByText("AI-generated")).toBeNull();
    expect(screen.getByRole("button", { name: "Explain this job" }).disabled).toBe(false);
  });

  it("shows the server's reason for other errors, such as a 403", async () => {
    explainJob.mockRejectedValue(Object.assign(new Error("This needs the operator role"), { status: 403 }));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Explain this job" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This needs the operator role");
  });

  describe("Suggest a fix (RA-05)", () => {
    const fix = {
      jobId: job.id,
      summary: "IEF212I shows the dataset wasn't found.",
      suggestedJcl: "//PAYROLL JOB (ACCT)\n//IN DD DSN=PAY.INPUT,DISP=OLD\n",
      model: "anthropic/test-model",
      generatedAt: "2026-12-05T15:00:00.000Z",
    };

    it("shows the suggested JCL as not submitted, and opens it in the editor only on a click", async () => {
      suggestFix.mockResolvedValue(fix);
      const onOpenJcl = vi.fn();
      renderPanel({ onOpenJcl });

      fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
      expect(await screen.findByText("Suggested JCL (not submitted)")).not.toBeNull();
      expect(screen.getByText("AI-generated")).not.toBeNull();
      expect(screen.getByText(/DISP=OLD/)).not.toBeNull();
      expect(onOpenJcl).not.toHaveBeenCalled();
      expect(suggestFix).toHaveBeenCalledWith(job.id, "env_test");

      fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
      expect(onOpenJcl).toHaveBeenCalledWith(fix.suggestedJcl, job);
      // Opening only loads the editor. Nothing is submitted or canceled from here.
      expect(submitJob).not.toHaveBeenCalled();
      expect(cancelJob).not.toHaveBeenCalled();
    });

    it("dismissing clears the panel and opens nothing", async () => {
      suggestFix.mockResolvedValue(fix);
      const onOpenJcl = vi.fn();
      renderPanel({ onOpenJcl });

      fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText("AI-generated")).toBeNull();
      expect(screen.getByRole("button", { name: "Suggest a fix" })).not.toBeNull();
      expect(onOpenJcl).not.toHaveBeenCalled();
      expect(submitJob).not.toHaveBeenCalled();
    });

    it("offers no 'Open in editor' when there is no fix, or no editor on this page", async () => {
      suggestFix.mockResolvedValue({ ...fix, suggestedJcl: null, summary: "The output doesn't show the cause." });
      renderPanel({ onOpenJcl: vi.fn() });
      fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
      expect(await screen.findByText("The output doesn't show the cause.")).not.toBeNull();
      expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
      cleanup();

      suggestFix.mockResolvedValue(fix);
      renderPanel();
      fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
      expect(await screen.findByText(/DISP=OLD/)).not.toBeNull();
      expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
    });

    it("says 'No AI suggestion available.' on a 503, and shows a 409's reason", async () => {
      suggestFix.mockRejectedValueOnce(Object.assign(new Error("No AI suggestion available."), { status: 503 }));
      renderPanel({ onOpenJcl: vi.fn() });
      fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
      expect((await screen.findByRole("alert")).textContent).toBe("No AI suggestion available.");

      suggestFix.mockRejectedValueOnce(
        Object.assign(new Error("Spoolify doesn't have the JCL this job was submitted with, so it can't suggest a fix."), { status: 409 })
      );
      fireEvent.click(screen.getByRole("button", { name: "Suggest a fix" }));
      expect((await screen.findByText(/doesn't have the JCL/)).getAttribute("role")).toBe("alert");
    });
  });
});
