import { useEffect, useState } from "react";
import { explainJob, getAiStatus } from "../lib/api.js";
import { useCanOperate, useEnvironmentId } from "../lib/environment.js";

const NO_SUGGESTION = "No AI suggestion available.";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

// "Explain this job" (RA-04, FR-23) for a finished job, inside OutputViewer.
// Shown only when the server's AI assist is on. Every answer is marked as
// AI-generated, and a failed call says so plainly, never a blank (NFR-04).
// It only shows text: nothing here submits or changes the job (PRD §3).
// Like the server, it needs an operator or admin in the selected environment's
// organization, so viewers don't see it (SPOOL-55).
export default function AiExplain({ job }) {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    getAiStatus()
      .then((status) => !cancelled && setEnabled(Boolean(status?.enabled)))
      .catch(() => !cancelled && setEnabled(false));
    return () => {
      cancelled = true;
    };
  }, []);

  if (!enabled || !canOperate) return null;

  async function handleExplain() {
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      setResult(await explainJob(job.id, environmentId));
    } catch (err) {
      // 503: the model gave no usable answer. Anything else (403, 404) says why.
      setError(err.status === 503 ? NO_SUGGESTION : err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="ai-explain" aria-label="AI explanation">
      {!result && (
        <div className="ai-explain__actions">
          <button type="button" className="button button--secondary" onClick={handleExplain} disabled={loading}>
            {loading ? "Explaining…" : "Explain this job"}
          </button>
          {loading && (
            <span className="ai-explain__hint" role="status">
              Asking the AI model. This can take a few seconds.
            </span>
          )}
        </div>
      )}

      {error && (
        <p className="ai-explain__message" role="alert">
          {error}
        </p>
      )}

      {result && (
        <div className="ai-explain__result">
          <div className="ai-explain__head">
            <span className="ai-explain__badge">AI-generated</span>
            <span className="ai-explain__meta">
              {result.model} · {timeFormat.format(new Date(result.generatedAt))}
            </span>
          </div>
          <p className="ai-explain__summary">{result.summary}</p>
          <p className="ai-explain__hint">Check this against the spool output before acting on it.</p>
        </div>
      )}
    </section>
  );
}
