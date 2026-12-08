import { useId, useMemo, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { CollectionTheaButton } from "../documents/CollectionTheaButton";
import { CollectionTree } from "../documents/CollectionTree";
import type { DocumentCollection } from "../../lib/documentsApi";
import {
  WITHOUT_COLLECTION,
  collectionLabel,
  isWithoutCollection,
  reimbursementCollectionCounts,
  reimbursementFilterCollections,
  type CollectionReceipt,
} from "../../lib/reimbursementCollections";
import "./reimbursementCollections.css";

/** Pseudo-Eintrag „Alle Belege“ im Baum (Akten-IDs sind UUIDs). */
const ALL_RECEIPTS = "all";

export interface ReimbursementCollectionFilterProps {
  /** Alle sichtbaren Akten des Haushalts (eine Abfrage für Dokumente und Erstattungen). */
  collections: readonly DocumentCollection[];
  /** Die geladenen Belege im aktuellen Umfang (Person); daraus kommen die Zahlen. */
  receipts: readonly CollectionReceipt[];
  /** `null` = alle Belege, `WITHOUT_COLLECTION` = ohne Akte, sonst Akten-ID. */
  selectedId: string | null;
  onSelect: (collectionId: string | null) => void;
  /** Gewählte versicherte Person: private Akten anderer Personen bleiben aus. */
  personId?: string | null;
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  /** Öffnet „Akten für Erstattungen“; ohne ihn gibt es keine Schaltfläche. */
  onManageSources?: () => void;
}

function DocumentsLink({ to, children }: { to: string; children: ReactNode }) {
  // Ohne Router (isolierte Tests der Seite) ein gewöhnlicher Link.
  return useInRouterContext() ? (
    <Link className="reimbursement-collection-filter-link" to={to}>
      {children}
    </Link>
  ) : (
    <a className="reimbursement-collection-filter-link" href={to}>
      {children}
    </a>
  );
}

/**
 * Akten als Filter der Belegliste. Gezählt wird im Browser aus den geladenen
 * Belegen: ein Beleg zählt für seine Akte und alle darüber liegenden Akten.
 */
export function ReimbursementCollectionFilter({
  collections,
  receipts,
  selectedId,
  onSelect,
  personId = null,
  loading = false,
  error = false,
  onRetry,
  onManageSources,
}: ReimbursementCollectionFilterProps) {
  const headingId = useId();
  const [query, setQuery] = useState("");
  const treeCollections = useMemo(
    () => reimbursementFilterCollections(collections, receipts, { selectedId, personId }),
    [collections, receipts, selectedId, personId],
  );
  const counts = useMemo(
    () => reimbursementCollectionCounts(collections, receipts),
    [collections, receipts],
  );
  const withoutCount = useMemo(() => receipts.filter(isWithoutCollection).length, [receipts]);
  const extraItems = useMemo(
    () => [
      { id: ALL_RECEIPTS, label: "Alle Belege", count: receipts.length },
      { id: WITHOUT_COLLECTION, label: "Ohne Akte", count: withoutCount },
    ],
    [receipts.length, withoutCount],
  );
  const selected =
    selectedId && selectedId !== WITHOUT_COLLECTION
      ? (collections.find((item) => item.id === selectedId) ?? null)
      : null;
  const hasSources = collections.some((item) => item.reimbursement_source);
  const manageTarget = selected
    ? `/dokumente?collection_id=${encodeURIComponent(selected.id)}`
    : "/dokumente";

  return (
    <aside className="reimbursement-collection-filter" aria-labelledby={headingId}>
      <div className="reimbursement-collection-filter-head">
        <h3 id={headingId}>Akten</h3>
        {onManageSources && (
          <button
            type="button"
            className="btn-secondary"
            onClick={onManageSources}
            disabled={loading || error}
          >
            Akten für Erstattungen
          </button>
        )}
      </div>
      {error ? (
        <p className="reimbursement-collection-filter-note" role="alert">
          Akten konnten nicht geladen werden.{" "}
          {onRetry && (
            <button
              type="button"
              className="reimbursement-collection-filter-retry"
              onClick={onRetry}
            >
              Erneut versuchen
            </button>
          )}
        </p>
      ) : loading && collections.length === 0 ? (
        <p className="reimbursement-collection-filter-note" role="status">
          Akten werden geladen …
        </p>
      ) : null}
      {treeCollections.length > 8 && (
        <label className="reimbursement-collection-filter-search">
          <span className="reimbursement-visually-hidden">Akten filtern</span>
          <input
            className="form-input"
            type="search"
            value={query}
            maxLength={120}
            placeholder="Akte suchen …"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      <div className="reimbursement-collection-filter-tree">
        <CollectionTree
          mode="navigate"
          label="Belege nach Akte filtern"
          collections={treeCollections}
          counts={counts}
          filter={query}
          extraItems={extraItems}
          selectedId={selectedId ?? ALL_RECEIPTS}
          onSelect={(id) => onSelect(id === ALL_RECEIPTS ? null : id)}
        />
      </div>
      {!loading && !error && !hasSources && (
        <p className="reimbursement-collection-filter-note">
          Noch keine Akte ist Quelle für Erstattungen.
        </p>
      )}
      <div className="reimbursement-collection-filter-actions">
        <DocumentsLink to={manageTarget}>In Dokumente verwalten</DocumentsLink>
        {selected && (
          <CollectionTheaButton
            collectionId={selected.id}
            collectionName={collectionLabel(collections, selected)}
          />
        )}
      </div>
    </aside>
  );
}
