import { TheaPromptButton } from "../thea/TheaPromptButton";

/** Ein bearbeitbarer, privater Ordnerkontext; die Frage wird nicht automatisch gesendet. */
export function HealthFolderTheaButton({
  folderId,
  folderName,
}: {
  folderId: string;
  folderName: string;
}) {
  return (
    <TheaPromptButton
      question={`Nutze reimbursement_folder_documents ausschließlich für den privaten Ordner ${JSON.stringify(folderName)} (folder_id: ${folderId}). Gib mir eine Übersicht über die darin vorhandenen Belege, deren Typ, Datum und Bearbeitungsstand mit Verweisen. Nutze nur die freigegebenen Metadaten dieses Ordners; suche nicht außerhalb und erfinde keine Inhalte.`}
    >
      Thea fragen
    </TheaPromptButton>
  );
}
