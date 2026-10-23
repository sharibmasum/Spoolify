import "dotenv/config";
import express from "express";
import cors from "cors";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;

// Placeholder for the week 1 task: wire this up to a real job submission
// (by hand with the Zowe CLI first, then through the Zowe Node SDK).
app.post("/api/jobs", (req, res) => {
  res.json({
    jobName: "HELLOJOB",
    jobId: "JOB00001",
    status: "INPUT",
  });
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Spoolify server listening on port ${PORT}`);
});
