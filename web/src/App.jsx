import { mockJobs } from "./mockJobs.js";
import JobList from "./JobList.jsx";

export default function App() {
  return (
    <main style={{ fontFamily: "sans-serif", padding: "2rem" }}>
      <h1>Spoolify</h1>
      <p>Job list (mock data — swap for GET /api/jobs once it exists)</p>
      <JobList jobs={mockJobs} />
    </main>
  );
}