// Shows a colored badge based on a job's status and return code.
import "./StatusBadge.css";

function getBadge(status, returnCode) {
  // Check unfinished jobs first.
  if (status === "INPUT") {
    return { label: "Waiting", tone: "waiting" };
  }

  if (status === "ACTIVE") {
    return { label: "Running", tone: "active" };
  }

  if (status === "OUTPUT" && !returnCode) {
    return { label: "Output", tone: "waiting" };
  }

  if (returnCode === "CANCELED") {
    return { label: "Canceled", tone: "canceled" };
  }

  // Read the number from a completion code like "CC 0004".
  const match = /^CC\s+(\d+)$/.exec(returnCode ?? "");

  if (match) {
    const code = Number(match[1]);

    if (code === 0) {
      return { label: returnCode, tone: "success" };
    }

    if (code <= 4) {
      return { label: returnCode, tone: "warning" };
    }

    return { label: returnCode, tone: "error" };
  }

  // Other results include ABEND and JCL errors.
  if (returnCode) {
    return { label: returnCode, tone: "error" };
  }

  return { label: "Unknown", tone: "waiting" };
}

export default function StatusBadge({ status, returnCode }) {
  const { label, tone } = getBadge(status, returnCode);

  return (
    <span className={`status-badge status-badge--${tone}`}>
      {label}
    </span>
  );
}