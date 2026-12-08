import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { NavIcon } from "../NavIcon";
import { buildCollectionTree, filterTree, type CollectionNode } from "../../lib/collectionTree";
import type { DocumentCollection } from "../../lib/documentsApi";
import "./collectionTree.css";

interface CollectionTreeBaseProps {
  collections: readonly DocumentCollection[];
  /** Beschriftung des Baums für Screenreader. */
  label: string;
  /** Zählt je Akte (z. B. Belege im Browser); sonst total_count des Servers. */
  counts?: ReadonlyMap<string, number>;
  /** Filtertext (Name); Vorfahren der Treffer bleiben sichtbar. */
  filter?: string;
  /** Zusätzliche Einträge oben (z. B. „Alle Belege“). */
  extraItems?: { id: string; label: string; count?: number }[];
  emptyText?: string;
}

interface NavigateProps extends CollectionTreeBaseProps {
  mode: "navigate";
  selectedId: string | null;
  onSelect: (id: string) => void;
}

interface CheckProps extends CollectionTreeBaseProps {
  mode: "check";
  checkedIds: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** Nur diese Akten lassen sich anhaken (z. B. manuelle). */
  isCheckable?: (collection: DocumentCollection) => boolean;
}

type CollectionTreeProps = NavigateProps | CheckProps;

interface VisibleItem {
  id: string;
  level: number;
  node: CollectionNode | null;
  label: string;
  count: number | undefined;
  parentId: string | null;
}

/**
 * Akten als WAI-ARIA-Baum: Pfeiltasten bewegen, ←/→ klappen, Enter/Leertaste
 * wählt (navigate) oder hakt an (check), Pos1/Ende springen.
 */
