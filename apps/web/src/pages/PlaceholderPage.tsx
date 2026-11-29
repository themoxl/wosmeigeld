interface PlaceholderPageProps {
  title: string;
}

// Platzhalter fuer Sidebar-Bereiche, die noch keine eigene Seite haben.
export function PlaceholderPage({ title }: PlaceholderPageProps) {
  return (
    <section className="page">
      <h1 className="page-heading">{title}</h1>
      <p className="placeholder-note">Diese Ansicht gibt es noch nicht.</p>
    </section>
  );
}
