import { DocumentCollectionMembership } from "../documents/DocumentCollectionMembership";
import "./reimbursementCollections.css";

/**
 * Akten eines Belegs im Inspektor. Ändert sich die Zugehörigkeit hier, lädt
 * DocumentCollectionMembership auch die Belegliste neu - sonst stimmten
 * Akten-Filter und Zahlen nicht mehr.
 */
export function ReceiptCollections({
  householdDocumentId,
  insuredPersonId,
}: {
  householdDocumentId: string;
  insuredPersonId: string;
}) {
  return (
    <div className="reimbursement-inspector-collections">
      <DocumentCollectionMembership
        documentId={householdDocumentId}
        healthPersonId={insuredPersonId}
      />
    </div>
  );
}
