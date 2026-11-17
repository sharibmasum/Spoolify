import { useState } from "react";
import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import SubmitForm from "./components/SubmitForm.jsx";
import OutputViewer from "./components/OutputViewer.jsx";
import FilterBar, { EMPTY_FILTERS, matchesFilters } from "./components/FilterBar.jsx";
import { useJobStream } from "./useJobStream.js";

export default function App() {
  // null = not loaded from the server yet (so we never flash fake jobs).
  const [jobs, setJobs] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);

  // Match on id (never array index): update the job in place, or add it
  // to the top if it's new. Shared by the SSE stream and the submit form.
  function upsertJob(updated) {
    setJobs((prev) => {
      const list = prev ?? [];
      return list.some((j) => j.id === updated.id)
        ? list.map((j) => (j.id === updated.id ? { ...j, ...updated } : j))
        : [updated, ...list];
    });
  }

  const mode = useJobStream({
    onJob: upsertJob,
    onDelete: ({ id }) => setJobs((prev) => prev && prev.filter((j) => j.id !== id)),
    onSnapshot: (list) => setJobs(list),
  });

  // Look the job up by id so the viewer always sees its latest status.
  const selectedJob = jobs?.find((j) => j.id === selectedJobId);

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

  return (
    <PageShell
      title="Jobs"
      description="Jobs submitted to the mainframe, newest first."
    >
      <SubmitForm onSubmitted={upsertJob} />
      {jobListContent}
      {selectedJob && (
        <OutputViewer
          // A new key per job resets the viewer's loaded files.
          key={selectedJob.id}
          job={selectedJob}
          onJobUpdate={upsertJob}
          onClose={() => setSelectedJobId(null)}
        />
      )}
    </PageShell>
  );
}
