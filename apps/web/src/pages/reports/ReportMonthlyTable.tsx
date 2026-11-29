import {
  Fragment,
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import type { AnalyticsResult } from "../../lib/types";
import type { MonthlyPivot, MonthlyPivotRow, ReportMonth } from "./reportPivots";
import "./reportMonthlyTable.css";

export type MonthlyCellClick = (row: MonthlyPivotRow, month: ReportMonth) => void;

function measureMonth(
  scroll: HTMLDivElement,
  label: HTMLTableCellElement,
  cell: HTMLTableCellElement,
) {
  const scrollStart = scroll.getBoundingClientRect().left + scroll.clientLeft;
  const left = Math.max(scrollStart, label.getBoundingClientRect().right);
  let right = scrollStart + scroll.clientWidth;
  const summaries = label.parentElement?.querySelectorAll(".report-monthly-table__summary") ?? [];
  for (const summary of summaries) {
    const style = getComputedStyle(summary);
    if (style.position === "sticky" && style.right !== "auto") {
      right = Math.min(right, summary.getBoundingClientRect().left);
    }
  }

  const bounds = cell.getBoundingClientRect();
  const visibleWidth = Math.max(0, Math.min(bounds.right, right) - Math.max(bounds.left, left));
  const offset =
    right <= left
      ? 0
      : bounds.left < left || bounds.width > right - left
        ? bounds.left - left
        : Math.max(0, bounds.right - right);
  return { visibleWidth, offset };
}

function activateOnKeyboard(event: KeyboardEvent<HTMLElement>, action: () => void) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  action();
}

function amount(value: number | null | undefined, populated = false, empty = "·") {
  return value === null || value === undefined || (value === 0 && !populated)
    ? empty
    : formatMinorUnitsAsEuro(value);
}

function deviationLevel(
  row: MonthlyPivotRow,
  value: number | null | undefined,
): string | undefined {
  if (!value || row.values === undefined) return undefined;
  const populated = Object.values(row.values).filter((entry): entry is number => Boolean(entry));
  if (populated.length < 2) return undefined;
  const baseline = populated.reduce((sum, entry) => sum + Math.abs(entry), 0) / populated.length;
  return Math.abs(value) >= baseline * 1.6 ? "high" : undefined;
}

export function ReportLimitNotice({ result }: { result: AnalyticsResult }) {
  if (!result.truncated && (result.applied_limits?.length ?? 0) === 0) return null;
  const limits = (result.applied_limits ?? [])
    .map((limit) => `${limit.kind}: ${limit.limit}`)
    .join(" · ");
  return (
    <p className="report-limit-notice" role="status">
      Die Serverantwort ist begrenzt{limits ? ` (${limits})` : ""}. Angezeigt werden alle
      zurückgegebenen Zeilen; die Auswertung ist nicht vollständig.
    </p>
  );
}

export function ReportTableScrollHint() {
  return (
    <p className="report-table-scroll-hint">
      <span aria-hidden="true">↔</span> Tabelle seitlich scrollen für weitere Spalten
    </p>
  );
}

