// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, useState } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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

describe("keyboard focus (SPOOL-72)", () => {
  afterEach(() => cleanup());

  function Page() {
    const [open, setOpen] = useState(false);
    return (
      <EnvironmentContext.Provider value={{ environmentId: "env_test", role: "operator" }}>
        <button onClick={() => setOpen(true)}>Row</button>
        {open && <OutputViewer job={baseJob} onJobUpdate={vi.fn()} onClose={() => setOpen(false)} />}
        <button>Behind</button>
      </EnvironmentContext.Provider>
    );
  }

  // StrictMode as in main.jsx, which runs each effect twice in development.
  async function open() {
    getAiStatus.mockResolvedValue({ enabled: true });
    listSpoolFiles.mockResolvedValue([file, { ...file, id: "2", ddName: "JESJCL" }]);
    getSpoolFile.mockResolvedValue({ ...file, content: "text" });
    const user = userEvent.setup();
    render(<StrictMode><Page /></StrictMode>);
    await user.tab();
    await user.keyboard("{Enter}");
    await screen.findByRole("tab", { name: "JESJCL" });
    await screen.findByRole("button", { name: "Suggest a fix" });
    return user;
  }
  const focused = () => document.activeElement.textContent;

  it("Tab and Shift+Tab go around inside the dialog", async () => {
    const user = await open();
    const order = ["Close", "Explain this job", "Suggest a fix", "JESMSGLG", "JESJCL", "text"];
    const seen = [];
    for (let i = 0; i <= order.length; i += 1) {
      seen.push(focused());
      await user.tab();
    }
    expect(seen).toEqual([...order, "Close"]);
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(focused()).toBe("text");
  });

  it("Tab comes back in if focus was lost", async () => {
    const user = await open();
    document.activeElement.blur();
    await user.tab();
    expect(focused()).toBe("Close");
  });

  it.each([
    ["Escape", (user) => user.keyboard("{Escape}")],
    ["Close", (user) => user.click(screen.getByRole("button", { name: "Close" }))],
    ["the backdrop", (user) => user.click(screen.getByRole("dialog").parentElement)],
  ])("closing with %s puts focus back on what opened it", async (_label, close) => {
    const user = await open();
    await user.tab();
    await close(user);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(focused()).toBe("Row");
  });
});
