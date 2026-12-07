import { useCanOperate, useEnvironmentId } from "../lib/environment.js";
import { useEffect, useState } from "react";
import OutputViewer from "./OutputViewer.jsx";
import { cancelChain, getChain } from "../lib/api.js";

// Same pace as OutputViewer's refresh of an unfinished job.
const REFRESH_INTERVAL_MS = 3000;

const CHAIN_STATUS = {
  running: { tone: "active", label: "Running" },
  succeeded: { tone: "output-ok", label: "Succeeded" },
  failed: { tone: "output-fail", label: "Failed" },
  canceled: { tone: "input", label: "Canceled" },
};

const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

// Maps a step (see "Chain shape" in docs/api.md) to a status token from
// theme.css and a short label. "skipped" (will never run) is its own tone,
// separate from "pending" (has not run yet).
function stepTone(step) {
  switch (step.state) {
    case "pending":
      return { tone: "waiting", label: "Waiting" };
    case "running":
      return step.job?.status === "ACTIVE"
        ? { tone: "active", label: "Running" }
        : { tone: "input", label: step.job ? "Queued" : "Submitting" };
    case "succeeded":
      // succeeded means CC 0000-0004; anything above 0 is a warning, as in StatusBadge.
      return /^CC\s*0+$/.test(step.job?.returnCode ?? "")
        ? { tone: "output-ok", label: step.job.returnCode }
        : { tone: "output-warn", label: step.job?.returnCode ?? "Succeeded" };
    case "failed":
      return { tone: "output-fail", label: step.job?.returnCode ?? "Failed" };
    case "skipped":
      return { tone: "skipped", label: "Skipped" };
    default:
      return { tone: "input", label: step.state };
  }
}

// One chain drawn as a left-to-right flow (SPOOL-15). Refreshes itself from
// GET /api/chains/:id until the chain finishes, and opens a step's output in
// the OutputViewer when the step is clicked.
//   chain    – the chain as last loaded (from the list or POST /api/chains)
//   onChange – called with each newer copy, so the page's list stays in step
export default function ChainView({ chain, onChange }) {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [error, setError] = useState(null);
  const [canceling, setCanceling] = useState(false);
  const [selectedStep, setSelectedStep] = useState(null);
  const running = chain.status === "running";
  // A stopped chain's last job keeps running, so keep refreshing until it ends too.
  const live = running || chain.steps.some((step) => step.state === "running");

  useEffect(() => {
    if (!live) return;
    let cancelled = false;

    async function refresh() {
      try {
        const latest = await getChain(chain.id, environmentId);
        if (cancelled) return;
        setError(null);
        onChange(latest);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    }

    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [environmentId, chain.id, live]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleCancel() {
    if (!window.confirm("Stop this chain? The job that is running now keeps running.")) return;
    setCanceling(true);
    setError(null);
    try {
      onChange(await cancelChain(chain.id, environmentId));
    } catch (err) {
      setError(err.message);
    } finally {
      setCanceling(false);
    }
  }

  const status = CHAIN_STATUS[chain.status] ?? { tone: "input", label: chain.status };
  const selected = chain.steps.find((step) => step.step === selectedStep && step.job);

  return (
    <section className="chain-view" aria-label={`Chain started ${timeFormat.format(new Date(chain.createdAt))}`}>
      <div className="chain-view__head">
        <span className={`status-badge status-badge--${status.tone}`}>{status.label}</span>
        <span className="chain-view__meta">
          {chain.steps.length} step{chain.steps.length === 1 ? "" : "s"} · started{" "}
          {timeFormat.format(new Date(chain.createdAt))}
          {chain.owner && ` · ${chain.owner}`}
        </span>
        {canOperate && running && (
          <button
            type="button"
            className="button button--secondary chain-view__cancel"
            onClick={handleCancel}
            disabled={canceling}
          >
            {canceling ? "Stopping…" : "Stop chain"}
          </button>
        )}
      </div>

      {chain.error && <p className="chain-view__message">{chain.error}</p>}
      {error && (
        <p className="chain-view__message chain-view__message--error" role="alert">
          Couldn't refresh this chain: {error}
        </p>
      )}

      <ol className="chain-flow">
        {chain.steps.map((step) => {
          const { tone, label } = stepTone(step);
          const content = (
            <>
              <span className="chain-node__step">Step {step.step + 1}</span>
              <span className="chain-node__name">{step.name}</span>
              <span className={`chain-node__state chain-node__state--${tone}`}>{label}</span>
              {step.job && <span className="chain-node__job">{step.job.jobId}</span>}
              {step.error && <span className="chain-node__error">{step.error}</span>}
            </>
          );
          return (
            <li key={step.step} className={`chain-flow__item chain-flow__item--${tone}`}>
              {step.job ? (
                <button
                  type="button"
                  className={`chain-node chain-node--${tone}`}
                  onClick={() => setSelectedStep(step.step)}
                  aria-label={`Step ${step.step + 1}, ${step.name}: ${label}. View output`}
                >
                  {content}
                </button>
              ) : (
                <div className={`chain-node chain-node--${tone}`} aria-label={`Step ${step.step + 1}, ${step.name}: ${label}`}>
                  {content}
                </div>
              )}
            </li>
          );
        })}
      </ol>

      {selected && (
        <OutputViewer
          key={selected.job.id}
          job={{ ...selected.job, name: selected.name, owner: chain.owner ?? "—" }}
          // The chain's own refresh keeps the step current.
          onJobUpdate={() => {}}
          onClose={() => setSelectedStep(null)}
        />
      )}
    </section>
  );
}
