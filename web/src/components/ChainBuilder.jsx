import { useEnvironmentId } from "../lib/environment.js";
import { useRef, useState } from "react";
import JclEditor from "./JclEditor.jsx";
import { startChain } from "../lib/api.js";
import { JCL_TEMPLATES } from "../lib/jclTemplates.js";

// Matches the server's limit (POST /api/chains).
const MAX_STEPS = 20;
// Same rule as server/lib/jcl.js: uppercase only, as z/OS requires.
const JOB_NAME = /^\/\/([A-Z@#$][A-Z0-9@#$]{0,7})[ \t]+JOB(?:[ \t]|$)/m;

function jobName(jcl) {
  return JOB_NAME.exec(jcl)?.[1] ?? null;
}

// Builds a job chain (SPOOL-15): one JCL editor per step, in run order.
// Each step is submitted only if the one before it ends with CC 0004 or lower.
//   onStarted(chain) – called with the new chain from POST /api/chains
export default function ChainBuilder({ onStarted }) {
  const environmentId = useEnvironmentId();
  // key gives each step a stable identity, so editors keep their state when steps move.
  const nextKey = useRef(1);
  const newStep = (jcl = JCL_TEMPLATES[0].jcl) => ({ key: nextKey.current++, jcl });
  const [steps, setSteps] = useState(() => [newStep()]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  function updateStep(key, jcl) {
    setSteps((prev) => prev.map((step) => (step.key === key ? { ...step, jcl } : step)));
  }

  function moveStep(index, by) {
    setSteps((prev) => {
      const next = [...prev];
      [next[index], next[index + by]] = [next[index + by], next[index]];
      return next;
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const chain = await startChain(steps.map((step) => step.jcl), environmentId);
      onStarted(chain);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  const missingJobCard = steps.findIndex((step) => !jobName(step.jcl));

  return (
    <form className="submit-form chain-builder" onSubmit={handleSubmit}>
      <div className="submit-form__heading">
        <h2 className="submit-form__title">Build a chain</h2>
        <p className="submit-form__description">
          Steps run in order. Each one is submitted only if the step before it ends with CC 0004 or
          lower; otherwise the chain stops.
        </p>
      </div>

      <ol className="chain-builder__steps">
        {steps.map((step, index) => (
          <li key={step.key} className="chain-builder__step">
            <div className="chain-builder__step-head">
              <span className="chain-builder__step-title">
                Step {index + 1}
                <span className="chain-builder__step-name">{jobName(step.jcl) ?? "No JOB statement"}</span>
              </span>
              <div className="chain-builder__step-actions">
                <button
                  type="button"
                  className="button button--secondary chain-builder__small"
                  onClick={() => moveStep(index, -1)}
                  disabled={submitting || index === 0}
                  aria-label={`Move step ${index + 1} up`}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="button button--secondary chain-builder__small"
                  onClick={() => moveStep(index, 1)}
                  disabled={submitting || index === steps.length - 1}
                  aria-label={`Move step ${index + 1} down`}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="button button--secondary chain-builder__small"
                  onClick={() => setSteps((prev) => prev.filter((s) => s.key !== step.key))}
                  disabled={submitting || steps.length === 1}
                  aria-label={`Remove step ${index + 1}`}
                >
                  Remove
                </button>
              </div>
            </div>
            <JclEditor
              idPrefix={`chain-step-${step.key}`}
              value={step.jcl}
              onChange={(jcl) => updateStep(step.key, jcl)}
              disabled={submitting}
            />
          </li>
        ))}
      </ol>

      <div className="submit-form__footer">
        {error && (
          <p className="submit-form__message submit-form__message--error" role="alert">
            {error}
          </p>
        )}
        {!error && missingJobCard !== -1 && (
          <p className="submit-form__message" role="status">
            Step {missingJobCard + 1} needs a JOB statement, in uppercase.
          </p>
        )}
        <button
          type="button"
          className="button button--secondary"
          onClick={() => setSteps((prev) => [...prev, newStep()])}
          disabled={submitting || steps.length >= MAX_STEPS}
        >
          Add step
        </button>
        <button
          type="submit"
          className="button button--primary"
          disabled={submitting || missingJobCard !== -1}
        >
          {submitting ? "Starting…" : `Run chain (${steps.length} step${steps.length === 1 ? "" : "s"})`}
        </button>
      </div>
    </form>
  );
}
