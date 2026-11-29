import { useState, type FormEvent } from "react";
import {
  reimbursementFolderError,
  type ReimbursementFolder,
  type ReimbursementFolderList,
} from "../../lib/reimbursementFoldersApi";
import type { ReimbursementDocumentView } from "../../pages/ReimbursementsPage";
import { HealthFolderTheaButton } from "./HealthFolderTheaButton";

export interface ReimbursementFolderState {
  data?: ReimbursementFolderList;
  loading: boolean;
  error: boolean;
  refresh: () => void;
  payerNames?: string[];
  create: (personId: string, name: string, payerName?: string) => Promise<ReimbursementFolder>;
  rename: (folderId: string, name: string, payerName?: string) => Promise<ReimbursementFolder>;
  remove: (folderId: string) => Promise<void>;
  membership: (folderId: string, documentId: string, add: boolean) => Promise<void>;
}

export function ReimbursementFolders({
  state,
  folders,
  selectedFolder,
  selectFolder,
  documents,
  personNames,
  personId,
}: {
  state: ReimbursementFolderState;
  folders: ReimbursementFolder[];
  selectedFolder: ReimbursementFolder | null;
  selectFolder: (id: string | null) => void;
  documents: ReimbursementDocumentView[];
  personNames: ReadonlyMap<string, string>;
  personId: string;
}) {
  const [mode, setMode] = useState<"create" | "rename" | "manage" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"manual" | "smart">("manual");
  const [payerName, setPayerName] = useState("");
  const [chosenPerson, setChosenPerson] = useState("");
  const [addId, setAddId] = useState("");
  const [removeId, setRemoveId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manageable = (state.data?.manageable_person_ids ?? []).filter(
    (id) => personNames.has(id) && (personId === "all" || id === personId),
  );
  const canManageSelected = selectedFolder && manageable.includes(selectedFolder.insured_person_id);
  const effectivePerson = manageable.includes(chosenPerson) ? chosenPerson : (manageable[0] ?? "");
  const memberIds = selectedFolder?.document_ids ?? [];
  const related = documents.filter(
    (item) => item.insured_person_id === selectedFolder?.insured_person_id,
  );
  const candidates = related.filter((item) => !memberIds.includes(item.id));
  const members = related.filter((item) => memberIds.includes(item.id));

  function close() {
    setMode(null);
    setError(null);
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(reimbursementFolderError(e));
    } finally {
      setBusy(false);
    }
  }

  function choose(id: string) {
    close();
    setAddId("");
    setRemoveId("");
    selectFolder(id || null);
  }

  function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || (kind === "smart" && !payerName.trim())) return;
    void run(async () => {
      if (mode === "create" && effectivePerson) {
        const folder = await (kind === "smart"
          ? state.create(effectivePerson, name.trim(), payerName.trim())
          : state.create(effectivePerson, name.trim()));
        choose(folder.id);
      } else if (mode === "rename" && selectedFolder && canManageSelected) {
        if (kind === "smart") await state.rename(selectedFolder.id, name.trim(), payerName.trim());
        else await state.rename(selectedFolder.id, name.trim());
        close();
      }
    });
  }

  if (state.loading && !state.data) return <p role="status">Private Ordner werden geladen …</p>;
  if (state.error && !state.data) {
    return (
      <div className="reimbursement-folder-bar">
        <span>Private Ordner konnten nicht geladen werden.</span>
        <button type="button" className="btn-secondary" onClick={state.refresh}>
          Erneut versuchen
        </button>
      </div>
    );
  }

  return (
    <section className="reimbursement-folders" aria-label="Private Ordner">
      <div className="reimbursement-folder-bar">
        <label>
          <span>Ordner</span>
          <select
            aria-label="Privaten Ordner auswählen"
            className="form-input"
            value={selectedFolder?.id ?? ""}
            onChange={(event) => choose(event.target.value)}
            disabled={busy}
          >
            <option value="">Alle Dokumente</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
                {folder.kind === "smart" ? " (Automatisch)" : ""}
                {personId === "all"
                  ? ` · ${personNames.get(folder.insured_person_id) ?? "Person"}`
                  : ""}{" "}
                ({folder.document_count ?? folder.document_ids.length})
              </option>
            ))}
          </select>
        </label>
        {manageable.length > 0 && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              setName("");
              setKind("manual");
              setPayerName("");
              setChosenPerson(effectivePerson);
              setError(null);
              setMode("create");
            }}
          >
            + Neuer Ordner
          </button>
        )}
        {selectedFolder && (
          <HealthFolderTheaButton folderId={selectedFolder.id} folderName={selectedFolder.name} />
        )}
        {canManageSelected && (
          <>
            {selectedFolder.kind !== "smart" && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                aria-expanded={mode === "manage"}
                onClick={() => {
                  setError(null);
                  setMode(mode === "manage" ? null : "manage");
                }}
              >
                Dokumente zuordnen
              </button>
            )}
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                setName(selectedFolder.name);
                setKind(selectedFolder.kind ?? "manual");
                setPayerName(selectedFolder.payer_name ?? "");
                setError(null);
                setMode("rename");
              }}
            >
              {selectedFolder.kind === "smart" ? "Regel bearbeiten" : "Umbenennen"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                setError(null);
                setMode("delete");
              }}
            >
              Ordner löschen
            </button>
          </>
        )}
      </div>
      {selectedFolder?.kind === "smart" && (
        <small>
          Automatisch: Kostenträger „{selectedFolder.payer_name}“. Nur bestätigte Angaben,
          zugehörige Bescheide oder eindeutig belegte Angaben zu bekannten Kostenträgern. Unklare
          Belege bleiben in „Alle Dokumente“.
        </small>
      )}
      {(mode === "create" || (mode === "rename" && canManageSelected)) && (
        <form className="reimbursement-folder-edit" onSubmit={submitName}>
          {mode === "create" && (
            <label>
              <span>Versicherte Person</span>
              <select
                className="form-input"
                value={effectivePerson}
                disabled={busy}
                onChange={(e) => setChosenPerson(e.target.value)}
              >
                {manageable.map((id) => (
                  <option key={id} value={id}>
                    {personNames.get(id)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === "create" && (
            <label>
              <span>Ordnertyp</span>
              <select
                className="form-input"
                value={kind}
                disabled={busy}
                onChange={(event) => setKind(event.target.value === "smart" ? "smart" : "manual")}
              >
                <option value="manual">Manuell</option>
                <option value="smart">Intelligent nach Kostenträger</option>
              </select>
            </label>
          )}
          <label>
            <span>Ordnername</span>
            <input
              className="form-input"
              autoComplete="off"
              maxLength={120}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy}
              placeholder="z. B. Barmenia"
            />
          </label>
          {kind === "smart" && (
            <label>
              <span>Kostenträger (genauer Name)</span>
              <input
                className="form-input"
                value={payerName}
                required
                maxLength={160}
                list="reimbursement-folder-payers"
                placeholder="z. B. Barmenia"
                disabled={busy}
                onChange={(event) => setPayerName(event.target.value)}
              />
              <datalist id="reimbursement-folder-payers">
                {(state.payerNames ?? []).map((payer) => (
                  <option key={payer} value={payer} />
                ))}
              </datalist>
            </label>
          )}
          <button
            className="btn-primary"
            disabled={
              busy ||
              !name.trim() ||
              (kind === "smart" && !payerName.trim()) ||
              (mode === "create" && !effectivePerson)
            }
          >
            {mode === "create" ? "Ordner anlegen" : "Speichern"}
          </button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={close}>
            Abbrechen
          </button>
        </form>
      )}
      {mode === "manage" &&
        canManageSelected &&
        selectedFolder &&
        selectedFolder.kind !== "smart" && (
          <div className="reimbursement-folder-edit">
            <label>
              <span>Vorhandenes Dokument hinzufügen</span>
              <select
                aria-label="Dokument zum Hinzufügen"
                className="form-input"
                value={addId}
                disabled={busy || !candidates.length}
                onChange={(e) => setAddId(e.target.value)}
              >
                <option value="">
                  {candidates.length
                    ? "Dokument auswählen"
                    : "Keine weiteren Dokumente dieser Person"}
                </option>
                {candidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.original_filename}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || !candidates.some((item) => item.id === addId)}
              onClick={() =>
                void run(async () => {
                  await state.membership(selectedFolder.id, addId, true);
                  setAddId("");
                })
              }
            >
              Hinzufügen
            </button>
            <label>
              <span>Aus Ordner entfernen</span>
              <select
                aria-label="Dokument zum Entfernen"
                className="form-input"
                value={removeId}
                disabled={busy || !members.length}
                onChange={(e) => setRemoveId(e.target.value)}
              >
                <option value="">
                  {members.length ? "Dokument auswählen" : "Ordner ist leer"}
                </option>
                {members.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.original_filename}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || !members.some((item) => item.id === removeId)}
              onClick={() =>
                void run(async () => {
                  await state.membership(selectedFolder.id, removeId, false);
                  setRemoveId("");
                })
              }
            >
              Entfernen
            </button>
            <small>Es wird nur die Ordnerzuordnung geändert. Das Original bleibt erhalten.</small>
          </div>
        )}
      {mode === "delete" && canManageSelected && selectedFolder && (
        <div
          className="reimbursement-folder-edit"
          role="group"
          aria-label="Ordner löschen bestätigen"
        >
          <strong>Ordner „{selectedFolder.name}“ löschen? Alle Originale bleiben erhalten.</strong>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await state.remove(selectedFolder.id);
                choose("");
              })
            }
          >
            Ja, Ordner löschen
          </button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={close}>
            Abbrechen
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="status-error">
          {error}
        </p>
      )}
    </section>
  );
}
