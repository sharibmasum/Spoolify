// Displays jobs in a table and updates running indicators every second.
import { useEffect, useState } from "react";
import StatusBadge from "./StatusBadge.jsx";
import "./JobList.css";

export default function JobList({ jobs }) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setTick((previous) => previous + 1);
    }, 1000);

    // Stop the timer when the component is removed.
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="job-list">
      <table className="job-list__table">
        <caption className="job-list__caption">
          Mainframe jobs — sample data
        </caption>

        <thead>
          <tr>
            <th scope="col">Job ID</th>
            <th scope="col">Name</th>
            <th scope="col">Owner</th>
            <th scope="col">Status</th>
            <th scope="col">Result</th>
          </tr>
        </thead>

        <tbody>
          {jobs.map((job) => (
            <tr key={job.id}>
              <td className="job-list__id">{job.jobId}</td>
              <td>{job.name}</td>
              <td>{job.owner}</td>
              <td>
                <span className="job-list__status">
                  <StatusBadge status={job.status} />

                  {/* Only running jobs show the changing indicator. */}
                  {job.status === "ACTIVE" && (
                    <span className="job-list__activity" aria-hidden="true">
                      {tick % 2 === 0 ? "●" : "○"}
                    </span>
                  )}
                </span>
              </td>
              <td>
                {job.returnCode ? (
                  <StatusBadge
                    status={job.status}
                    returnCode={job.returnCode}
                  />
                ) : (
                  <span className="job-list__pending">Pending</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}