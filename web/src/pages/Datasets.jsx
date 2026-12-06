import { useEffect, useState } from "react";
import OutputViewer from "../components/OutputViewer.jsx";
import PageShell from "../components/PageShell.jsx";
import { listDatasetMembers, listDatasets, listEnvironments } from "../lib/api.js";
import "./datasets.css";

export default function Datasets({ user, ...shellProps }) {
  return (
    <PageShell title="Datasets" activePage="Datasets" user={user} {...shellProps}>
      {user.role === "operator" || user.role === "admin" ? (
        <EnvironmentBrowser key={user.orgId} orgId={user.orgId} />
      ) : (
        <p className="job-list__empty">Browsing datasets requires an operator or admin role.</p>
      )}
    </PageShell>
  );
}

function useList(load, scope, name) {
  const [result, setResult] = useState({ items: null, error: null });

  // Each list belongs to a keyed view, so a change in scope remounts it.
  useEffect(() => {
    let active = true;
    load(scope, name)
      .then((items) => {
        if (active) setResult({ items, error: null });
      })
      .catch((err) => {
        if (active) setResult({ items: null, error: err.message });
      });

    return () => {
      active = false;
    };
  }, [load, scope, name]);

  return result;
}

function ListMessage({ items, error, label }) {
  return (
    <p className="job-list__empty" role={error ? "alert" : "status"}>
      {error || (items === null ? `Loading ${label}…` : `No ${label} available.`)}
    </p>
  );
}

function EnvironmentBrowser({ orgId }) {
  const result = useList(listEnvironments, orgId);
  const [selectedEnvironment, setSelectedEnvironment] = useState(null);
  if (!result.items?.length) return <ListMessage {...result} label="environments" />;
  const environmentId = selectedEnvironment ?? result.items[0].id;

  return (
    <>
      <label className="dataset-browser__environment">
        Environment
        <select className="select" value={environmentId} onChange={(e) => setSelectedEnvironment(e.target.value)}>
          {result.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <DatasetList key={environmentId} environmentId={environmentId} />
    </>
  );
}

function DatasetList({ environmentId }) {
  const result = useList(listDatasets, environmentId);
  const [dataset, setDataset] = useState(null);

  if (dataset) {
    return <MemberList environmentId={environmentId} dataset={dataset} onBack={() => setDataset(null)} />;
  }
  if (!result.items?.length) return <ListMessage {...result} label="datasets" />;

  return (
    <ul className="job-list dataset-browser__list" aria-label="Datasets">
      {result.items.map(({ name, type }) => (
        <li className="dataset-browser__row" key={name}>
          {type?.startsWith("PO") ? (
            <button type="button" className="button button--secondary" onClick={() => setDataset(name)}>{name}</button>
          ) : (
            <span>{name}</span>
          )}
          {type && <span className="job-list__cell--owner">{type}</span>}
        </li>
      ))}
    </ul>
  );
}

function MemberList({ environmentId, dataset, onBack }) {
  const result = useList(listDatasetMembers, environmentId, dataset);
  const [member, setMember] = useState(null);
  return (
    <section aria-labelledby="dataset-members-heading">
      <button type="button" className="button button--secondary" onClick={onBack}>Back to datasets</button>
      <h2 id="dataset-members-heading">{dataset} members</h2>
      {result.items?.length ? (
        <ul className="job-list dataset-browser__list" aria-label="PDS members">
          {result.items.map(({ name }) => (
            <li className="dataset-browser__row" key={name}>
              <button type="button" className="button button--secondary" onClick={() => setMember(name)}>{name}</button>
            </li>
          ))}
        </ul>
      ) : (
        <ListMessage {...result} label="members" />
      )}
      {member && (
        <OutputViewer
          key={member}
          member={{ environmentId, dataset, name: member }}
          onClose={() => setMember(null)}
        />
      )}
    </section>
  );
}
