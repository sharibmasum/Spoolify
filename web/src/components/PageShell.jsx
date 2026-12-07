export default function PageShell({
  title,
  description,
  children,
}) {
  return (
    <main className="page-shell__container">
      <div className="page-shell__heading">
        <h1 className="page-shell__title">{title}</h1>
        {description && (
          <p className="page-shell__description">{description}</p>
        )}
      </div>
      {children}
    </main>
  );
}
