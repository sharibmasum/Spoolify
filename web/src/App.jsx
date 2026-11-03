import PageShell from "./components/PageShell.jsx";
import JobList from "./components/JobList.jsx";
import { mockJobs } from "./mockJobs.js";

export default function App() {
  return (
    <PageShell
      title="Jobs"
      description="Jobs submitted to the mainframe, newest first."
    >
      <JobList jobs={mockJobs} />
    </PageShell>
  );
}
