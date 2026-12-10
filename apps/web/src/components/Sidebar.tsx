import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { NavLink } from "react-router-dom";
import { footerNavItems, navGroups, type NavItem } from "../nav";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { getOverviewReport } from "../lib/api";
import { listOpenPayments, openPaymentsKey } from "../lib/openPaymentsApi";
import { AiTaskQueueChip } from "./AiTaskQueueChip";
import { NavIcon } from "./NavIcon";
import { GlobalSearchButton } from "./GlobalSearch";
import { designwahl } from "../styles/design";

interface SidebarProps {
  onNavigate?: () => void;
  onOpenAiTasks: () => void;
  onOpenSearch?: () => void;
  theaPill?: { visible: boolean; onToggle: () => void };
}

export function Sidebar({ onNavigate, onOpenAiTasks, onOpenSearch, theaPill }: SidebarProps) {
  const { session, signOut } = useAuth();
  const { households, selectedHouseholdId, selectHousehold } = useHousehold();
  const [filterQuery, setFilterQuery] = useState("");

  const token = session?.access_token;
  const householdId = selectedHouseholdId ?? "";

  const { data: overviewReport } = useQuery({
    queryKey: ["overview-report", householdId],
    queryFn: () => getOverviewReport(token!, householdId),
    enabled: Boolean(token && householdId),
  });

  const openReviewCount = overviewReport?.open_review_count ?? 0;

  // Zähler an "Offene Zahlungen": überfällig plus in den nächsten 7 Tagen
  // fällig. Gleicher Schlüssel wie die Seite - deren Änderungen zählen sofort.
  const { data: openPayments } = useQuery({
    queryKey: openPaymentsKey(householdId),
    queryFn: () => listOpenPayments(token!, householdId),
    enabled: Boolean(token && householdId),
    retry: false,
  });
  const duePaymentCount =
    (openPayments?.summary.overdue_count ?? 0) + (openPayments?.summary.due_soon_count ?? 0);

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFilterQuery(e.target.value.toLowerCase());
  };

  const matchesFilter = (item: NavItem) => item.label.toLowerCase().includes(filterQuery);
  const visibleFooterItems = footerNavItems.filter(matchesFilter);

  const renderNavItem = (item: NavItem) => {
    const pill = item.path === "/assistent" ? theaPill : undefined;

    return (
      <li key={item.path} className={pill ? "sidebar-item--thea" : undefined}>
        <NavLink
          to={item.path}
          end={item.path === "/"}
          onClick={onNavigate}
          data-testid={`nav-${item.path === "/" ? "home" : item.path.slice(1).replaceAll("/", "-")}`}
          className={({ isActive }) =>
            isActive ? "sidebar-link sidebar-link--active" : "sidebar-link"
          }
        >
          <span className="sidebar-link-content">
            <NavIcon name={item.icon} className="sidebar-link-icon" />
            <span>{item.label}</span>
          </span>
          {item.path === "/review" && openReviewCount > 0 && (
            <span className="status-badge status-badge--warning sidebar-link-badge">
              {openReviewCount}
            </span>
          )}
          {item.path === "/zahlungen" && duePaymentCount > 0 && (
            <span
              className="status-badge status-badge--warning sidebar-link-badge"
              title="Überfällig oder in den nächsten 7 Tagen fällig"
            >
              {duePaymentCount}
            </span>
          )}
        </NavLink>
        {pill && (
          <button
            type="button"
            role="switch"
            className="sidebar-thea-pill-switch"
            aria-label="Thea-Pille anzeigen"
            aria-checked={pill.visible}
            title={pill.visible ? "Thea-Pille ausblenden" : "Thea-Pille einblenden"}
            onClick={pill.onToggle}
          >
            Pille
            <span className="sidebar-thea-pill-switch__track" aria-hidden="true" />
          </button>
        )}
      </li>
    );
  };

  return (
    <aside className="sidebar" data-testid="app-sidebar">
      {/* Brand & Theme Header */}
      <div className="sidebar-brand">
        <div className="sidebar-brand-title">
          <span className="sidebar-brand-name">Finanzplaner</span>
        </div>
        {/* ◐ oeffnet das Designfenster mit allen Designs (public/designkasten/
            designwahl.js); aria-expanded fuehrt das Fenster selbst nach. */}
        <button
          type="button"
          className="design-toggle"
          onClick={(event) => designwahl()?.umschalten(event.currentTarget)}
          disabled={designwahl() === null}
          aria-label="Design wählen"
          aria-haspopup="menu"
          aria-expanded="false"
          title="Design wählen"
          data-testid="design-toggle"
        >
          <span aria-hidden="true">◐</span>
        </button>
      </div>

      {/* Household Selector Card */}
      {session && households.length > 0 && (
        <div className="sidebar-household">
          {households.length > 1 ? (
            <select
              className="household-select"
              value={selectedHouseholdId ?? ""}
              onChange={(event) => selectHousehold(event.target.value)}
              aria-label="Haushalt wechseln"
              data-testid="household-select"
            >
              {households.map((household) => (
                <option key={household.household_id} value={household.household_id}>
                  {household.name}
                </option>
              ))}
            </select>
          ) : (
            <div className="household-single">
              <span className="household-avatar">{households[0]?.name?.charAt(0) ?? "H"}</span>
              <span className="household-name">{households[0]?.name}</span>
            </div>
          )}
        </div>
      )}

      {/* Quick Search / Filter Input */}
      {onOpenSearch && <GlobalSearchButton onOpen={onOpenSearch} />}
      <div className="sidebar-search">
        <NavIcon name="search" className="sidebar-search-icon" />
        <input
          type="text"
          className="sidebar-search-input"
          placeholder="Menüpunkt suchen"
          value={filterQuery}
          onChange={handleSearchChange}
          aria-label="Navigation filtern"
        />
        {filterQuery && (
          <button
            type="button"
            className="sidebar-search-clear"
            onClick={() => setFilterQuery("")}
            aria-label="Filter zurücksetzen"
          >
            ×
          </button>
        )}
      </div>

      {/* Main Navigation */}
      <nav
        className={filterQuery ? "sidebar-nav sidebar-nav--filtered" : "sidebar-nav"}
        aria-label="Hauptnavigation"
      >
        <div className="sidebar-nav-scroll">
          {navGroups.map((group) => {
            const headingId = `sidebar-nav-group-${group.id}`;
            const filteredItems = group.items.filter(matchesFilter);
            if (filteredItems.length === 0) return null;

            return (
              <section className="sidebar-nav-group" key={group.id}>
                <h2 className="sidebar-nav-group-title" id={headingId}>
                  <span>{group.label}</span>
                </h2>
                <ul aria-labelledby={headingId}>{filteredItems.map(renderNavItem)}</ul>
              </section>
            );
          })}
        </div>
        {visibleFooterItems.length > 0 && (
          <ul className="sidebar-nav-utilities">{visibleFooterItems.map(renderNavItem)}</ul>
        )}
      </nav>

      {/* Footer Telemetry & User Session */}
      <div className="sidebar-footer">
        <AiTaskQueueChip onOpen={onOpenAiTasks} />

        {session && (
          <button type="button" className="sidebar-logout" onClick={() => void signOut()}>
            Abmelden
          </button>
        )}
      </div>
    </aside>
  );
}
