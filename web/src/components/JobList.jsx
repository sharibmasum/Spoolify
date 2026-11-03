import StatusBadge from "./StatusBadge.jsx";

export default function JobList({ jobs }) {
  if (!jobs || jobs.length === 0) {
    return <div className="job-list__empty">No jobs submitted yet.</div>;
  }

  return (
    <div className="job-list">
      <div className="job-list__row job-list__row--head">
        <span className="job-list__cell job-list__cell--id">Job ID</span>
        <span className="job-list__cell job-list__cell--name">Name</span>
        <span className="job-list__cell job-list__cell--owner">Owner</span>
        <span className="job-list__cell job-list__cell--status">Status</span>
      </div>
      {jobs.map((job) => (
        <div className="job-list__row" key={job.id}>
          <span className="job-list__cell job-list__cell--id">{job.id}</span>
          <span className="job-list__cell job-list__cell--name">{job.name}</span>
          <span className="job-list__cell job-list__cell--owner">{job.owner}</span>
          <span className="job-list__cell job-list__cell--status">
            <StatusBadge job={job} />
          </span>
        </div>
      ))}
    </div>
  );
}
