// Maps a job's raw status + return code to a status token and label.
// OUTPUT jobs are split into ok / warn / fail based on the return code.
function resolveStatus(job) {
  if (job.status === "INPUT") return { token: "input", label: "INPUT" };
  if (job.status === "ACTIVE") return { token: "active", label: "ACTIVE" };

  if (job.status === "OUTPUT") {
    const ccMatch = /^CC\s*(\d+)/.exec(job.returnCode || "");
    if (!ccMatch) {
      return { token: "output-fail", label: `OUTPUT · ${job.returnCode}` };
    }
    const code = parseInt(ccMatch[1], 10);
    if (code === 0) return { token: "output-ok", label: "OUTPUT · CC 0000" };
    if (code <= 4) return { token: "output-warn", label: `OUTPUT · ${job.returnCode}` };
    return { token: "output-fail", label: `OUTPUT · ${job.returnCode}` };
  }

  return { token: "input", label: job.status };
}

export default function StatusBadge({ job }) {
  const { token, label } = resolveStatus(job);
  return <span className={`status-badge status-badge--${token}`}>{label}</span>;
}
