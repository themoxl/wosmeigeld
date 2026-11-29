import { useId } from "react";
import { MAPPING_FIELDS, type MappingDraft, type MappingFieldKey } from "../../lib/importPreview";
import "./sourceMappingTable.css";

interface SourceMappingTableProps {
  columns: readonly string[];
  rows: readonly { id: string; raw_data?: Record<string, unknown> | null }[];
  draft: MappingDraft;
  disabled?: boolean;
  onChange: (field: MappingFieldKey, column: string) => void;
}

/**
 * Shows the bank's columns as-is. Assigning a field here only edits the local
 * mapping draft; the caller retains responsibility for validation and reparse.
 */
export function SourceMappingTable({
  columns,
  rows,
  draft,
  disabled = false,
  onChange,
}: SourceMappingTableProps) {
  const headingId = useId();
  const instructionsId = useId();
  const sample = rows.slice(0, 5);
  const requiredFields = MAPPING_FIELDS.filter((field) => field.required);
  const assignedRequired = requiredFields.filter((field) =>
    columns.includes(draft[field.key] ?? ""),
  ).length;

  return (
    <section className="source-mapping" aria-labelledby={headingId}>
      <div className="source-mapping-heading">
        <div>
          <h4 id={headingId}>Dateispalten</h4>
          <p id={instructionsId} className="import-muted">
            Wählen Sie direkt im Spaltenkopf aus, welcher Buchungswert dort steht.
          </p>
        </div>
        <span
          className={`source-mapping-progress ${assignedRequired === requiredFields.length ? "is-complete" : ""}`}
          aria-live="polite"
        >
          {assignedRequired}/{requiredFields.length} Pflichtfelder zugeordnet
        </span>
      </div>
      {columns.length === 0 ? (
        <p className="source-mapping-empty">Noch keine Dateispalten verfügbar.</p>
      ) : (
        <>
          <div
            className="source-mapping-scroll"
            role="region"
            aria-label="Dateivorschau mit Spaltenzuordnung"
            tabIndex={0}
          >
            <table className="source-mapping-table" aria-describedby={instructionsId}>
              <thead>
                <tr>
                  {columns.map((column) => {
                    const mappedFields = MAPPING_FIELDS.filter(
                      (field) => draft[field.key] === column,
                    );
                    return (
                      <th
                        key={column}
                        scope="col"
                        className={mappedFields.length > 0 ? "is-mapped" : ""}
                      >
                        <span className="source-mapping-column-name" title={column}>
                          {column}
                        </span>
                        <div className="source-mapping-roles">
                          {mappedFields.length > 0 ? (
                            mappedFields.map((field) => (
                              <span key={field.key} className="source-mapping-role">
                                <span aria-hidden="true">✓</span> {field.label}
                              </span>
                            ))
                          ) : (
                            <span className="source-mapping-ignored">Nicht zugeordnet</span>
                          )}
                        </div>
                        <select
                          className="form-input source-mapping-select"
                          aria-label={`Spalte ${column} zuordnen`}
                          disabled={disabled}
                          value=""
                          onChange={(event) => {
                            const action = event.target.value;
                            if (!action) return;
                            const remove = action.startsWith("remove:");
                            const key = remove ? action.slice("remove:".length) : action;
                            const field = MAPPING_FIELDS.find((candidate) => candidate.key === key);
                            if (field) onChange(field.key, remove ? "" : column);
                          }}
                        >
                          <option value="">
                            {mappedFields.length > 0 ? "Zuordnung ändern" : "Zuordnen …"}
                          </option>
                          {MAPPING_FIELDS.map((field) => {
                            const isMapped = draft[field.key] === column;
                            const isMappedElsewhere = !!draft[field.key] && !isMapped;
                            return (
                              <option
                                key={field.key}
                                value={isMapped ? `remove:${field.key}` : field.key}
                              >
                                {field.label}
                                {field.required ? " (Pflicht)" : ""}
                                {isMapped
                                  ? " – entfernen"
                                  : isMappedElsewhere
                                    ? " – hierhin wechseln"
                                    : ""}
                              </option>
                            );
                          })}
                        </select>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {sample.map((row) => (
                  <tr key={row.id}>
                    {columns.map((column) => {
                      const value = String(row.raw_data?.[column] ?? "");
                      return (
                        <td key={column} title={value || undefined}>
                          {value || "—"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {sample.length === 0 && (
                  <tr>
                    <td colSpan={columns.length} className="source-mapping-empty">
                      Noch keine Beispielzeilen verfügbar.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="source-mapping-note import-muted">
            {columns.length} Spalten · {sample.length} Beispielzeilen. Bei Bedarf horizontal
            scrollen.
          </p>
        </>
      )}
    </section>
  );
}
