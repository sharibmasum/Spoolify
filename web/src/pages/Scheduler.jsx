import { useCanOperate, useEnvironmentId } from "../lib/environment.js";
import { useCallback, useEffect, useState } from "react";
import PageShell from "../components/PageShell.jsx";
import JclEditor from "../components/JclEditor.jsx";
import {
  createSchedule,
  deleteSchedule,
  listScheduleJobs,
  listSchedules,
  setScheduleEnabled,
} from "../lib/scheduleApi.js";
import { JCL_TEMPLATES } from "../lib/jclTemplates.js";
import "../components/scheduler.css";

// Schedules don't use SSE like jobs do; the list is re-fetched after every
// action, on Refresh, and every few seconds so repeating schedules visibly
// keep firing.
const POLL_MS = 10000;
const CRON_EXAMPLE = "*/5 * * * *";

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// Table cells: no year, so the columns stay narrow.
const shortTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatShortTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : shortTimeFormat.format(date);
}

function formatTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : dateTimeFormat.format(date);
}

// Value for <input type="datetime-local"> (local time, minute precision).
function toLocalInputValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function defaultRunAt() {
  return toLocalInputValue(new Date(Date.now() + 5 * 60 * 1000));
}

// Active / Paused / Done (a one-off that already fired).
function scheduleState(schedule) {
  if (schedule.enabled) return { label: "Active", token: "active" };
  if (schedule.runAt && schedule.lastRunAt) return { label: "Done", token: "input" };
  return { label: "Paused", token: "output-warn" };
}

function describeWhen(schedule) {
  return schedule.cron ? (
    <>
      <span className="schedule-list__cron">{schedule.cron}</span>
      <span className="schedule-list__sub">repeats · {schedule.timezone}</span>
    </>
  ) : (
    <>
      <span>Once at {formatShortTime(schedule.runAt)}</span>
    </>
  );
}

function firstJclLine(jcl) {
  return jcl.split("\n").find((line) => line.trim()) ?? "";
}

