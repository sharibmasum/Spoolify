const NAV_ITEMS = ["Jobs", "Queues", "Logs"];

export default function Header() {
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
    </header>
  );
}
