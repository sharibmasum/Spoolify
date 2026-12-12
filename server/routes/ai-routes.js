import express from "express";
import { explainJob, suggestFix } from "../lib/explain.js";
import { LlmUnavailableError } from "../lib/llm.js";

// AI assist routes (RA-03, RA-04, RA-05; FR-23/24; docs/ai-assist.md). Mounted
// by both servers, each with its own llm from lib/llm.js (the mock server's
// uses the built-in mock provider unless LLM_API_KEY is set) and its own:
//   write    – the access check for job writes (operator+ on the real server)
//   loadJob  – (req) => { job, files: [{ ddName, content }], jcl } for
//              req.params.id in req.environment. jcl is the JCL the job was
//              submitted with, or null if Spoolify didn't submit it. Rejects
//              with an error carrying the HTTP status to send (404 for an
//              unknown job).
//
// Nothing here submits, cancels or changes a job (PRD §3, §15). A suggested
// fix is only returned; a person opens it in the editor and decides.

export function createAiRouter(llm, { write, loadJob }) {
  const router = express.Router();

  // Whether to offer AI assist, and which model answers. Never the API key (NFR-06).
  router.get("/api/ai/status", (req, res) => {
    res.json(llm.status());
  });

  // Loads a finished job and answers with run({ job, files, jcl }). Every AI
  // failure becomes 503 "No AI suggestion available." (NFR-04).
  const aiAction = (label, run) => async (req, res) => {
    try {
      const loaded = await loadJob(req);
      if (loaded.job.status !== "OUTPUT") {
        return res.status(409).json({ error: "The job hasn't finished yet, so there is nothing to look at." });
      }
      const result = await run(loaded);
      if (result.error) return res.status(result.status).json({ error: result.error });
      res.json(result);
    } catch (err) {
      if (err instanceof LlmUnavailableError) return res.status(503).json({ error: err.message });
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error(`${label} failed: ${err.message}`);
      res.status(500).json({ error: "Internal server error" });
    }
  };

  // "Explain this job" (FR-23): a plain-language explanation of how a finished
  // job ended, grounded in its own spool output. Ephemeral: nothing is stored.
  router.post(
    "/api/jobs/:id/explain",
    write,
    aiAction("Explain", ({ job, files }) => explainJob(llm, job, files))
  );

  // "Suggest a fix" (FR-24): the explanation plus corrected JCL to review.
  // Ephemeral, and never applied or submitted.
  router.post(
    "/api/jobs/:id/suggest-fix",
    write,
    aiAction("Suggest a fix", ({ job, files, jcl }) => {
      if (!jcl) {
        return {
          status: 409,
          error: "Spoolify doesn't have the JCL this job was submitted with, so it can't suggest a fix.",
        };
      }
      return suggestFix(llm, job, files, jcl);
    })
  );

  return router;
}
