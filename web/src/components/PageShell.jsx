import Header from "./Header.jsx";

export default function PageShell({
  title,
  description,
  activePage,
  onNavigate,
  children,
  user,
  onLogout,
  loggingOut,
}) {
  return (
    <div className="page-shell">
      <Header
        activePage={activePage}
        onNavigate={onNavigate}
        user={user}
        onLogout={onLogout}
        loggingOut={loggingOut}
      />
      <main className="page-shell__container">
        <div className="page-shell__heading">
          <h1 className="page-shell__title">{title}</h1>
          {description && (
            <p className="page-shell__description">{description}</p>
          )}
        </div>
        {children}
      </main>
    </div>
  );
}