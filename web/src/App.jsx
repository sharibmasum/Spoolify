import { useEffect, useState } from "react";
import { mockJobs } from "./mockJobs.js";

// Week 1 target: render this list, then make the status column update
// on its own (e.g. re-fetch on an interval) without a page refresh.
function statusFor(job, tick) {
  if (job.status !== "ACTIVE") return job.status;
  return tick % 2 === 0 ? "ACTIVE" : "ACTIVE…";
}

export default function App() {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <main style={{ fßontFamily: "sans-serif", padding: "2rem" }}>
      <h1>sdnasiodnas</h1>
      <p>Job list (mock data — swap for GET /api/jobs once it exists)</p>
      <table border="1" cellPadding="8" style={{ borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th>Job ID</th>
            <th>Name</th>
            <th>Owner</th>
            <th>Status</th>
            <th>Return code</th>
          </tr>
        </thead>
        <tbody>
          {mockJobs.map((job) => (
            <tr key={job.id}>
              <td>{job.id}</td>
              <td>{job.name}</td>
              <td>{job.owner}</td>
              <td>{statusFor(job, tick)}</td>
              <td>{job.returnCode ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
