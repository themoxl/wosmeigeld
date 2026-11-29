import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { Modal } from "./Modal";
import { NavIcon } from "./NavIcon";
import {
  SEARCH_KIND_LABELS,
  SEARCH_SCOPES,
  safeSearchPath,
  searchGlobal,
  type SearchScope,
} from "../lib/globalSearchApi";
import "./globalSearch.css";

export function GlobalSearchButton({
  onOpen,
  compact = false,
}: {
  onOpen: () => void;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      className={`global-search-launch${compact ? " global-search-launch--compact" : ""}`}
      aria-label="Globale Suche öffnen"
      title="Alles suchen (Strg+K / ⌘K)"
      onClick={onOpen}
    >
      <NavIcon name="search" className="global-search-icon" />
      {!compact && (
        <>
          <span>Alles suchen</span>
          <kbd>Strg K</kbd>
        </>
      )}
    </button>
  );
}

interface GlobalSearchProps {
  token: string;
  householdId: string;
  userId?: string;
  onClose: () => void;
}

/** Wird bei jedem Haushaltswechsel neu eingehängt; keine alten Treffer übernehmen. */
export function GlobalSearch({ token, householdId, userId, onClose }: GlobalSearchProps) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const currentQuery = query.trim();
  const canSearch = currentQuery.length >= 2 && currentQuery.length <= 100;
  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const active = canSearch && currentQuery === debounced;
  const search = useQuery({
    queryKey: ["global-search", userId, householdId, scope, debounced],
    queryFn: ({ signal }) => searchGlobal(token, householdId, debounced, scope, signal),
    enabled: active,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const groups =
    active && search.data?.query === currentQuery && search.data.scope === scope
      ? search.data.groups
          .map((group) => ({
            ...group,
            hits: group.items.flatMap((hit) => {
              const path = safeSearchPath(hit);
              return path && hit.kind === group.kind ? [{ ...hit, path }] : [];
            }),
          }))
          .filter((group) => group.hits.length)
      : [];
  const first = groups[0]?.hits[0];

  function inputKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" && first) {
      event.preventDefault();
      listRef.current?.querySelector<HTMLAnchorElement>("a.global-search-hit")?.focus();
    } else if (event.key === "Enter" && first && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onClose();
      navigate(first.path);
    }
  }

  return (
    <Modal title="Alles suchen" onClose={onClose} size="wide" className="global-search-panel">
      <div className="global-search-fields">
        <label>
          Suchbegriff
          <input
            ref={inputRef}
            className="form-input"
            type="search"
            value={query}
            placeholder="z. B. Stadtwerke, Hausbau, ein Rezept …"
            onChange={(event) => setQuery(event.target.value)}
            maxLength={100}
            onKeyDown={inputKeys}
          />
        </label>
        <label>
          Bereich
          <select
            className="form-input"
            value={scope}
            onChange={(event) => setScope(event.target.value as SearchScope)}
          >
            {Object.entries(SEARCH_SCOPES).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div
        ref={listRef}
        className="global-search-results"
        aria-live="polite"
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const links = Array.from(
            listRef.current?.querySelectorAll<HTMLAnchorElement>("a.global-search-hit") ?? [],
          );
          const index = links.indexOf(document.activeElement as HTMLAnchorElement);
          if (index < 0) return;
          event.preventDefault();
          if (event.key === "ArrowUp" && index === 0) inputRef.current?.focus();
          else links[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
        }}
      >
        {!canSearch && <p className="global-search-message">Gib mindestens zwei Zeichen ein.</p>}
        {canSearch && (!active || search.isFetching) && !groups.length && (
          <p className="global-search-message" role="status">
            Suche …
          </p>
        )}
        {active && search.isError && (
          <p role="alert" className="global-search-error">
            Suche momentan nicht verfügbar.{" "}
            <button className="btn-secondary" type="button" onClick={() => void search.refetch()}>
              Erneut versuchen
            </button>
          </p>
        )}
        {active && search.isSuccess && !search.isFetching && !groups.length && (
          <p className="global-search-message">Keine Treffer in diesem Bereich.</p>
        )}
        {groups.map((group) => (
          <section key={group.kind} className="global-search-group">
            <h3>{SEARCH_KIND_LABELS[group.kind]}</h3>
            <ul>
              {group.hits.map((hit) => (
                <li key={hit.path}>
                  <Link className="global-search-hit" to={hit.path} onClick={onClose}>
                    <span>{hit.title}</span>
                    {hit.subtitle && <small>{hit.subtitle}</small>}
                  </Link>
                </li>
              ))}
            </ul>
            {group.has_more && (
              <small className="global-search-more">Weitere Treffer: Suchbegriff eingrenzen.</small>
            )}
          </section>
        ))}
      </div>
      <footer className="global-search-footer">
        Private Erstattungsunterlagen bleiben in{" "}
        <Link to="/erstattungen" onClick={onClose}>
          Erstattungen
        </Link>{" "}
        geschützt.
      </footer>
    </Modal>
  );
}
