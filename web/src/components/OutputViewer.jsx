import { useEffect, useState } from "react";
import AiExplain from "./AiExplain.jsx";
import StatusBadge from "./StatusBadge.jsx";
import { cancelJob, getJob, getSpoolFile, listSpoolFiles } from "../lib/api.js";

const REFRESH_INTERVAL_MS = 3000;

const WAITING_TEXT = {
  INPUT: "is waiting to run",
  ACTIVE: "is running",
};

// Modal showing a job's return code and spool files. Jobs that haven't
// finished yet have no files, so the viewer re-checks the job until it
// reaches OUTPUT, then loads the file list.
// onOpenJcl(jcl, job), optional: opens an AI-suggested fix in the submit
// form's editor (see AiExplain). Pages without that editor leave it out.
export default function OutputViewer({ job, onJobUpdate, onClose, onOpenJcl }) {
  const finished = job.status === "OUTPUT";
  const [files, setFiles] = useState(null); // null = not loaded yet
  const [activeFileId, setActiveFileId] = useState(null);
  const [contents, setContents] = useState({}); // fileId -> text
  const [error, setError] = useState(null);
  // The server no longer has this job (e.g. an old history entry whose
  // spool output aged off). That's a normal case, not an error.
  const [gone, setGone] = useState(false);

  function handleLoadError(err) {
    if (err.status === 404) setGone(true);
    else setError(err.message);
  }
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState(null);

  async function handleCancel() {
    if (!window.confirm("Cancel this job?")) return;

    setCancelError(null);
    setCanceling(true);

    try {
      await cancelJob(job.id);
      // The next job update will hide the button when the job reaches OUTPUT.
    } catch (err) {
      setCancelError(err.message);
      setCanceling(false);
    }
  }

  useEffect(() => {
    function handleKey(e) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  // Until the job finishes, refresh it so the viewer (and the list) see
  // it reach OUTPUT.
  useEffect(() => {
    if (finished || gone) return;
    let cancelled = false;

    async function refresh() {
      try {
        const latest = await getJob(job.id);
        if (cancelled) return;
        setError(null);
        onJobUpdate(latest);
      } catch (err) {
        if (!cancelled) handleLoadError(err);
      }
    }

    refresh();
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [job.id, finished, gone]);

  useEffect(() => {
    if (!finished || gone) return;
    let cancelled = false;

    listSpoolFiles(job.id)
      .then((list) => {
        if (cancelled) return;
        setError(null);
        setFiles(list);
        setActiveFileId(list[0]?.id ?? null);
      })
      .catch((err) => {
        if (!cancelled) handleLoadError(err);
      });

    return () => {
      cancelled = true;
    };
  }, [job.id, finished, gone]);

  // Load a file's text the first time its tab is opened.
  useEffect(() => {
    if (activeFileId === null || contents[activeFileId] !== undefined) return;
    let cancelled = false;

    getSpoolFile(job.id, activeFileId)
      .then((file) => {
        if (!cancelled) {
          setContents((prev) => ({ ...prev, [activeFileId]: file.content }));
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });

    return () => {
      cancelled = true;
    };
  }, [job.id, activeFileId, contents]);

  let body;
  if (gone) {
    body = (
      <p className="output-viewer__notice">
        No output available. {job.name} is no longer on the mainframe, so its
        output can't be shown.
      </p>
    );
  } else if (error) {
    body = (
      <p className="output-viewer__notice output-viewer__notice--error" role="alert">
        Couldn't load output: {error}
      </p>
    );
  } else if (!finished) {
    body = (
      <p className="output-viewer__notice">
        No output yet. {job.name} {WAITING_TEXT[job.status] ?? "hasn't finished"}.
        Its output will appear here when it finishes.
      </p>
    );
  } else if (files === null) {
    body = <p className="output-viewer__notice">Loading output files…</p>;
  } else if (files.length === 0) {
    body = <p className="output-viewer__notice">This job has no output files.</p>;
  } else {
    const content = contents[activeFileId];
    body = (
      <div className="output-viewer__files">
        <div className="output-viewer__tabs" role="tablist" aria-label="Spool files">
          {files.map((file) => (
            <button
              key={file.id}
              type="button"
              role="tab"
              aria-selected={file.id === activeFileId}
              className={
                "output-viewer__tab" +
                (file.id === activeFileId ? " output-viewer__tab--active" : "")
              }
              title={file.procStep ? `${file.stepName}.${file.procStep}` : file.stepName}
              onClick={() => setActiveFileId(file.id)}
            >
              {file.ddName}
            </button>
          ))}
        </div>
        <pre className="output-viewer__content" role="tabpanel">
          {content ?? "Loading…"}
        </pre>
      </div>
    );
  }

  return (
    <div
      className="output-viewer__backdrop"
      // mousedown, not click, so dragging a text selection out of the panel
      // doesn't close it.
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="output-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="output-viewer-title"
      >
        <div className="output-viewer__header">
          <div>
            <h2 id="output-viewer-title" className="output-viewer__title">
              {job.name}
            </h2>
            <p className="output-viewer__meta">
              {job.jobId} · {job.owner}
            </p>
          </div>
          <div>
            {!finished && !gone && (
              <button
                type="button"
                className="button button--secondary"
                onClick={handleCancel}
                disabled={canceling}
                style={{ marginRight: "8px" }}
              >
                {canceling ? "Canceling…" : "Cancel job"}
              </button>
            )}
            <button
              type="button"
              className="button button--secondary"
              onClick={onClose}
              autoFocus
            >
              Close
            </button>
          </div>
        </div>

        <dl className="output-viewer__summary">
          <div>
            <dt>Status</dt>
            <dd>
              <StatusBadge job={job} />
            </dd>
          </div>
          <div>
            <dt>Return code</dt>
            <dd className="output-viewer__return-code">
              {job.returnCode ?? "Not finished yet"}
            </dd>
          </div>
        </dl>

        {cancelError && (
          <p className="output-viewer__notice output-viewer__notice--error" role="alert">
            {cancelError}
          </p>
        )}

        {finished && !gone && <AiExplain job={job} onOpenJcl={onOpenJcl} />}

        {body}
      </div>
    </div>
  );
}