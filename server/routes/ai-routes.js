import express from "express";
import { explainJob } from "../lib/explain.js";
import { LlmUnavailableError } from "../lib/llm.js";

// AI assist routes (RA-03, RA-04; FR-23/24; docs/ai-assist.md). Mounted by
// both servers, each with its own llm from lib/llm.js (the mock server's uses
// the built-in mock provider unless LLM_API_KEY is set) and its own:
//   write    – the access check for job writes (operator+ on the real server)
//   loadJob  – (req) => { job, files: [{ ddName, content }] } for req.params.id
//              in req.environment, rejecting with an error carrying the HTTP
//              status to send (404 for an unknown job)
//
// Nothing here submits, cancels or changes a job (PRD §3, §15).

export function createAiRouter(llm, { write, loadJob }) {
  const router = express.Router();

  // Whether to offer AI assist, and which model answers. Never the API key (NFR-06).
  router.get("/api/ai/status", (req, res) => {
    res.json(llm.status());
  });

  // "Explain this job" (FR-23): a plain-language explanation of how a finished
  // job ended, grounded in its own spool output. Ephemeral: nothing is stored.
  router.post("/api/jobs/:id/explain", write, async (req, res) => {
    try {
      const { job, files } = await loadJob(req);
      if (job.status !== "OUTPUT") {
        return res.status(409).json({ error: "The job hasn't finished yet, so there is nothing to explain." });
      }
      res.json(await explainJob(llm, job, files));
    } catch (err) {
      if (err instanceof LlmUnavailableError) return res.status(503).json({ error: err.message });
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error(`Explain failed: ${err.message}`);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  return router;
}