export function ReportMonthlyTable({
  pivot,
  labelHeader,
  rows = pivot.rows,
  renderLabel,
  renderAfterRow,
  onCellClick,
  showShare = false,
  showCount = true,
  showFooter = true,
  tone = "expense",
  ariaLabel,
}: {
  pivot: MonthlyPivot;
  labelHeader: string;
  rows?: MonthlyPivotRow[];
  renderLabel?: (row: MonthlyPivotRow) => ReactNode;
  renderAfterRow?: (row: MonthlyPivotRow, columnCount: number) => ReactNode;
  onCellClick?: MonthlyCellClick;
  showShare?: boolean;
  showCount?: boolean;
  showFooter?: boolean;
  tone?: "expense" | "signed" | "neutral";
  ariaLabel: string;
}) {
  const scrollId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLTableCellElement>(null);
  const lastMonthRef = useRef<HTMLTableCellElement>(null);
  const selection = useRef<{ cell: HTMLTableCellElement; visibleWidth: number } | null>(null);
  const selectEnabled = Boolean(onCellClick);
  const summaryCount = 2 + Number(showShare) + Number(showCount);
  const columnCount = 1 + pivot.months.length + summaryCount;
  const lastMonthKey = pivot.months.at(-1)?.key;
  const toneClass = (value: number) => {
    if (tone === "neutral") return "";
    if (tone === "expense") return value < 0 ? "transaction-amount--negative" : "";
    return value > 0
      ? "transaction-amount--positive"
      : value < 0
        ? "transaction-amount--negative"
        : "";
  };

  useEffect(() => {
    const scroll = scrollRef.current;
    const label = labelRef.current;
    if (!selectEnabled || !scroll || !label || typeof ResizeObserver === "undefined") return;

    let width = scroll.clientWidth;
    const updateVisibility = () => {
      const picked = selection.current;
      if (picked && width === scroll.clientWidth && scroll.contains(picked.cell)) {
        picked.visibleWidth = measureMonth(scroll, label, picked.cell).visibleWidth;
      }
    };

    const resize = new ResizeObserver(() => {
      if (width === scroll.clientWidth) return;
      width = scroll.clientWidth;
      const picked = selection.current;
      if (!picked || !scroll.contains(picked.cell)) return;

      const current = measureMonth(scroll, label, picked.cell);
      if (current.visibleWidth < picked.visibleWidth - 0.5 && Math.abs(current.offset) > 0.5) {
        scroll.scrollLeft += current.offset;
      }
      updateVisibility();
    });
    resize.observe(scroll);
    scroll.addEventListener("scroll", updateVisibility, { passive: true });
    return () => {
      resize.disconnect();
      scroll.removeEventListener("scroll", updateVisibility);
    };
  }, [selectEnabled]);

  function showBookings(cell: HTMLTableCellElement, row: MonthlyPivotRow, month: ReportMonth) {
    const scroll = scrollRef.current;
    const label = labelRef.current;
    if (scroll && label) {
      selection.current = { cell, visibleWidth: measureMonth(scroll, label, cell).visibleWidth };
    }
    onCellClick?.(row, month);
  }

  function showLastMonth() {
    const scroll = scrollRef.current;
    const month = lastMonthRef.current;
    const label = labelRef.current;
    if (!scroll || !month || !label) return;
    const offset = month.getBoundingClientRect().left - label.getBoundingClientRect().right;
    scroll.scrollLeft += offset;
  }

  return (
    <div className="report-table-shell report-table-shell--months">
      <div className="report-month-toolbar">
        <p className="report-month-toolbar__hint">
          Seitlich scrollen{onCellClick && " · Betrag öffnet Buchungen"}
        </p>
        {pivot.months.length > 1 && (
          <div className="report-month-toolbar__actions" role="group" aria-label="Monate">
            <button
              type="button"
              className="btn-secondary"
              aria-controls={scrollId}
              onClick={() => {
                if (scrollRef.current) scrollRef.current.scrollLeft = 0;
              }}
            >
              Erster Monat
            </button>
            <button
              type="button"
              className="btn-secondary"
              aria-controls={scrollId}
              onClick={showLastMonth}
            >
              Letzter Monat
            </button>
          </div>
        )}
      </div>
      <div
        id={scrollId}
        ref={scrollRef}
        className="report-table-scroll"
        tabIndex={0}
        role="region"
        aria-label={`${ariaLabel}, seitlich scrollbar`}
      >
        <table
          className="report-monthly-table"
          aria-label={ariaLabel}
          style={
            {
              "--report-count-width": showCount ? "52px" : "0px",
              "--report-share-width": showShare ? "72px" : "0px",
            } as CSSProperties
          }
        >
          <thead>
            <tr>
              <th ref={labelRef} className="report-monthly-table__label" scope="col">
                {labelHeader}
              </th>
              {pivot.months.map((month) => (
                <th
                  key={month.key}
                  ref={month.key === lastMonthKey ? lastMonthRef : undefined}
                  data-report-month={month.key}
                  className={`report-monthly-table__month ${month.isCurrent ? "report-monthly-table__month--current" : ""}`}
                  scope="col"
                >
                  <span>{month.label}</span>
                  {month.isCurrent && <small>laufend</small>}
                </th>
              ))}
              <th className="report-monthly-table__summary report-monthly-table__average">
                Ø / Monat
              </th>
              <th className="report-monthly-table__summary report-monthly-table__sum">Summe</th>
              {showShare && (
                <th className="report-monthly-table__summary report-monthly-table__share">
                  Anteil
                </th>
              )}
              {showCount && (
                <th className="report-monthly-table__summary report-monthly-table__count">#</th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <Fragment key={row.identityKey}>
                <tr
                  className={`report-monthly-table__row ${row.identityKey.startsWith("group:") ? "report-monthly-table__row--group" : ""}`}
                >
                  <th className="report-monthly-table__label" scope="row">
                    {renderLabel ? renderLabel(row) : row.label}
                  </th>
                  {pivot.months.map((month) => {
                    const value = row.values[month.key];
                    const hasBookings = (row.counts[month.key] ?? 0) > 0;
                    const clickable = hasBookings && Boolean(onCellClick);
                    return (
                      <td
                        key={month.key}
                        className={`report-monthly-table__value ${month.isCurrent ? "report-monthly-table__value--current" : ""} ${clickable ? "report-monthly-table__value--clickable" : ""} ${toneClass(value ?? 0)}`}
                        data-deviation={deviationLevel(row, value)}
                        role={clickable ? "button" : undefined}
                        tabIndex={clickable ? 0 : undefined}
                        aria-label={
                          clickable
                            ? `${row.label}, ${month.label}: ${amount(value, true)} anzeigen`
                            : undefined
                        }
                        onClick={
                          clickable
                            ? (event) => showBookings(event.currentTarget, row, month)
                            : undefined
                        }
                        onKeyDown={
                          clickable
                            ? (event) =>
                                activateOnKeyboard(event, () =>
                                  showBookings(event.currentTarget, row, month),
                                )
                            : undefined
                        }
                      >
                        {amount(value, hasBookings)}
                      </td>
                    );
                  })}
                  <td
                    className={`report-monthly-table__summary report-monthly-table__average ${toneClass(row.average)}`}
                  >
                    {amount(row.average, row.count > 0)}
                  </td>
                  <td
                    className={`report-monthly-table__summary report-monthly-table__sum ${toneClass(row.sum)}`}
                  >
                    {amount(row.sum, row.count > 0)}
                  </td>
                  {showShare && (
                    <td className="report-monthly-table__summary report-monthly-table__share">
                      {row.share > 0 ? `${(row.share * 100).toFixed(1)} %` : "·"}
                    </td>
                  )}
                  {showCount && (
                    <td className="report-monthly-table__summary report-monthly-table__count">
                      {row.count || "·"}
                    </td>
                  )}
                </tr>
                {renderAfterRow?.(row, columnCount)}
              </Fragment>
            ))}
          </tbody>
          {showFooter && (
            <tfoot>
              <tr>
                <th className="report-monthly-table__label" scope="row">
                  Summe (alle)
                </th>
                {pivot.months.map((month) => (
                  <td
                    key={month.key}
                    className={`report-monthly-table__value ${toneClass(pivot.monthTotals[month.key] ?? 0)}`}
                  >
                    {amount(
                      pivot.monthTotals[month.key],
                      pivot.rows.some((row) => (row.counts[month.key] ?? 0) > 0),
                    )}
                  </td>
                ))}
                <td
                  className={`report-monthly-table__summary report-monthly-table__average ${toneClass(pivot.average)}`}
                >
                  {amount(pivot.average, pivot.count > 0)}
                </td>
                <td
                  className={`report-monthly-table__summary report-monthly-table__sum ${toneClass(pivot.sum)}`}
                >
                  {amount(pivot.sum, pivot.count > 0)}
                </td>
                {showShare && (
                  <td className="report-monthly-table__summary report-monthly-table__share">
                    100 %
                  </td>
                )}
                {showCount && (
                  <td className="report-monthly-table__summary report-monthly-table__count">
                    {pivot.count || "·"}
                  </td>
                )}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
