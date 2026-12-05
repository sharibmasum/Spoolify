// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../lib/api.js", () => ({
  explainJob: vi.fn(),
  getAiStatus: vi.fn(),
}));

import { explainJob, getAiStatus } from "../lib/api.js";
import { EnvironmentContext } from "../lib/environment.js";
import AiExplain from "./AiExplain.jsx";

// RA-04 (FR-23, NFR-04): the "Explain this job" panel in OutputViewer.
const job = { id: "PAYROLL-JOB00042", jobId: "JOB00042", name: "PAYROLL", status: "OUTPUT", returnCode: "ABEND S0C7" };

// The panel as it sits in the dashboard: inside the selected environment, with
// the user's role in that environment's organization.
function renderPanel(role = "operator") {
  return render(
    <EnvironmentContext.Provider value={{ environmentId: "env_test", role }}>
      <AiExplain job={job} />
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
    await vi.waitFor(() => expect(getAiStatus).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("shows nothing to a viewer, who can't explain jobs (SPOOL-55)", async () => {
    const { container } = renderPanel("viewer");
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
});
