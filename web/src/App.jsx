import { useState } from "react";
import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import { useJobStream } from "./useJobStream.js";

export default function App() {
  // null = not loaded from the server yet (so we never flash fake jobs).
  const [jobs, setJobs] = useState(null);

  const mode = useJobStream({
    // Match on id (never array index): update the job in place, or add it
    // to the top if it's new.
    onJob: (updated) =>
      setJobs((prev) => {
        const list = prev ?? [];
        return list.some((j) => j.id === updated.id)
          ? list.map((j) => (j.id === updated.id ? { ...j, ...updated } : j))
          : [updated, ...list];
      }),
    onDelete: ({ id }) => setJobs((prev) => prev && prev.filter((j) => j.id !== id)),
    onSnapshot: (list) => setJobs(list),
  });

  let content;
  if (jobs) {
    content = <JobList jobs={jobs} />;
  } else if (mode === "polling") {
    content = <div className="job-list__empty">Can't reach the server. Retrying…</div>;
  } else {
    content = <div className="job-list__empty">Loading jobs…</div>;
  }

  return (
    <PageShell
      title="Jobs"
      description="Jobs submitted to the mainframe, newest first."
    >
      {content}
    </PageShell>
  );
}
