import { useCanOperate, useEnvironmentId } from "../lib/environment.js";
import { useEffect, useState } from "react";
import PageShell from "../components/PageShell.jsx";
import ChainBuilder from "../components/ChainBuilder.jsx";
import ChainView from "../components/ChainView.jsx";
import { listChains } from "../lib/api.js";
import "../components/chains.css";

// Shows only the newest chains until asked for more.
const RECENT_COUNT = 5;

// Job chains (SPOOL-15): build a chain of JCL steps and watch each chain run
// as a left-to-right flow. Each ChainView refreshes itself while it runs.
export default function Chains() {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [chains, setChains] = useState(null); // null = loading
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    listChains(environmentId)
      .then((list) => {
        if (!cancelled) setChains(list);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, reloadKey]);

  function upsertChain(updated) {
    setChains((prev) => {
      const list = prev ?? [];
      return list.some((c) => c.id === updated.id)
        ? list.map((c) => (c.id === updated.id ? updated : c))
        : [updated, ...list];
    });
  }

  let content;
  if (error) {
    content = (
      <div className="job-list__empty">
        Couldn't load chains: {error}{" "}
        <button type="button" className="button button--secondary" onClick={() => setReloadKey((k) => k + 1)}>
          Try again
        </button>
      </div>
    );
  } else if (!chains) {
    content = <div className="job-list__empty">Loading chains…</div>;
  } else if (chains.length === 0) {
    content = <div className="job-list__empty">{canOperate ? "No chains yet. Build one above." : "No chains yet."}</div>;
  } else {
    const visible = showAll ? chains : chains.slice(0, RECENT_COUNT);
    content = (
      <>
        {visible.map((chain) => (
          <ChainView key={chain.id} chain={chain} onChange={upsertChain} />
        ))}
        {chains.length > RECENT_COUNT && (
          <button type="button" className="button button--secondary" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Show recent only" : `Show all ${chains.length} chains`}
          </button>
        )}
      </>
    );
  }

  return (
    <PageShell
      title="Chains"
      description="Run JCL steps one after another, stopping at the first step that fails."
    >
      {canOperate && <ChainBuilder onStarted={upsertChain} />}
      <div className="chains-list">
        <h2 className="chains-list__heading">Chains</h2>
        {content}
      </div>
    </PageShell>
  );
}
