import express from "express";

// AI assist routes (RA-03, FR-23/24; docs/ai-assist.md). Mounted by both
// servers, each with its own llm from lib/llm.js (the mock server's uses the
// built-in mock provider unless LLM_API_KEY is set). "Explain this job" and
// "Suggest a fix" (RA-04, RA-05) are added here.
//
// GET /api/ai/status tells the dashboard whether to offer AI assist, and which
// model answers. It never includes the API key (NFR-06).

export function createAiRouter(llm) {
  const router = express.Router();

  router.get("/api/ai/status", (req, res) => {
    res.json(llm.status());
  });

  return router;
}