function ScheduleForm({ onCreated }) {
  const environmentId = useEnvironmentId();
  const [jcl, setJcl] = useState(JCL_TEMPLATES[0].jcl);
  const [name, setName] = useState("");
  const [mode, setMode] = useState("once"); // "once" | "repeat"
  const [runAt, setRunAt] = useState(defaultRunAt);
  const [cron, setCron] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [created, setCreated] = useState(null);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setCreated(null);

    const payload = { jcl };
    if (name.trim()) payload.name = name.trim();
    if (mode === "once") {
      const when = new Date(runAt);
      if (!runAt || Number.isNaN(when.getTime())) {
        setError("Pick the date and time to run the job.");
        return;
      }
      payload.runAt = when.toISOString();
    } else {
      if (!cron.trim()) {
        setError("Enter a cron expression, for example " + CRON_EXAMPLE + ".");
        return;
      }
      payload.cron = cron.trim();
    }

    setSaving(true);
    try {
      const schedule = await createSchedule(payload, environmentId);
      setCreated(schedule);
      onCreated(schedule);
      if (mode === "once") setRunAt(defaultRunAt());
    } catch (err) {
      setError(err.status === 401 ? "Sign in before creating a schedule." : err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="submit-form" onSubmit={handleSubmit}>
      <div className="submit-form__heading">
        <h2 className="submit-form__title">Create a schedule</h2>
        <p className="submit-form__description">
          Run a job once at a set time, or repeat it on a cron timetable.
        </p>
      </div>

      <JclEditor value={jcl} onChange={setJcl} disabled={saving} />

      <div className="schedule-form__fields">
        <label className="schedule-form__field">
          <span className="schedule-form__label">Name (optional)</span>
          <input
            className="schedule-form__input"
            type="text"
            maxLength={100}
            placeholder="Defaults to the job name"
            value={name}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <div className="schedule-form__field" role="radiogroup" aria-label="When to run">
          <span className="schedule-form__label">When</span>
          <div className="schedule-toggle">
            {[
              ["once", "Run once at"],
              ["repeat", "Repeat on a schedule"],
            ].map(([value, label]) => (
              <label
                key={value}
                className={
                  "schedule-toggle__option" +
                  (mode === value ? " schedule-toggle__option--on" : "")
                }
              >
                <input
                  type="radio"
                  name="schedule-mode"
                  value={value}
                  checked={mode === value}
                  disabled={saving}
                  onChange={() => {
                    setMode(value);
                    setError(null); // it was about the other mode's field
                  }}
                />
                {label}
              </label>
            ))}
          </div>
        </div>

        {mode === "once" ? (
          <label className="schedule-form__field">
            <span className="schedule-form__label">Run at (your local time)</span>
            <input
              className="schedule-form__input"
              type="datetime-local"
              value={runAt}
              min={toLocalInputValue(new Date())}
              disabled={saving}
              onChange={(e) => setRunAt(e.target.value)}
            />
          </label>
        ) : (
          <label className="schedule-form__field">
            <span className="schedule-form__label">Cron expression</span>
            <input
              className="schedule-form__input schedule-form__input--mono"
              type="text"
              placeholder={CRON_EXAMPLE}
              value={cron}
              disabled={saving}
              spellCheck={false}
              autoComplete="off"
              aria-describedby="cron-hint"
              onChange={(e) => setCron(e.target.value)}
            />
            <p className="schedule-form__hint" id="cron-hint">
              Minute hour day-of-month month day-of-week, in the server's time zone.{" "}
              <code>{CRON_EXAMPLE}</code> — every 5 minutes.
            </p>
          </label>
        )}
      </div>

      <div className="submit-form__footer">
        {error && (
          <p className="submit-form__message submit-form__message--error" role="alert">
            {error}
          </p>
        )}
        {created && !error && (
          <p className="submit-form__message" role="status">
            Scheduled {created.name}. Next run: {formatTime(created.nextRunAt)}.
          </p>
        )}
        <button
          type="submit"
          className="button button--primary"
          disabled={saving || !jcl.trim()}
        >
          {saving ? "Creating…" : "Create schedule"}
        </button>
      </div>
    </form>
  );
}

// Jobs this schedule has submitted so far (fetched when the row is opened).
function FireHistory({ scheduleId, lastRunAt }) {
  const environmentId = useEnvironmentId();
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState(null);

  // lastRunAt changes every time the schedule fires, so the list stays current.
  useEffect(() => {
    let cancelled = false;
    listScheduleJobs(scheduleId, environmentId)
      .then((list) => !cancelled && setJobs(list))
      .catch((err) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [environmentId, scheduleId, lastRunAt]);

  if (error) return <p className="schedule-list__error">Couldn't load fire history: {error}</p>;
  if (!jobs) return <p className="schedule-message">Loading fire history…</p>;
  return (
    <>
      <h3 className="schedule-list__runs-title">Jobs submitted so far ({jobs.length})</h3>
      {jobs.length === 0 ? (
        <p className="schedule-message">It hasn't fired yet.</p>
      ) : (
        <ul className="schedule-list__runs">
          {jobs.slice(0, 20).map((job) => (
            <li key={job.historyId}>
              {job.jobId} · {formatTime(job.submittedAt)} ·{" "}
              {job.status === "OUTPUT" ? (job.returnCode ?? "OUTPUT") : job.status}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ScheduleRow({ schedule, busy, expanded, onToggleExpand, onToggleEnabled, onDelete }) {
  const canOperate = useCanOperate();
  const state = scheduleState(schedule);
  // A finished one-off can't be resumed (the server answers 409).
  const canResume = !(schedule.runAt && !schedule.enabled && schedule.lastRunAt);

  return (
    <div className="job-list__row schedule-list__row">
      <span className="job-list__cell job-list__cell--name">
        {schedule.name}
        <span className="schedule-list__preview">{firstJclLine(schedule.jcl)}</span>
      </span>
      <span className="job-list__cell schedule-list__when">{describeWhen(schedule)}</span>
      <span className="job-list__cell">
        <span className={`status-badge status-badge--${state.token}`}>{state.label}</span>
      </span>
      <span className="job-list__cell schedule-list__cell--time">
        {formatShortTime(schedule.nextRunAt)}
      </span>
      <span className="job-list__cell schedule-list__cell--time">
        {formatShortTime(schedule.lastRunAt)}
      </span>
      <span className="job-list__cell schedule-list__cell--actions">
        <button
          type="button"
          className="button button--secondary"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Hide" : "Show"} details for ${schedule.name}`}
          onClick={onToggleExpand}
        >
          {expanded ? "Hide" : "Details"}
        </button>
        {canOperate && canResume && (
          <button
            type="button"
            className="button button--secondary"
            disabled={busy}
            onClick={onToggleEnabled}
            aria-label={`${schedule.enabled ? "Pause" : "Resume"} ${schedule.name}`}
          >
            {schedule.enabled ? "Pause" : "Resume"}
          </button>
        )}
        {canOperate && (
          <button
            type="button"
            className="button button--secondary"
            disabled={busy}
            onClick={onDelete}
            aria-label={`Delete ${schedule.name}`}
          >
            Delete
          </button>
        )}
      </span>

      {expanded && (
        <div className="schedule-list__details">
          {schedule.lastError && (
            <p className="schedule-list__error">Last run failed: {schedule.lastError}</p>
          )}
          <pre className="schedule-list__jcl">{schedule.jcl}</pre>
          <FireHistory scheduleId={schedule.id} lastRunAt={schedule.lastRunAt} />
        </div>
      )}
    </div>
  );
}

// Create, view, pause/resume and delete schedules (SPOOL-13) through
// /api/schedules.
export default function Scheduler() {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const [schedules, setSchedules] = useState(null); // null = loading
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [expandedId, setExpandedId] = useState(null);

  const refresh = useCallback(async () => {
    try {
      setSchedules(await listSchedules(environmentId));
      setLoadError(null);
    } catch (err) {
      setLoadError(err.message);
    }
  }, [environmentId]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  function describeError(err) {
    return err.status === 401 ? "Sign in before changing schedules." : err.message;
  }

  async function handleToggle(schedule) {
    setActionError(null);
    setBusyId(schedule.id);
    try {
      // Use the server's answer right away so the row flips immediately.
      const updated = await setScheduleEnabled(schedule.id, !schedule.enabled, environmentId);
      setSchedules((prev) => prev?.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setBusyId(null);
    }
    refresh();
  }

  async function handleDelete(schedule) {
    if (!window.confirm(`Delete the schedule "${schedule.name}"? Jobs it already submitted stay in History.`)) {
      return;
    }
    setActionError(null);
    setBusyId(schedule.id);
    try {
      await deleteSchedule(schedule.id, environmentId);
      setSchedules((prev) => prev?.filter((s) => s.id !== schedule.id));
      if (expandedId === schedule.id) setExpandedId(null);
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setBusyId(null);
    }
    refresh();
  }

  let content;
  if (loadError && !schedules) {
    content = (
      <div className="job-list__empty">
        Couldn't load schedules: {loadError}{" "}
        <button type="button" className="button button--secondary" onClick={refresh}>
          Try again
        </button>
      </div>
    );
  } else if (!schedules) {
    content = <div className="job-list__empty">Loading schedules…</div>;
  } else if (schedules.length === 0) {
    content = <div className="job-list__empty">{canOperate ? "No schedules yet. Create one above." : "No schedules yet."}</div>;
  } else {
    content = (
      <div className="job-list schedule-list">
        <div className="job-list__row schedule-list__row job-list__row--head">
          <span className="job-list__cell">Name</span>
          <span className="job-list__cell">Runs</span>
          <span className="job-list__cell">State</span>
          <span className="job-list__cell">Next run</span>
          <span className="job-list__cell">Last run</span>
          <span className="job-list__cell schedule-list__cell--actions" aria-hidden="true" />
        </div>
        {schedules.map((schedule) => (
          <ScheduleRow
            key={schedule.id}
            schedule={schedule}
            busy={busyId === schedule.id}
            expanded={expandedId === schedule.id}
            onToggleExpand={() => setExpandedId((id) => (id === schedule.id ? null : schedule.id))}
            onToggleEnabled={() => handleToggle(schedule)}
            onDelete={() => handleDelete(schedule)}
          />
        ))}
      </div>
    );
  }

  return (
    <PageShell
      title="Schedules"
      description="Run saved JCL once at a set time, or repeatedly on a cron timetable."
    >
      {canOperate && <ScheduleForm onCreated={refresh} />}

      <div className="schedule-list__bar">
        <h2 className="schedule-list__heading">Your schedules</h2>
        <button type="button" className="button button--secondary" onClick={refresh}>
          Refresh
        </button>
      </div>

      {actionError && (
        <p className="schedule-message schedule-message--error" role="alert">
          {actionError}
        </p>
      )}
      {loadError && schedules && (
        <p className="schedule-message schedule-message--error" role="status">
          Couldn't refresh: {loadError}
        </p>
      )}

      {content}
    </PageShell>
  );
}