export function CollectionTree(props: CollectionTreeProps) {
  const { collections, label, counts, filter = "", extraItems = [], emptyText } = props;
  const roots = useMemo(() => buildCollectionTree(collections), [collections]);
  const filtered = useMemo(() => filterTree(roots, filter), [roots, filter]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [focusId, setFocusId] = useState<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLLIElement>());
  const filtering = filter.trim().length > 0;

  const visible = useMemo(() => {
    const items: VisibleItem[] = extraItems.map((item) => ({
      id: item.id,
      level: 1,
      node: null,
      label: item.label,
      count: item.count,
      parentId: null,
    }));
    const walk = (nodes: readonly CollectionNode[], parentId: string | null) => {
      for (const node of nodes) {
        const id = node.collection.id;
        items.push({
          id,
          level: node.depth + 1,
          node,
          label: node.collection.name,
          count: counts
            ? (counts.get(id) ?? 0)
            : (node.collection.total_count ?? node.collection.document_count),
          parentId,
        });
        if (node.children.length && (filtering || !collapsed.has(id))) walk(node.children, id);
      }
    };
    walk(filtered, null);
    return items;
  }, [extraItems, filtered, counts, collapsed, filtering]);

  const selectedId = props.mode === "navigate" ? props.selectedId : null;
  const activeId =
    (focusId && visible.some((item) => item.id === focusId) ? focusId : null) ??
    (selectedId && visible.some((item) => item.id === selectedId) ? selectedId : null) ??
    visible[0]?.id ??
    null;

  const focusItem = (id: string | undefined) => {
    if (!id) return;
    setFocusId(id);
    itemRefs.current.get(id)?.focus();
  };
  const toggleCollapsed = (id: string, open?: boolean) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      const isOpen = !next.has(id);
      if ((open ?? !isOpen) === true) next.delete(id);
      else next.add(id);
      return next;
    });
  const activate = (item: VisibleItem) => {
    if (props.mode === "navigate") props.onSelect(item.id);
    else if (item.node && (props.isCheckable?.(item.node.collection) ?? true))
      props.onToggle(item.id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, item: VisibleItem) => {
    const index = visible.findIndex((entry) => entry.id === item.id);
    const hasChildren = Boolean(item.node?.children.length);
    const open = hasChildren && (filtering || !collapsed.has(item.id));
    switch (event.key) {
      case "ArrowDown":
        focusItem(visible[index + 1]?.id);
        break;
      case "ArrowUp":
        focusItem(visible[index - 1]?.id);
        break;
      case "Home":
        focusItem(visible[0]?.id);
        break;
      case "End":
        focusItem(visible[visible.length - 1]?.id);
        break;
      case "ArrowRight":
        if (hasChildren && !open) toggleCollapsed(item.id, true);
        else if (open) focusItem(visible[index + 1]?.id);
        break;
      case "ArrowLeft":
        if (open && !filtering) toggleCollapsed(item.id, false);
        else focusItem(item.parentId ?? undefined);
        break;
      case "Enter":
      case " ":
        activate(item);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  if (!visible.length)
    return <p className="collection-tree-empty documents-muted">{emptyText ?? "Keine Akten."}</p>;

  return (
    <ul
      className="collection-tree"
      role="tree"
      aria-label={label}
      aria-multiselectable={props.mode === "check" || undefined}
    >
      {visible.map((item) => {
        const collection = item.node?.collection;
        const hasChildren = Boolean(item.node?.children.length);
        const open = hasChildren && (filtering || !collapsed.has(item.id));
        const checkable =
          props.mode === "check" && collection ? (props.isCheckable?.(collection) ?? true) : false;
        const checked = props.mode === "check" ? props.checkedIds.has(item.id) : undefined;
        const selected = props.mode === "navigate" ? props.selectedId === item.id : undefined;
        return (
          <li
            key={item.id}
            ref={(element) => {
              if (element) itemRefs.current.set(item.id, element);
              else itemRefs.current.delete(item.id);
            }}
            role="treeitem"
            aria-level={item.level}
            aria-expanded={hasChildren ? open : undefined}
            aria-selected={props.mode === "navigate" ? selected : undefined}
            aria-checked={props.mode === "check" && checkable ? checked : undefined}
            aria-disabled={props.mode === "check" && !checkable ? true : undefined}
            tabIndex={item.id === activeId ? 0 : -1}
            className={[
              "collection-tree-item",
              selected ? "is-selected" : "",
              props.mode === "check" && !checkable ? "is-disabled" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={{ paddingInlineStart: `${(item.level - 1) * 1.1 + 0.25}rem` }}
            onKeyDown={(event) => onKeyDown(event, item)}
            onFocus={(event) => {
              if (event.target === event.currentTarget) setFocusId(item.id);
            }}
            onClick={(event) => {
              event.stopPropagation();
              setFocusId(item.id);
              activate(item);
            }}
          >
            <span className="collection-tree-row">
              {hasChildren ? (
                <button
                  type="button"
                  className="collection-tree-twisty"
                  tabIndex={-1}
                  aria-hidden="true"
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!filtering) toggleCollapsed(item.id);
                  }}
                >
                  {open ? "▾" : "▸"}
                </button>
              ) : (
                <span className="collection-tree-twisty" aria-hidden="true" />
              )}
              {props.mode === "check" && (
                <input
                  type="checkbox"
                  className="collection-tree-check"
                  tabIndex={-1}
                  aria-hidden="true"
                  checked={Boolean(checked)}
                  disabled={!checkable}
                  readOnly
                />
              )}
              <NavIcon
                name={collection?.health_person_id ? "lock" : "folder"}
                className="documents-icon collection-tree-icon"
              />
              <span className="collection-tree-name">{item.label}</span>
              {collection?.health_person_id && (
                <span className="collection-tree-badge" title="Private Akte">
                  privat · {collection.health_person_name ?? "Person"}
                </span>
              )}
              {collection?.kind === "smart" && (
                <span className="collection-tree-badge" title="Intelligente Akte">
                  intelligent
                </span>
              )}
              {collection?.origin === "ai" && (
                <span
                  className="collection-tree-badge collection-tree-badge--ai"
                  title="Von der KI angelegt"
                >
                  KI
                </span>
              )}
              {collection?.reimbursement_source && (
                <span className="collection-tree-badge" title="Quelle für Erstattungen">
                  Erstattungen
                </span>
              )}
              {item.count !== undefined && (
                <span
                  className="collection-tree-count"
                  aria-label={`${item.count} ${item.count === 1 ? "Dokument" : "Dokumente"}`}
                >
                  {item.count}
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
