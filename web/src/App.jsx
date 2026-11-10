import { useState } from "react";
import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import SubmitForm from "./components/SubmitForm.jsx";
import OutputViewer from "./components/OutputViewer.jsx";
import { mockJobs } from "./mockJobs.js";

export default function App() {
  // Seeded with the sample jobs so the page still works with no server running.
  const [jobs, setJobs] = useState(mockJobs);
  const [selectedJobId, setSelectedJobId] = useState(null);

  // Match on id (never array index): update the job in place, or add it
  // to the top if it's new.
  function upsertJob(updated) {
    setJobs((prev) =>
      prev.some((j) => j.id === updated.id)
        ? prev.map((j) => (j.id === updated.id ? { ...j, ...updated } : j))
        : [updated, ...prev]
    );
  }

  // Look the job up by id so the viewer always sees its latest status.
  const selectedJob = jobs.find((j) => j.id === selectedJobId);

  return (
    <PageShell
      title="Jobs"
      description="Jobs submitted to the mainframe, newest first."
    >
      <SubmitForm onSubmitted={upsertJob} />
      <JobList jobs={jobs} onSelectJob={(job) => setSelectedJobId(job.id)} />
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
