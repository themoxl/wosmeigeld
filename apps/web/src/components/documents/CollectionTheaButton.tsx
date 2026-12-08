import { useContext } from "react";
import { TheaDraftContext } from "../thea/theaDraftContext";

interface CollectionTheaButtonProps {
  collectionId: string;
  collectionName: string;
}

/** Öffnet eine bearbeitbare Frage mit eindeutigem Ordner-Kontext, ohne sie zu senden. */
export function CollectionTheaButton({ collectionId, collectionName }: CollectionTheaButtonProps) {
  const askThea = useContext(TheaDraftContext);
  if (!askThea) return null;

  return (
    <button
      type="button"
      className="btn-secondary"
      onClick={() =>
        askThea(
          `Nutze ausschließlich die Akte ${JSON.stringify(collectionName)} samt Unterakten (collection_id: ${collectionId}). Was steht in den darin abgelegten Dokumenten? Gib mir eine Übersicht mit Quellen und Seitenzahlen. Wenn etwas fehlt, sag es offen und suche nicht außerhalb der Akte.`,
        )
      }
    >
      Thea fragen
    </button>
  );
}
