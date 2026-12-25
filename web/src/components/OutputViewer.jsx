import { useCanOperate, useEnvironmentId } from "../lib/environment.js";
import { useEffect, useRef, useState } from "react";
import AiExplain from "./AiExplain.jsx";
import StatusBadge from "./StatusBadge.jsx";
import { cancelJob, getDatasetMember, getJob, getSpoolFile, listSpoolFiles } from "../lib/api.js";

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
export default function OutputViewer({ job, member, onJobUpdate, onClose, onOpenJcl }) {
  return member
    ? <MemberOutput member={member} onClose={onClose} />
    : <JobOutput job={job} onJobUpdate={onJobUpdate} onClose={onClose} onOpenJcl={onOpenJcl} />;
}

function JobOutput({ job, onJobUpdate, onClose, onOpenJcl }) {
  const canOperate = useCanOperate();
  const environmentId = useEnvironmentId();
  const finished = job.status === "OUTPUT";
  const [files, setFiles] = useState(null); // null = not loaded yet
  const [activeFileId, setActiveFileId] = useState(null);
  const [contents, setContents] = useState({}); // fileId -> text
  const [error, setError] = useState(null);
  // The server no longer has this job (e.g. an old history entry whose
  // spool output aged off). That's a normal case, not an error. A history entry whose
  // job ID was reused starts here: the server's job with that ID is a different one.
  const [gone, setGone] = useState(job.idReused === true);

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
      await cancelJob(job.id, environmentId);
      // The next job update will hide the button when the job reaches OUTPUT.
    } catch (err) {
      setCancelError(err.message);
      setCanceling(false);
    }
  }

  // Until the job finishes, refresh it so the viewer (and the list) see
  // it reach OUTPUT.
  useEffect(() => {
    if (finished || gone) return;
    let cancelled = false;

    async function refresh() {
      try {
        const latest = await getJob(job.id, environmentId);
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
  }, [environmentId, job.id, finished, gone]);

  useEffect(() => {
    if (!finished || gone) return;
    let cancelled = false;

    listSpoolFiles(job.id, environmentId)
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
  }, [environmentId, job.id, finished, gone]);

  // Load a file's text the first time its tab is opened.
  useEffect(() => {
    if (activeFileId === null || contents[activeFileId] !== undefined) return;
    let cancelled = false;

    getSpoolFile(job.id, activeFileId, environmentId)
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
  }, [environmentId, job.id, activeFileId, contents]);

  let body;
  if (gone) {
    body = (
      <p className="output-viewer__notice">
        {job.idReused
          ? `This job's output is no longer available. A newer job has the same ID, ${job.jobId}.`
          : `No output available. ${job.name} is no longer on the mainframe, so its output can't be shown.`}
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
        <OutputText content={content} role="tabpanel" />
      </div>
    );
  }

  const cancelButton = canOperate && !finished && !gone && (
    <button
      type="button"
      className="button button--secondary"
      onClick={handleCancel}
      disabled={canceling}
      style={{ marginRight: "8px" }}
    >
      {canceling ? "Canceling…" : "Cancel job"}
    </button>
  );

  return (
    <OutputDialog
      title={job.name}
      description={`${job.jobId} · ${job.owner}`}
      actions={cancelButton}
      onClose={onClose}
    >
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
    </OutputDialog>
  );
}

function MemberOutput({ member: { environmentId, dataset, name }, onClose }) {
  const [content, setContent] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    getDatasetMember(environmentId, dataset, name)
      .then((result) => {
        if (active) setContent(result.content);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });

    return () => {
      active = false;
    };
  }, [environmentId, dataset, name]);

  return (
    <OutputDialog title={name} description={dataset} onClose={onClose}>
      {error ? (
        <p className="output-viewer__notice output-viewer__notice--error" role="alert">
          Couldn't load member: {error}
        </p>
      ) : (
        <div className="output-viewer__files">
          <OutputText content={content} />
        </div>
      )}
    </OutputDialog>
  );
}

function OutputText({ content, role }) {
  // tabIndex lets the keyboard reach it to scroll.
  return <pre className="output-viewer__content" role={role} tabIndex={0}>{content ?? "Loading…"}</pre>;
}

const FOCUSABLE = "a[href], button:enabled, input:enabled, select:enabled, textarea:enabled, [tabindex='0']";

// While it is open, Tab stays inside the dialog. Closing it puts focus back on what
// opened it (SPOOL-72).
function OutputDialog({ title, description, actions, onClose, children }) {
  const dialogRef = useRef(null);
  const closeRef = useRef(null);

  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current.focus();
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    function handleKey(e) {
      if (e.key === "Escape") onClose();
      if (e.key !== "Tab") return;
      const items = [...dialogRef.current.querySelectorAll(FOCUSABLE)];
      const edge = e.shiftKey ? items[0] : items.at(-1);
      // Focus can also be outside, e.g. after the button that had it went away.
      if (document.activeElement === edge || !dialogRef.current.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? items.at(-1) : items[0]).focus();
      }
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  return (
    <div
      className="output-viewer__backdrop"
      // mousedown, not click, so dragging a text selection out of the panel
      // doesn't close it.
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault(); // or the click takes focus from the opener again
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="output-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="output-viewer-title"
      >
        <div className="output-viewer__header">
          <div>
            <h2 id="output-viewer-title" className="output-viewer__title">{title}</h2>
            <p className="output-viewer__meta">{description}</p>
          </div>
          <div>
            {actions}
            <button
              type="button"
              className="button button--secondary"
              onClick={onClose}
              ref={closeRef}
            >
              Close
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
