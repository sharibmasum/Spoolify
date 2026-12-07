const NAV_ITEMS = ["Jobs", "History", "Chains", "Schedules", "Datasets", "Queues", "Logs"];

export default function Header({
  activePage = "Jobs",
  onNavigate,
  user,
  onLogout,
  loggingOut,
  environmentGroups,
  environmentId,
  onEnvironmentChange,
}) {
  return (
    <header className="app-header">
      <div className="app-header__brand">
        <span className="app-header__mark">SP</span>
        <span className="app-header__title">Spoolify</span>
      </div>

      <nav className="app-header__nav">
        {NAV_ITEMS.map((item) => (
          <a
            key={item}
            href="#"
            className={
              "app-header__link" + (item === activePage ? " app-header__link--active" : "")
            }
            aria-current={item === activePage ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              onNavigate?.(item);
            }}
          >
            {item}
          </a>
        ))}
      </nav>

      {user && (
        <div className="app-header__account">
          {environmentGroups?.length > 0 && (
            <label className="app-header__environment">
              Environment
              <select className="select" value={environmentId} onChange={(e) => onEnvironmentChange(e.target.value)}>
                {environmentGroups.map((group) => (
                  <optgroup key={group.id} label={group.name}>
                    {group.environments.map(({ id, name }) => (
                      <option key={id} value={id}>{name}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          )}
          <span>Signed in as <strong>{user.username}</strong></span>
          <button
            className="button button--secondary"
            type="button"
            onClick={onLogout}
            disabled={loggingOut}
          >
            {loggingOut ? "Logging out…" : "Log out"}
          </button>
        </div>
      )}
    </header>
  );
}
