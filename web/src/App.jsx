import { useEffect, useState } from "react";
import Login from "./components/Login.jsx";
import { getCurrentUser, listEnvironments, listOrganizations, logout } from "./lib/api.js";
import { EnvironmentContext, useCanOperate } from "./lib/environment.js";
import Header from "./components/Header.jsx";
import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import SubmitForm from "./components/SubmitForm.jsx";
import OutputViewer from "./components/OutputViewer.jsx";
import FilterBar, { EMPTY_FILTERS, matchesFilters } from "./components/FilterBar.jsx";
import History from "./pages/History.jsx";
import Chains from "./pages/Chains.jsx";
import Scheduler from "./pages/Scheduler.jsx";
import Datasets from "./pages/Datasets.jsx";
import { newestFirst } from "./lib/jobs.js";
import { useJobStream } from "./lib/useJobStream.js";

// Header items that have a page. Others (Queues, Logs) do nothing yet.
const PAGES = ["Jobs", "History", "Chains", "Schedules", "Datasets"];

export default function App() {
  const [user, setUser] = useState(undefined);
  const [sessionError, setSessionError] = useState(null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let active = true;

    getCurrentUser()
      .then((currentUser) => {
        if (active) setUser(currentUser);
      })
      .catch((err) => {
        if (active) setSessionError(err.message);
      });

    return () => {
      active = false;
    };
  }, []);

  async function handleLogout() {
    setSessionError(null);
    setLoggingOut(true);

    try {
      await logout();
      setUser(null);
    } catch (err) {
      setSessionError(err.message);
    } finally {
      setLoggingOut(false);
    }
  }

  if (user === undefined) {
    return (
      <div className="job-list__empty" role={sessionError ? "alert" : "status"}>
        {sessionError ? `${sessionError} Refresh to try again.` : "Checking session…"}
      </div>
    );
  }

  if (!user) return <Login onLoggedIn={setUser} />;

  return (
    <SignedInDashboard
      user={user}
      onLogout={handleLogout}
      loggingOut={loggingOut}
      sessionError={sessionError}
    />
  );
}

function SignedInDashboard({ user, onLogout, loggingOut, sessionError }) {
  const [page, setPage] = useState("Jobs");
  const [selection, setSelection] = useState(null);
  const [groups, setGroups] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;

    async function loadEnvironments() {
      try {
        const orgs = await listOrganizations();
        const groups = await Promise.all(orgs.map(async (org) => {
          const environments = await listEnvironments(org.id);
          // The backend keeps legacy default-org history available before
          // the default mainframe is configured.
          if (org.id === "org_default" && environments.length === 0) {
            environments.push({ id: "env_default", name: "default" });
          }
          return { ...org, environments };
        }));
        if (active) setGroups(groups.filter((org) => org.environments.length > 0));
      } catch (err) {
        if (active) setError(err.message);
      }
    }

    loadEnvironments();
    return () => {
      active = false;
    };
  }, []);

  const firstGroup = groups?.find((org) => org.id === user.orgId) ?? groups?.[0];
  const environmentId = selection ?? firstGroup?.environments[0].id;
  const organization = groups?.find((org) => org.environments.some(({ id }) => id === environmentId));

  return (
    <div className="page-shell">
      <Header
        activePage={page}
        onNavigate={(item) => { if (PAGES.includes(item)) setPage(item); }}
        user={user}
        onLogout={onLogout}
        loggingOut={loggingOut}
        environmentGroups={groups}
        environmentId={environmentId}
        onEnvironmentChange={setSelection}
      />
      {sessionError && (
        <p className="submit-form__message submit-form__message--error" role="alert">{sessionError}</p>
      )}
      {environmentId ? (
        <EnvironmentContext.Provider value={{ environmentId, role: organization.role }}>
          <Dashboard
            key={environmentId}
            page={page}
            setPage={setPage}
            environmentId={environmentId}
          />
        </EnvironmentContext.Provider>
      ) : (
        <PageShell title={page}>
          <p className="job-list__empty" role={error ? "alert" : "status"}>
            {error ?? (groups ? "No environments available." : "Loading environments…")}
          </p>
        </PageShell>
      )}
    </div>
  );
}

