import { useCanOperate, useEnvironmentId } from "../lib/environment.js";
import { useEffect, useState } from "react";
import PageShell from "../components/PageShell.jsx";
import FilterBar, { EMPTY_FILTERS } from "../components/FilterBar.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import OutputViewer from "../components/OutputViewer.jsx";
import { getHistoryEntry, listHistory } from "../lib/api.js";
import { localDayRange } from "../lib/localDay.js";
import "../components/history.css";

const EMPTY_HISTORY_FILTERS = { ...EMPTY_FILTERS, from: "", to: "" };
const PAGE_SIZE = 50;

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function formatTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : dateTimeFormat.format(date);
}

// Past jobs from GET /api/history (SPOOL-10). Unlike the live Jobs page,
// filtering happens on the server, because history can get long.
//   onRerun(jcl, entry)   – load a job's original JCL into the submit form
//   onOpenSuggestion(jcl, job) – load an AI-suggested fix into the submit form (RA-05)
export default function History({ onRerun, onOpenSuggestion }) {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [filters, setFilters] = useState(EMPTY_HISTORY_FILTERS);
  const [rows, setRows] = useState(null); // null = loading
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [page, setPage] = useState(0);
  const [selectedHistoryId, setSelectedHistoryId] = useState(null);
  const [rerunningId, setRerunningId] = useState(null);
  const [actionError, setActionError] = useState(null);

  // Ask the server for matching rows whenever the filters change.
  useEffect(() => {
    let cancelled = false;
    setError(null);
    listHistory({ ...filters, ...localDayRange(filters.from, filters.to) }, environmentId)
      .then((list) => {
        if (cancelled) return;
        setRows(list);
        setPage(0);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true; // ignore answers to older filter values
    };
  }, [environmentId, filters, reloadKey]);

  // Reads the row again first: a newer job may have taken its job ID since the list
  // loaded, and then the server's output for that ID is not this job's (SPOOL-70).
  async function handleOpen(row) {
    setActionError(null);
    try {
      const { jcl, ...latest } = await getHistoryEntry(row.historyId, environmentId);
      setRows((prev) => prev?.map((r) => (r.historyId === latest.historyId ? latest : r)));
      setSelectedHistoryId(latest.historyId);
    } catch (err) {
      setActionError(`Couldn't open ${row.name}: ${err.message}`);
    }
  }

  async function handleRerun(row) {
    setActionError(null);
    setRerunningId(row.historyId);
    try {
      const entry = await getHistoryEntry(row.historyId, environmentId);
      if (!entry?.jcl) throw new Error("This entry has no saved JCL.");
      onRerun(entry.jcl, entry);
    } catch (err) {
      setActionError(`Couldn't load the JCL for ${row.name}: ${err.message}`);
      setRerunningId(null);
    }
  }

  // The viewer may refresh an unfinished job; keep its row in step. Other rows can
  // have the same job ID, so match the open row, not the ID.
  function updateRow(latest) {
    setRows((prev) =>
      prev?.map((r) => (r.historyId === selectedHistoryId ? { ...r, status: latest.status, returnCode: latest.returnCode } : r))
    );
  }

  const selected = rows?.find((r) => r.historyId === selectedHistoryId);
  const isFiltering = Object.values(filters).some(Boolean);
  const pageCount = rows ? Math.max(1, Math.ceil(rows.length / PAGE_SIZE)) : 1;
  const pageRows = rows ? rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) : [];
  const badRange = filters.from && filters.to && filters.from > filters.to;

  let content;
  if (error) {
    content = (
      <div className="job-list__empty">
        Couldn't load history: {error}{" "}
        <button type="button" className="button button--secondary" onClick={() => setReloadKey((k) => k + 1)}>
          Try again
        </button>
      </div>
    );
  } else if (!rows) {
    content = <div className="job-list__empty">Loading history…</div>;
  } else if (rows.length === 0) {
    content = (
      <div className="job-list__empty">
        {isFiltering ? "No jobs match these filters." : "No job history yet."}
      </div>
    );
  } else {
    content = (
      <>
        <div className="job-list history-list">
          <div className="job-list__row history-list__row job-list__row--head">
            <span className="job-list__cell job-list__cell--id">Job ID</span>
            <span className="job-list__cell job-list__cell--name">Name</span>
            <span className="job-list__cell job-list__cell--owner">Owner</span>
            <span className="job-list__cell">Status</span>
            <span className="job-list__cell">Submitted</span>
            <span className="job-list__cell">Finished</span>
            <span className="job-list__cell history-list__cell--actions" aria-hidden="true" />
          </div>
          {pageRows.map((row) => (
            <div
              key={row.historyId}
              className="job-list__row history-list__row job-list__row--clickable"
              role="button"
              tabIndex={0}
              aria-label={`View output for ${row.name} (${row.jobId})`}
              onClick={() => handleOpen(row)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleOpen(row);
                }
              }}
            >
              <span className="job-list__cell job-list__cell--id">{row.jobId}</span>
              <span className="job-list__cell job-list__cell--name">{row.name}</span>
              <span className="job-list__cell job-list__cell--owner">{row.owner}</span>
              <span className="job-list__cell">
                <StatusBadge job={row} />
              </span>
              <span className="job-list__cell history-list__cell--time">{formatTime(row.submittedAt)}</span>
              <span className="job-list__cell history-list__cell--time">{formatTime(row.finishedAt)}</span>
              {canOperate && (
                <span className="job-list__cell history-list__cell--actions">
                  <button
                    type="button"
                    className="button button--secondary history-list__rerun"
                    disabled={rerunningId !== null}
                    aria-label={`Re-run ${row.name} (${row.jobId})`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRerun(row);
                    }}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    {rerunningId === row.historyId ? "Loading…" : "Re-run"}
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>

        {rows.length > PAGE_SIZE && (
          <div className="history-pager">
            <span className="history-pager__info">
              Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, rows.length)} of{" "}
              {rows.length}
            </span>
            <button
              type="button"
              className="button button--secondary"
              disabled={page === 0}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              className="button button--secondary"
              disabled={page >= pageCount - 1}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <PageShell
      title="History"
      description={canOperate
        ? "Past jobs, newest first. Click a job to see its output, or re-run it."
        : "Past jobs, newest first. Click a job to see its output."}
    >
      <FilterBar filters={filters} onChange={setFilters}>
        <label className="filter-bar__field">
          <span className="filter-bar__label">From</span>
          <input
            className="filter-bar__input history-filter__date"
            type="date"
            value={filters.from}
            max={filters.to || undefined}
            onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))}
          />
        </label>
        <label className="filter-bar__field">
          <span className="filter-bar__label">To</span>
          <input
            className="filter-bar__input history-filter__date"
            type="date"
            value={filters.to}
            min={filters.from || undefined}
            onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))}
          />
        </label>
        <button
          type="button"
          className="button button--secondary"
          onClick={() => setReloadKey((k) => k + 1)}
        >
          Refresh
        </button>
      </FilterBar>

      {badRange && (
        <p className="history-message" role="status">
          The From date is after the To date, so nothing can match.
        </p>
      )}
      {actionError && (
        <p className="history-message history-message--error" role="alert">
          {actionError}
        </p>
      )}

      {content}

      {selected && (
        <OutputViewer
          key={selected.historyId}
          job={selected}
          onJobUpdate={updateRow}
          onClose={() => setSelectedHistoryId(null)}
          onOpenJcl={onOpenSuggestion}
        />
      )}
    </PageShell>
  );
}
