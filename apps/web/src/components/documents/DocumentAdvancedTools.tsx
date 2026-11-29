import { DocumentAutomation } from "./DocumentAutomation";
import { DocumentEmailImport } from "./DocumentEmailImport";
import { DocumentExport } from "./DocumentExport";
import { DocumentKnowledgeCapture } from "./DocumentKnowledgeCapture";
import { DocumentKnowledgeSearch } from "./DocumentKnowledgeSearch";
import type { DocumentCollection } from "../../lib/documentsApi";

/** Lazy loaded when the user opens the secondary toolbar. */
export default function DocumentAdvancedTools({
  collection,
  onOpenDocument,
}: {
  collection?: DocumentCollection;
  onOpenDocument: (id: string, page?: number) => void;
}) {
  const manual = collection?.kind === "manual" ? collection : undefined;
  return (
    <>
      <DocumentKnowledgeSearch collectionId={collection?.id} onOpenDocument={onOpenDocument} />
      <DocumentKnowledgeCapture
        collectionId={manual?.id}
        collectionName={manual?.name}
        onCreated={onOpenDocument}
      />
      <DocumentEmailImport
        collectionId={manual?.id}
        collectionName={manual?.name}
        onOpenDocument={onOpenDocument}
      />
      <DocumentAutomation />
      <DocumentExport collectionId={collection?.id} />
    </>
  );
}
