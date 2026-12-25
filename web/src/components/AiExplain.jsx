import { useEffect, useState } from "react";
import { explainJob, getAiStatus, suggestFix } from "../lib/api.js";
import { useCanOperate, useEnvironmentId } from "../lib/environment.js";

const NO_SUGGESTION = "No AI suggestion available.";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

// AI assist for a finished job, inside OutputViewer: "Explain this job"
// (RA-04, FR-23) and "Suggest a fix" (RA-05, FR-24). Shown only when the
// server's AI assist is on for this environment's organization (SPOOL-77). Every answer is marked as AI-generated, and a
// failed call says so plainly, never a blank (NFR-04). Like the server, it
// needs an operator or admin in the selected environment's organization, so
// viewers don't see it (SPOOL-55).
//
// Nothing here submits or changes the job (PRD §3). A suggested fix can only
// be opened in the submit form's editor with onOpenJcl(jcl, job), where the
// person reviews it and decides whether to click Submit. Without onOpenJcl
// (a page with no editor), the fix is shown but can't be opened.
export default function AiExplain({ job, onOpenJcl }) {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(null); // "explain" | "fix" | null
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    getAiStatus(environmentId)
      .then((status) => !cancelled && setEnabled(Boolean(status?.enabled)))
      .catch(() => !cancelled && setEnabled(false));
    return () => {
      cancelled = true;
    };
  }, [environmentId]);

  if (!enabled || !canOperate) return null;

  async function run(action) {
    setLoading(action);
    setError(null);
    setResult(null);
    try {
      setResult(await (action === "fix" ? suggestFix(job.id, environmentId) : explainJob(job.id, environmentId)));
    } catch (err) {
      // 503: the model gave no usable answer. Anything else (403, 404, 409) says why.
      setError(err.status === 503 ? NO_SUGGESTION : err.message);
    } finally {
      setLoading(null);
    }
  }

  // Dismissing only clears this panel: the job and its JCL never changed.
  const dismiss = () => {
    setResult(null);
    setError(null);
  };

  return (
    <section className="ai-explain" aria-label="AI assist">
      {!result && (
        <div className="ai-explain__actions">
          <button type="button" className="button button--secondary" onClick={() => run("explain")} disabled={loading !== null}>
            {loading === "explain" ? "Explaining…" : "Explain this job"}
          </button>
          <button type="button" className="button button--secondary" onClick={() => run("fix")} disabled={loading !== null}>
            {loading === "fix" ? "Suggesting…" : "Suggest a fix"}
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

          {result.suggestedJcl && (
            <>
              <p className="ai-explain__label">Suggested JCL (not submitted)</p>
              <pre className="ai-explain__jcl">{result.suggestedJcl}</pre>
            </>
          )}

          <p className="ai-explain__hint">
            {result.suggestedJcl
              ? "Nothing has been submitted. Open it in the editor to review every line, then submit it yourself if it's right."
              : "Check this against the spool output before acting on it."}
          </p>

          <div className="ai-explain__actions">
            {result.suggestedJcl && onOpenJcl && (
              <button type="button" className="button button--primary" onClick={() => onOpenJcl(result.suggestedJcl, job)}>
                Open in editor
              </button>
            )}
            <button type="button" className="button button--secondary" onClick={dismiss}>
              Dismiss
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
