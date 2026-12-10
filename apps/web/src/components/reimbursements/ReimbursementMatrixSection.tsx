import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useFormatDate } from "../../hooks/useProfile";
import {
  acceptReimbursementSuggestions,
  chooseReimbursementPatients,
  fetchReimbursementDocumentFile,
  fetchReimbursementDocumentPage,
  getReimbursementExtraction,
  getReimbursementOverview,
  listReimbursementSuggestions,
  reimbursementErrorMessage,
  reimbursementOverviewQueryKey,
  reimbursementSuggestionsQueryKey,
  regroupReimbursementReceipts,
  rejectReimbursementSuggestion,
  revertReimbursementAuto,
  setReimbursementCaseChecks,
  setReimbursementCaseReview,
  type CheckReviewInput,
  type SuggestionDecision,
  type SuggestionReject,
} from "../../lib/reimbursementsApi";
import type { ReimbursementDocumentView } from "../../pages/ReimbursementsPage";
import {
  ReimbursementMatrix,
  type CheckReviewOptions,
  type MatrixDocument,
  type StatementRef,
} from "./ReimbursementMatrix";

/** Die Kette legt die Belege nach einer Neuzuordnung im Worker neu an: dann noch einmal laden. */
const REGROUP_REFRESH_MS = 3000;

/**
 * Datenanbindung der Prüfmatrix: Übersicht und Vorschläge laden, Urteile,
 * Abschlüsse und Zuordnungen schreiben, danach alle abhängigen Abfragen
 * auffrischen.
 */
export function ReimbursementMatrixSection({
  token,
  householdId,
  year,
  documents,
  onOpenCase,
}: {
  token: string;
  householdId: string;
  year: number;
  documents: ReimbursementDocumentView[];
  onOpenCase?: (caseId: string) => void;
}) {
  const { formatDate } = useFormatDate();
  const queryClient = useQueryClient();
  const overviewQuery = useQuery({
    queryKey: reimbursementOverviewQueryKey(householdId, year),
    queryFn: () => getReimbursementOverview(token, householdId, year),
  });
  const suggestionsQuery = useQuery({
    queryKey: reimbursementSuggestionsQueryKey(householdId),
    queryFn: () => listReimbursementSuggestions(token, householdId),
  });

  const documentMap = useMemo(() => {
    const map = new Map<string, MatrixDocument>();
    for (const document of documents) {
      map.set(document.id, {
        mime_type: document.mime_type,
        page_count: document.page_count,
        name: document.title ?? document.original_filename,
      });
    }
    return map;
  }, [documents]);

  const loadPage = useCallback(
    (documentId: string, page: number) =>
      documentMap.get(documentId)?.mime_type === "application/pdf"
        ? fetchReimbursementDocumentPage(token, householdId, documentId, page)
        : fetchReimbursementDocumentFile(token, householdId, documentId),
    [documentMap, token, householdId],
  );
  const loadEvidence = useCallback(
    (documentId: string) =>
      getReimbursementExtraction(token, householdId, documentId).then(
        (extraction) => extraction.field_evidence ?? {},
      ),
    [token, householdId],
  );

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["reimbursement-overview", householdId] }),
      queryClient.invalidateQueries({ queryKey: reimbursementSuggestionsQueryKey(householdId) }),
      queryClient.invalidateQueries({ queryKey: ["reimbursement-cases", householdId] }),
      queryClient.invalidateQueries({ queryKey: ["reimbursement-summary", householdId] }),
    ]).then(() => undefined);

  // Nachladen nach einer Neuzuordnung; beim Verlassen nicht mehr.
  const refreshTimers = useRef<number[]>([]);
  useEffect(() => {
    const timers = refreshTimers.current;
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const review = (caseId: string, checked: boolean, note: string | null) =>
    setReimbursementCaseReview(token, householdId, caseId, { checked, note }).then(refresh);
  const checkReview = (
    caseId: string,
    reviews: CheckReviewInput[],
    options: CheckReviewOptions = {},
  ) =>
    setReimbursementCaseChecks(token, householdId, caseId, {
      reviews,
      ...(options.closeCase ? { close_case: true } : {}),
    }).then(refresh);
  const regroup = async (documentId: string, groups: number[][]) => {
    await regroupReimbursementReceipts(token, householdId, documentId, groups);
    await refresh();
    refreshTimers.current.push(window.setTimeout(() => void refresh(), REGROUP_REFRESH_MS));
  };
  const accept = async (decision: SuggestionDecision) => {
    const result = await acceptReimbursementSuggestions(token, householdId, [decision]);
    const [failure] = result.failed;
    if (failure) throw new Error(failure.detail);
    await refresh();
  };
  const reject = (input: SuggestionReject) =>
    rejectReimbursementSuggestion(token, householdId, input).then(refresh);
  const unlink = (statement: StatementRef) =>
    revertReimbursementAuto(token, householdId, statement).then(refresh);
  const choosePatients = (personId: string, mode: "keep" | "split") =>
    chooseReimbursementPatients(token, householdId, personId, mode).then(refresh);

  if (overviewQuery.isLoading) {
    return (
      <p className="reimbursement-matrix-empty" role="status">
        Prüfmatrix wird geladen …
      </p>
    );
  }
  if (overviewQuery.error || !overviewQuery.data) {
    return (
      <div className="reimbursement-error" role="alert">
        <div>
          <strong>Die Prüfmatrix konnte nicht geladen werden.</strong>
          <p>{reimbursementErrorMessage(overviewQuery.error)}</p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => void overviewQuery.refetch()}
        >
          Erneut laden
        </button>
      </div>
    );
  }
  return (
    <ReimbursementMatrix
      overview={overviewQuery.data}
      documents={documentMap}
      suggestions={suggestionsQuery.data ?? []}
      formatDate={formatDate}
      loadPage={loadPage}
      loadEvidence={loadEvidence}
      onReview={review}
      onCheckReview={checkReview}
      onRegroup={regroup}
      onAccept={accept}
      onReject={reject}
      onUnlink={unlink}
      onOpenCase={onOpenCase}
      onChoosePatients={choosePatients}
    />
  );
}
