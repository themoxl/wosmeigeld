import { Component, type ErrorInfo, type ReactNode } from "react";

interface PageErrorBoundaryProps {
  children: ReactNode;
  /** Wechselt der Schluessel (eine andere Seite), wird es neu versucht. */
  resetKey?: string;
}

interface PageErrorBoundaryState {
  error: Error | null;
}

/**
 * Faengt Fehler beim Zeichnen ab. Ohne diese Grenze reisst ein einzelner
 * Fehler die ganze Oberflaeche ab - es bleibt eine weisse Seite ohne jeden
 * Hinweis. Um den Seiteninhalt gelegt bleiben Seitenleiste und Navigation
 * bedienbar; ganz aussen ist sie das letzte Netz.
 */
export class PageErrorBoundary extends Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
  state: PageErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Seite abgebrochen:", error, info.componentStack);
  }

  componentDidUpdate(previous: PageErrorBoundaryProps) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <section className="page" role="alert" data-testid="page-error">
        <div className="card">
          <h2 className="card-heading">Hier ist etwas schiefgegangen</h2>
          <p className="card-body">
            Diese Seite konnte nicht angezeigt werden. Nach einem Update hilft oft, sie einmal ohne
            Zwischenspeicher neu zu laden (Strg+F5).
          </p>
          <p className="card-body">
            <code>{error.message || String(error)}</code>
          </p>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
            Neu laden
          </button>
        </div>
      </section>
    );
  }
}
