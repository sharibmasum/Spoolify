import { useEffect, useState } from "react";
import Login from "./components/Login.jsx";
import { getCurrentUser, logout } from "./lib/api.js";
import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import SubmitForm from "./components/SubmitForm.jsx";
import OutputViewer from "./components/OutputViewer.jsx";
import FilterBar, { EMPTY_FILTERS, matchesFilters } from "./components/FilterBar.jsx";
import History from "./pages/History.jsx";
import Chains from "./pages/Chains.jsx";
import Scheduler from "./pages/Scheduler.jsx";
import { useJobStream } from "./lib/useJobStream.js";

// Header items that have a page. Others (Queues, Logs) do nothing yet.
const PAGES = ["Jobs", "History", "Chains", "Schedules"];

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
    <Dashboard
      user={user}
      onLogout={handleLogout}
      loggingOut={loggingOut}
      sessionError={sessionError}
    />
  );
}

function Dashboard({ user, onLogout, loggingOut, sessionError }) {
  const [jobs, setJobs] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [page, setPage] = useState("Jobs");
  const [rerun, setRerun] = useState(null);

  function navigate(item) {
    if (PAGES.includes(item)) setPage(item);
  }

  function handleRerun(jcl, entry) {
    setRerun((prev) => ({
      jcl,
      note: `Loaded the JCL from ${entry.name} (${entry.jobId}). Check it, then Submit.`,
      n: (prev?.n ?? 0) + 1,
    }));
    setPage("Jobs");
    window.scrollTo(0, 0);
  }

  // "Suggest a fix" (RA-05): loads the AI's JCL into the submit form, like a
  // re-run, and closes the viewer. Only the person's own Submit click runs it.
  function handleOpenSuggestion(jcl, job) {
    setRerun((prev) => ({
      jcl,
      note: `Loaded an AI-suggested fix for ${job.name} (${job.jobId}). It is AI-generated: review every line, then Submit only if it's right.`,
      n: (prev?.n ?? 0) + 1,
    }));
    setSelectedJobId(null);
    setPage("Jobs");
    window.scrollTo(0, 0);
  }

  function upsertJob(updated) {
    setJobs((prev) => {
      const list = prev ?? [];
      return list.some((job) => job.id === updated.id)
        ? list.map((job) => (job.id === updated.id ? { ...job, ...updated } : job))
        : [updated, ...list];
    });
  }

  const mode = useJobStream({
    onJob: upsertJob,
    onDelete: ({ id }) => setJobs((prev) => prev && prev.filter((job) => job.id !== id)),
    onSnapshot: (list) => setJobs(list),
  });

  const selectedJob = jobs?.find((job) => job.id === selectedJobId);

  let jobListContent;
  if (jobs) {
    const visibleJobs = jobs.filter((job) => matchesFilters(job, filters));
    jobListContent = (
      <>
        <FilterBar filters={filters} onChange={setFilters} />
        {jobs.length > 0 && visibleJobs.length === 0 ? (
          <div className="job-list__empty">No jobs match these filters.</div>
        ) : (
          <JobList jobs={visibleJobs} onSelectJob={(job) => setSelectedJobId(job.id)} />
        )}
      </>
    );
  } else if (mode === "polling") {
    jobListContent = <div className="job-list__empty">Can't reach the server. Retrying…</div>;
  } else {
    jobListContent = <div className="job-list__empty">Loading jobs…</div>;
  }

  // Keep Jobs mounted so switching to History preserves the submit form.
  return (
    <>
      {sessionError && (
        <p className="submit-form__message submit-form__message--error" role="alert">
          {sessionError}
        </p>
      )}

      <div hidden={page !== "Jobs"}>
        <PageShell
          title="Jobs"
          description="Jobs submitted to the mainframe, newest first."
          activePage="Jobs"
          onNavigate={navigate}
          user={user}
          onLogout={onLogout}
          loggingOut={loggingOut}
        >
          <SubmitForm
            key={rerun?.n ?? 0}
            initialJcl={rerun?.jcl}
            initialNote={rerun?.note}
            onSubmitted={upsertJob}
          />
          {jobListContent}
          {selectedJob && (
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

      {page === "History" && (
        <History
          onNavigate={navigate}
          onRerun={handleRerun}
          onOpenSuggestion={handleOpenSuggestion}
          user={user}
          onLogout={onLogout}
          loggingOut={loggingOut}
        />
      )}

      {page === "Chains" && (
        <Chains onNavigate={navigate} user={user} onLogout={onLogout} loggingOut={loggingOut} />
      )}

      {page === "Schedules" && (
        <Scheduler onNavigate={navigate} user={user} onLogout={onLogout} loggingOut={loggingOut} />
      )}
    </>
  );
}