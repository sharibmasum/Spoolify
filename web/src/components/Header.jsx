const NAV_ITEMS = ["Jobs", "Queues", "Logs"];

export default function Header({ user, onLogout, loggingOut }) {
  return (
    <header className="app-header">
      <div className="app-header__brand">
        <span className="app-header__mark">SP</span>
        <span className="app-header__title">Spoolify</span>
      </div>
      <nav className="app-header__nav">
        {NAV_ITEMS.map((item, i) => (
          <a
            key={item}
            href="#"
            className={
              "app-header__link" + (i === 0 ? " app-header__link--active" : "")
            }
          >
            {item}
          </a>
        ))}
      </nav>
      {user && (
        <div className="app-header__account">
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
