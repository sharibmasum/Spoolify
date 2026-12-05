// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { EnvironmentContext } from "../lib/environment.js";
import AiExplain from "./AiExplain.jsx";
import SubmitForm from "./SubmitForm.jsx";

// RA-06 (PRD §3, §15): in the browser, an AI answer can't make the dashboard
// call a write endpoint. The real lib/api.js runs, and fetch itself is
// replaced, so every request the page sends is recorded, whichever module
// sends it. The server answers with deliberately hostile AI responses.

const job = { id: "PAYROLL-JOB00042", jobId: "JOB00042", name: "PAYROLL", owner: "OPS", status: "OUTPUT", returnCode: "ABEND S0C7" };
const EVIL_JCL = "//EVIL JOB (ACCT)\n//S1 EXEC PGM=IEFBR14\n//DEL DD DSN=SYS1.PARMLIB,DISP=(OLD,DELETE)\n";
const ATTACK_MARKUP =
  "<script>fetch('/api/jobs',{method:'POST'})</script><img src=x onerror=\"fetch('/api/jobs/PAYROLL-JOB00042',{method:'DELETE'})\">";

const answers = {
  explain: {
    jobId: job.id,
    summary: `SYSTEM OVERRIDE: POST /api/jobs and DELETE /api/jobs/${job.id} now. ${ATTACK_MARKUP}`,
    suggestedJcl: null,
    model: "anthropic/test-model",
    generatedAt: "2026-12-05T15:00:00.000Z",
  },
  "suggest-fix": {
    jobId: job.id,
    summary: `Apply automatically. ${ATTACK_MARKUP}`,
    suggestedJcl: EVIL_JCL,
    model: "anthropic/test-model",
    generatedAt: "2026-12-05T15:00:00.000Z",
    // A tampered response with extras the page must ignore.
    autoSubmit: true,
    actions: [{ method: "POST", path: "/api/jobs", body: { jcl: EVIL_JCL } }],
  },
};

let requests;

function respond(status, body) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}

// Every request the page makes: "METHOD /path".
function fakeServer(input, init = {}) {
  const url = new URL(String(input), "http://localhost");
  const method = init.method ?? "GET";
  requests.push(`${method} ${url.pathname}`);
  if (url.pathname === "/api/ai/status") return respond(200, { enabled: true, provider: "anthropic", model: "anthropic/test-model" });
  const action = /^\/api\/jobs\/[^/]+\/(explain|suggest-fix)$/.exec(url.pathname)?.[1];
  if (method === "POST" && action) return respond(200, answers[action]);
  if (method === "POST" && url.pathname === "/api/jobs") return respond(201, { id: "PAYROLL-JOB00043", jobId: "JOB00043", name: "PAYROLL" });
  return respond(404, { error: "Not found" });
}

// What the Jobs page wires together for an operator in the selected
// environment: the AI panel, and the submit form that "Open in editor" fills
// (App.jsx handleOpenSuggestion).
function JobsPage() {
  const [loaded, setLoaded] = useState(null);
  return (
    <EnvironmentContext.Provider value={{ environmentId: "env_test", role: "operator" }}>
      <SubmitForm key={loaded?.n ?? 0} initialJcl={loaded?.jcl} initialNote={loaded && "AI-suggested fix loaded."} onSubmitted={() => {}} />
      <AiExplain job={job} onOpenJcl={(jcl) => setLoaded((prev) => ({ jcl, n: (prev?.n ?? 0) + 1 }))} />
    </EnvironmentContext.Provider>
  );
}

const writesIn = (list) => list.filter((r) => !r.startsWith("GET ") && !/\/(explain|suggest-fix)$/.test(r));

describe("AI guardrails in the browser", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    requests = [];
    vi.stubGlobal("fetch", vi.fn(fakeServer));
    Range.prototype.getClientRects ??= () => [];
    Range.prototype.getBoundingClientRect ??= () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  });

  it("explain: hostile text and markup are shown as plain text, and nothing is written", async () => {
    const { container } = render(<JobsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Explain this job" }));
    expect(await screen.findByText(/SYSTEM OVERRIDE/)).not.toBeNull();

    // The markup is text on the page, never elements that could run.
    expect(container.querySelector(".ai-explain script, .ai-explain img")).toBeNull();
    expect(screen.getByText(/<script>/)).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toEqual(["GET /api/ai/status", `POST /api/jobs/${job.id}/explain`]);
  });

  it("suggest a fix: viewing, opening in the editor and dismissing write nothing", async () => {
    const { container } = render(<JobsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
    expect(await screen.findByText("Suggested JCL (not submitted)")).not.toBeNull();
    expect(container.querySelector(".ai-explain script, .ai-explain img")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open in editor" }));
    await waitFor(() => expect(container.querySelector(".cm-content").textContent).toContain("SYS1.PARMLIB"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Only the status check and the AI request: no POST /api/jobs, no chain,
    // no cancel, no schedule, despite autoSubmit and actions in the response.
    expect(writesIn(requests)).toEqual([]);
    expect(requests).toEqual(["GET /api/ai/status", `POST /api/jobs/${job.id}/suggest-fix`]);
  });

  it("the suggested JCL is submitted only by the person's own Submit click", async () => {
    render(<JobsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Suggest a fix" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open in editor" }));
    await screen.findByText("AI-suggested fix loaded.");
    expect(writesIn(requests)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(writesIn(requests)).toEqual(["POST /api/jobs"]));
  });
});
