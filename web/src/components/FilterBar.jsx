import { useEffect, useState } from "react";
import "./filter-bar.css";

const DEBOUNCE_MS = 250;
const STATUSES = ["INPUT", "ACTIVE", "OUTPUT"];

export const EMPTY_FILTERS = { name: "", owner: "", status: "" };

// True if the job matches every filter that's set (AND), like the
// owner/name/status query params on GET /api/jobs:
//   name   – case-insensitive "contains"
//   owner  – exact match, case-insensitive
//   status – exact match
export function matchesFilters(job, filters) {
  const name = filters.name.trim().toUpperCase();
  const owner = filters.owner.trim().toUpperCase();
  return (
    (!name || (job.name ?? "").toUpperCase().includes(name)) &&
    (!owner || (job.owner ?? "").toUpperCase() === owner) &&
    (!filters.status || job.status === filters.status)
  );
}

// Filter controls for the job list. The text boxes update instantly on
// screen, but only tell the parent (onChange) after typing pauses for
// 250ms, so the list isn't re-filtered on every keystroke.
// `children` (optional) are extra filter fields shown before the Clear
// button, e.g. History's date range. Clear empties every key in `filters`.
export default function FilterBar({ filters, onChange, children }) {
  const [name, setName] = useState(filters.name);
  const [owner, setOwner] = useState(filters.owner);

  // Keep the boxes in sync if the parent resets the filters (e.g. Clear).
  useEffect(() => setName(filters.name), [filters.name]);
  useEffect(() => setOwner(filters.owner), [filters.owner]);

  useEffect(() => {
    if (name === filters.name && owner === filters.owner) return;
    const timer = setTimeout(() => onChange({ ...filters, name, owner }), DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // Re-arm on any filters change too, so a status picked mid-typing isn't
    // overwritten by a stale copy of the filters when the timer fires.
  }, [name, owner, filters, onChange]);

  function clearAll() {
    // Reset the boxes right away and cancel any pending typing update.
    setName("");
    setOwner("");
    onChange(Object.fromEntries(Object.keys({ ...EMPTY_FILTERS, ...filters }).map((k) => [k, ""])));
  }

  const isFiltering = Boolean(name || owner || Object.values(filters).some(Boolean));

  return (
    <div className="filter-bar" role="search" aria-label="Filter jobs">
      <label className="filter-bar__field">
        <span className="filter-bar__label">Name</span>
        <input
          className="filter-bar__input"
          type="search"
          placeholder="Filter by name…"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      <label className="filter-bar__field">
        <span className="filter-bar__label">Owner</span>
        <input
          className="filter-bar__input"
          type="search"
          placeholder="Filter by owner…"
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
        />
      </label>

      <label className="filter-bar__field">
        <span className="filter-bar__label">Status</span>
        <select
          className="select filter-bar__select"
          value={filters.status}
          onChange={(e) => onChange({ ...filters, name, owner, status: e.target.value })}
        >
          <option value="">All statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>

      {children}

      <button
        type="button"
        className="button button--secondary filter-bar__clear"
        onClick={clearAll}
        disabled={!isFiltering}
      >
        Clear
      </button>
    </div>
  );
}