function Dashboard({ page, setPage, environmentId }) {
  const canOperate = useCanOperate();
  const [jobs, setJobs] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [rerun, setRerun] = useState(null);

  function handleRerun(jcl, entry) {
    setRerun((prev) => ({
      jcl,
      note: `Loaded the JCL from ${entry.name} (${entry.jobId}). Check it, then Submit.`,
      n: (prev?.n ?? 0) + 1,
    }));
  }

  useEffect(() => {
    if (rerun) {
      setPage("Jobs");
      window.scrollTo(0, 0);
    }
  }, [rerun, setPage]);

  // "Suggest a fix" (RA-05): loads the AI's JCL into the submit form, like a
  // re-run (the effect above switches to Jobs), and closes the viewer. Only
  // the person's own Submit click runs it.
  function handleOpenSuggestion(jcl, job) {
    setRerun((prev) => ({
      jcl,
      note: `Loaded an AI-suggested fix for ${job.name} (${job.jobId}). It is AI-generated: review every line, then Submit only if it's right.`,
      n: (prev?.n ?? 0) + 1,
    }));
    setSelectedJobId(null);
  }

  function upsertJob(updated) {
    setJobs((prev) => {
      const list = prev ?? [];
      return list.some((job) => job.id === updated.id)
        ? list.map((job) => (job.id === updated.id ? { ...job, ...updated } : job))
        : newestFirst([updated, ...list]);
    });
  }

  const { mode, error: streamError } = useJobStream({
    environmentId,
    onJob: upsertJob,
    onDelete: ({ id }) => setJobs((prev) => prev && prev.filter((job) => job.id !== id)),
    onSnapshot: (list) => setJobs(newestFirst(list)),
  });

  const selectedJob = jobs?.find((job) => job.id === selectedJobId);

  // Why the list may be out of date (FR-15), or null while it is current.
  let notice = null;
  if (mode === "stopped") notice = streamError.message;
  else if (streamError?.unreachable) notice = "Can't reach the server. Retrying…";
  else if (streamError) notice = `Couldn't load jobs: ${streamError.message}`;

  let jobListContent;
  if (jobs) {
    const visibleJobs = jobs.filter((job) => matchesFilters(job, filters));
    jobListContent = (
      <>
        {notice && (
          <p className="job-list__notice" role="alert">
            {notice} The jobs below may be out of date.
          </p>
        )}
        <FilterBar filters={filters} onChange={setFilters} />
        {jobs.length > 0 && visibleJobs.length === 0 ? (
          <div className="job-list__empty">No jobs match these filters.</div>
        ) : (
          <JobList jobs={visibleJobs} onSelectJob={(job) => setSelectedJobId(job.id)} />
        )}
      </>
    );
  } else if (notice) {
    jobListContent = <div className="job-list__empty" role="alert">{notice}</div>;
  } else {
    jobListContent = <div className="job-list__empty">Loading jobs…</div>;
  }

  // Keep Jobs mounted so switching to History preserves the submit form.
  return (
    <>
      <div hidden={page !== "Jobs"}>
        <PageShell
          title="Jobs"
          description="Jobs submitted to the mainframe, newest first."
        >
          {canOperate && (
            <SubmitForm
              key={rerun?.n ?? 0}
              initialJcl={rerun?.jcl}
              initialNote={rerun?.note}
              onSubmitted={upsertJob}
            />
          )}
          {jobListContent}
          {page === "Jobs" && selectedJob && (
            <OutputViewer
              key={selectedJob.id}
              job={selectedJob}
              onJobUpdate={upsertJob}
              onClose={() => setSelectedJobId(null)}
              onOpenJcl={handleOpenSuggestion}
            />
          )}
        </PageShell>
      </div>

      {page === "History" && <History onRerun={handleRerun} onOpenSuggestion={handleOpenSuggestion} />}
      {page === "Chains" && <Chains />}
      {page === "Schedules" && <Scheduler />}
      {page === "Datasets" && (
        <Datasets environmentId={environmentId} />
      )}
    </>
  );
}
