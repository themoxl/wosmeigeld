import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../auth/AuthProvider";
import { getUpdateStatus, type UpdateStatus, type UpdateZustand } from "../lib/updateApi";

// Version und Update-Stand im System-Reiter der Einstellungen. Die Daten
// schreibt der Update-Dienst (infra/update/); die Seite zeigt sie nur an.
// Eingespielt wird ueber den Dienst selbst - automatisch im Zeitfenster oder
// bewusst mit `wosmeigeld-update jetzt`.

const ZUSTAND_TEXT: Record<UpdateZustand, string> = {
  aktuell: "Aktuell",
  verfuegbar: "Update verfügbar",
  laeuft: "Update läuft",
  wartet_auf_entscheidung: "Wartet auf deine Entscheidung",
  fehlgeschlagen: "Letztes Update fehlgeschlagen",
  nicht_eingerichtet: "Nicht eingerichtet",
  aus: "Ausgeschaltet",
  unbekannt: "Unbekannt",
};

const MODUS_TEXT: Record<string, string> = {
  aus: "aus",
  melden: "nur melden",
  automatisch: "automatisch",
};

const ERGEBNIS_TEXT: Record<string, string> = {
  erfolgreich: "erfolgreich",
  fehlgeschlagen: "fehlgeschlagen, zurückgesetzt",
  wartet_auf_entscheidung: "angehalten",
};

function formatZeit(iso: string | null | undefined): string {
  if (!iso) return "–";
  const datum = new Date(iso);
  if (Number.isNaN(datum.getTime())) return iso;
  return datum.toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" });
}

function formatGroesse(bytes: number): string {
  return `${(bytes / 1_000_000).toLocaleString("de-DE", { maximumFractionDigits: 0 })} MB`;
}

function modusText(status: UpdateStatus): string {
  const modus = status.modus ? (MODUS_TEXT[status.modus] ?? status.modus) : "–";
  if (status.modus === "automatisch" && status.fenster) {
    return `${modus}, nachts ${status.fenster}`;
  }
  return modus;
}

export function UpdatePanel() {
  const { accessToken } = useAuth();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["system-update"],
    queryFn: () => getUpdateStatus(accessToken ?? ""),
    enabled: Boolean(accessToken),
    refetchInterval: (query) => (query.state.data?.zustand === "laeuft" ? 10_000 : false),
  });

  if (isLoading) return <p className="card-body">Lade Versionsstand …</p>;
  if (isError || !data) {
    return (
      <p className="form-error">
        Versionsstand nicht abrufbar{error instanceof Error ? `: ${error.message}` : "."}
      </p>
    );
  }

  const zustand = data.zustand ?? "unbekannt";
  const neueste = data.neueste?.version;

  return (
    <div className="update-panel">
      <dl className="update-panel__daten">
        <dt>Installierte Version</dt>
        <dd data-testid="update-version">{data.version}</dd>
        {data.dienst && (
          <>
            <dt>Updates</dt>
            <dd>{modusText(data)}</dd>
            <dt>Stand</dt>
            <dd data-testid="update-zustand">{ZUSTAND_TEXT[zustand] ?? zustand}</dd>
            {neueste && neueste !== data.version && (
              <>
                <dt>Neueste Version</dt>
                <dd>
                  {data.neueste?.url ? (
                    <a href={data.neueste.url} target="_blank" rel="noreferrer">
                      {neueste}
                    </a>
                  ) : (
                    neueste
                  )}
                </dd>
              </>
            )}
            <dt>Zuletzt nachgesehen</dt>
            <dd>{formatZeit(data.geprueft_am)}</dd>
          </>
        )}
        {data.android_app && (
          <>
            <dt>Android-App</dt>
            <dd data-testid="update-android-app">
              <a href={data.android_app.url} rel="noreferrer">
                Version {data.android_app.version} laden
              </a>
              {data.android_app.groesse ? ` (${formatGroesse(data.android_app.groesse)})` : ""}
            </dd>
          </>
        )}
      </dl>

      {!data.dienst && (
        <p className="card-body">
          Kein Update-Dienst eingerichtet. Wie Updates aus veröffentlichten Versionen automatisch
          eingespielt werden, steht in infra/update/README.md.
        </p>
      )}

      {data.dienst && data.meldung && <p className="card-body">{data.meldung}</p>}

      {data.lauf && zustand === "laeuft" && (
        <p className="card-body" role="status">
          {data.lauf.von} → {data.lauf.nach}: {data.lauf.schritt}
        </p>
      )}

      {data.dienst && (zustand === "verfuegbar" || zustand === "fehlgeschlagen") && (
        <p className="card-body">
          Sofort einspielen: <code>docker compose exec updater wosmeigeld-update jetzt</code>
        </p>
      )}

      {data.verlauf && data.verlauf.length > 0 && (
        <>
          <h3 className="update-panel__titel">Verlauf</h3>
          <ul className="update-verlauf">
            {data.verlauf.map((eintrag, index) => (
              <li key={`${eintrag.beginn ?? index}-${eintrag.nach ?? ""}`}>
                {formatZeit(eintrag.ende ?? eintrag.beginn)}: {eintrag.von} → {eintrag.nach},{" "}
                {eintrag.ergebnis ? (ERGEBNIS_TEXT[eintrag.ergebnis] ?? eintrag.ergebnis) : "–"}
                {eintrag.ergebnis !== "erfolgreich" && eintrag.meldung
                  ? ` – ${eintrag.meldung}`
                  : ""}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
