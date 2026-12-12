import { useEnvironmentId } from "../lib/environment.js";
import { useState } from "react";
import JclEditor from "./JclEditor.jsx";
import { submitJob } from "../lib/api.js";
import { JCL_TEMPLATES } from "../lib/jclTemplates.js";

// initialJcl / initialNote: optional starting JCL and a note to show with
// it (used by History's "Re-run" and AI "Suggest a fix"). Give the form a new
// `key` to load new ones. Loading JCL never submits it: only Submit does.
export default function SubmitForm({ onSubmitted, initialJcl, initialNote }) {
  const environmentId = useEnvironmentId();
  const [jcl, setJcl] = useState(initialJcl ?? JCL_TEMPLATES[0].jcl);
  const [note, setNote] = useState(initialNote ?? null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [lastJob, setLastJob] = useState(null);

  async function handleSubmit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setLastJob(null);
    setNote(null);

    try {
      const job = await submitJob(jcl, environmentId);
      onSubmitted(job);
      setLastJob(job);
    } catch (err) {
      setError(err.message);
    } finally {
      // Always re-enable the form, even when the request fails.
      setSubmitting(false);
    }
  }

  return (
    <form className="submit-form" onSubmit={handleSubmit}>
      <div className="submit-form__heading">
        <h2 className="submit-form__title">Submit a job</h2>
        <p className="submit-form__description">
          Paste JCL or start from a template, then submit it to the mainframe.
        </p>
      </div>

      <JclEditor value={jcl} onChange={setJcl} disabled={submitting} />

      <div className="submit-form__footer">
        {error && (
          <p className="submit-form__message submit-form__message--error" role="alert">
            {error}
          </p>
        )}
        {note && !error && !lastJob && (
          <p className="submit-form__message" role="status">
            {note}
          </p>
        )}
        {lastJob && (
          <p className="submit-form__message" role="status">
            Submitted {lastJob.name} as {lastJob.jobId}.
          </p>
        )}
        <button
          type="submit"
          className="button button--primary"
          disabled={submitting || !jcl.trim()}
        >
          {submitting ? "Submitting…" : "Submit"}
        </button>
      </div>
    </form>
  );
}
