// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

vi.mock("../lib/api.js", () => ({
  cancelJob: vi.fn(),
  explainJob: vi.fn(),
  getAiStatus: vi.fn(),
  getJob: vi.fn(),
  getSpoolFile: vi.fn(),
  listSpoolFiles: vi.fn(),
}));

import { getAiStatus, getSpoolFile, listSpoolFiles } from "../lib/api.js";
import OutputViewer from "./OutputViewer.jsx";
import { EnvironmentContext } from "../lib/environment.js";

const file = { id: "1", ddName: "JESMSGLG", stepName: "JES2", procStep: null };
const baseJob = {
  id: "HELLO-JOB00001",
  jobId: "JOB00001",
  name: "HELLO",
  owner: "TESTER",
  status: "OUTPUT",
  returnCode: "CC 0000",
};

describe("OutputViewer", () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    vi.resetAllMocks();
    // AI assist is covered in AiExplain.test.jsx.
    getAiStatus.mockResolvedValue({ enabled: false });
  });

  it.each([
    ["normal spool output", baseJob, "$HASP395 HELLO ENDED - CC 0000"],
    ["failed-job diagnostics", { ...baseJob, returnCode: "JCL ERROR" }, "IEFC452I JOB NOT RUN - JCL ERROR"],
  ])("renders %s", async (_label, job, content) => {
    listSpoolFiles.mockResolvedValue([file]);
    getSpoolFile.mockResolvedValue({ ...file, content });

    const { container } = render(
      <EnvironmentContext.Provider value={{ environmentId: "env_test", role: "operator" }}>
        <OutputViewer job={job} onJobUpdate={vi.fn()} onClose={vi.fn()} />
      </EnvironmentContext.Provider>
    );

    expect(await screen.findByRole("tab", { name: "JESMSGLG" })).not.toBeNull();
    await waitFor(() => expect(container.querySelector("[role=tabpanel]").textContent).toContain(content));
    expect(listSpoolFiles).toHaveBeenCalledWith(job.id, "env_test");
    expect(getSpoolFile).toHaveBeenCalledWith(job.id, file.id, "env_test");
  });
});
