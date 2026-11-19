const NAV_ITEMS = ["Jobs", "History", "Schedules", "Queues", "Logs"];

// activePage: which nav item is highlighted. onNavigate(item) is called
// when a nav link is clicked (App decides which items have a page).
export default function Header({ activePage = "Jobs", onNavigate }) {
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
    </header>
  );
}
