import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DocumentCollection } from "../lib/documentsApi";
import {
  ReimbursementsPage,
  type ReimbursementCase,
  type ReimbursementDocumentView,
  type ReimbursementSummary,
} from "../pages/ReimbursementsPage";

vi.mock("../hooks/useProfile", async () => {
  const { formatDate, formatDateTime } = await import("../lib/dates");
  return {
    useFormatDate: () => ({
      dateFormat: "de" as const,
      formatDate: (value: string | Date) => formatDate(value, "de"),
      formatDateTime: (value: string | Date) => formatDateTime(value, "de"),
    }),
  };
});

const summary: ReimbursementSummary = {
  year: 2026,
  currency: "EUR",
  actionable_count: 1,
  processing_count: 1,
  expected_minor: 23940,
  received_minor: 49500,
  final_own_share_minor: 8230,
  unresolved_minor: 16475,
};

const cases: ReimbursementCase[] = [
  {
    id: "case-action",
    person_id: "person-anna",
    person_name: "Anna",
    provider_name: "Praxis am Stadtpark",
    invoice_number: "R-2026-118",
    invoice_date: "2026-07-12",
    due_date: "2026-08-12",
    billed_minor: 16475,
    reimbursed_minor: 0,
    outstanding_minor: 16475,
    currency: "EUR",
    overall_status: "action_required",
    payment_status: "paid",
    submission_status: "not_submitted",
    decision_status: "missing",
    reimbursement_status: "not_received",
    next_action: "Rechnung bei der PKV einreichen",
    document_count: 1,
    updated_at: "2026-08-02T09:00:00Z",
  },
  {
    id: "case-waiting",
    person_id: "person-luis",
    person_name: "Luis",
    provider_name: "Zahnzentrum West",
    invoice_number: "ZW-8821",
    invoice_date: "2026-06-18",
    due_date: null,
    billed_minor: 15700,
    reimbursed_minor: 0,
    outstanding_minor: 7500,
    currency: "EUR",
    overall_status: "waiting",
    payment_status: "paid",
    submission_status: "submitted",
    decision_status: "in_review",
    reimbursement_status: "not_received",
    next_action: "Auf Leistungsabrechnung warten",
    document_count: 2,
    updated_at: "2026-07-28T09:00:00Z",
  },
  {
    id: "case-settled",
    person_id: "person-anna",
    person_name: "Anna",
    provider_name: "Augenärzte Mitte",
    invoice_number: null,
    invoice_date: "2026-03-05",
    due_date: null,
    billed_minor: 49500,
    reimbursed_minor: 49500,
    outstanding_minor: 0,
    currency: "EUR",
    overall_status: "reconciled",
    payment_status: "paid",
    submission_status: "submitted",
    decision_status: "approved",
    reimbursement_status: "received",
    next_action: null,
    document_count: 3,
    updated_at: "2026-04-09T09:00:00Z",
  },
];

function akte(
  id: string,
  name: string,
  extra: Partial<DocumentCollection> = {},
): DocumentCollection {
  return {
    id,
    name,
    description: null,
    kind: "manual",
    tag: null,
    doc_type: null,
    query: null,
    document_count: 0,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    parent_id: null,
    ...extra,
  };
}

function receipt(
  id: string,
  person: string,
  name: string,
  collectionIds: string[],
): ReimbursementDocumentView {
  return {
    id,
    insured_person_id: person,
    original_filename: name,
    case_id: null,
    document_type: "invoice",
    mime_type: "application/pdf",
    size_bytes: 1024,
    page_count: 1,
    processing_status: "confirmed",
    extraction_confidence: null,
    error_message: null,
    created_at: "2026-08-01T00:00:00Z",
    collection_ids: collectionIds,
  };
}

describe("ReimbursementsPage", () => {
  it("zeigt Handlungsurteil und exakte Kennzahlen", () => {
    render(<ReimbursementsPage summary={summary} cases={cases} />);

    expect(screen.getByRole("heading", { name: "1 Vorgang braucht dich" })).toBeInTheDocument();
    const verdict = screen.getByRole("region", { name: "1 Vorgang braucht dich" });
    expect(within(verdict).getByText("164,75 €")).toBeInTheDocument();

    const metrics = screen.getByRole("region", { name: "Abrechnungskennzahlen" });
    const actionMetric = within(metrics).getByText("Handlungsbedarf").closest("article");
    expect(actionMetric).not.toBeNull();
    expect(within(actionMetric!).getByText("1")).toBeInTheDocument();
    expect(within(metrics).getByText("239,40 €")).toBeInTheDocument();
    expect(within(metrics).getByText("495,00 €")).toBeInTheDocument();
  });

  it("zeigt bei vollständig erledigtem Haushalt das All-clear und eine leere Aktionsliste", () => {
    render(
      <ReimbursementsPage
        summary={{
          ...summary,
          actionable_count: 0,
          processing_count: 0,
          expected_minor: 0,
          unresolved_minor: 0,
        }}
        cases={[]}
      />,
    );

    expect(screen.getByRole("heading", { name: "Alles abgeglichen" })).toBeInTheDocument();
    expect(screen.getByText("Nichts zu tun")).toBeInTheDocument();
    expect(screen.getByText("Noch keine Vorgänge")).toBeInTheDocument();
  });

  it("sagt nicht 'Alles abgeglichen', solange Belege in Prüfung oder Zuordnungen offen sind", () => {
    render(
      <ReimbursementsPage
        summary={{
          ...summary,
          actionable_count: 0,
          processing_count: 0,
          expected_minor: 0,
          unresolved_minor: 0,
          review_document_count: 2,
          suggestion_count: 3,
        }}
        cases={[]}
      />,
    );

    expect(screen.queryByRole("heading", { name: "Alles abgeglichen" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "5 Belege warten auf dich" })).toBeInTheDocument();
    expect(screen.queryByText("Nichts zu tun")).not.toBeInTheDocument();
    expect(
      screen.getByText("2 in „Bitte prüfen“ · 3 Zuordnungen offen (Prüfmatrix)"),
    ).toBeInTheDocument();
  });

  it("zeigt die Prüfmatrix als erstes Register, wenn die Route sie liefert", () => {
    render(
      <ReimbursementsPage
        summary={summary}
        cases={cases}
        renderMatrix={(year) => <p>Matrix für {year}</p>}
      />,
    );
    expect(screen.getByRole("tab", { name: /Prüfmatrix/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText(`Matrix für ${summary.year}`)).toBeInTheDocument();
  });

  it("filtert den Ledger nach Suche und Status", async () => {
    render(<ReimbursementsPage summary={summary} cases={cases} />);
    const user = userEvent.setup();
    const tableRegion = screen.getByRole("region", { name: "Erstattungsvorgänge als Tabelle" });

    await user.type(screen.getByRole("searchbox", { name: "Vorgänge durchsuchen" }), "Zahnzentrum");
    expect(within(tableRegion).getByText("Zahnzentrum West")).toBeInTheDocument();
    expect(within(tableRegion).queryByText("Praxis am Stadtpark")).not.toBeInTheDocument();

    await user.clear(screen.getByRole("searchbox", { name: "Vorgänge durchsuchen" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "reconciled");
    expect(within(tableRegion).getByText("Augenärzte Mitte")).toBeInTheDocument();
    expect(within(tableRegion).queryByText("Zahnzentrum West")).not.toBeInTheDocument();
  });

  it("öffnet den Vorgang, zeigt die sechs Schritte und schließt per Escape", async () => {
    render(<ReimbursementsPage summary={summary} cases={cases} />);
    const user = userEvent.setup();
    const tableRegion = screen.getByRole("region", { name: "Erstattungsvorgänge als Tabelle" });

    await user.click(within(tableRegion).getByRole("button", { name: "Praxis am Stadtpark" }));
    const dialog = screen.getByRole("dialog", { name: "Praxis am Stadtpark" });
    expect(within(dialog).getByText("Abrechnungskette")).toBeInTheDocument();
    expect(within(dialog).getByText("Rechnung")).toBeInTheDocument();
    expect(within(dialog).getByText("Abgleich")).toBeInTheDocument();
    expect(within(dialog).getByText("6 Prüfpunkte")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Diagnose:/)).not.toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("übergibt ausgewählte PDFs und Bilder an den Upload-Callback", async () => {
    const onUpload = vi.fn(async (_files: File[], _personId: string) => undefined);
    const { container } = render(
      <ReimbursementsPage summary={summary} cases={cases} onUpload={onUpload} />,
    );
    const user = userEvent.setup();
    const input = container.querySelector<HTMLInputElement>("#reimbursement-document-input");
    const files = [
      new File(["invoice"], "rechnung.pdf", { type: "application/pdf" }),
      new File(["image"], "beleg.png", { type: "image/png" }),
    ];

    expect(input).not.toBeNull();
    await user.selectOptions(screen.getByRole("combobox", { name: "Person" }), "person-anna");
    await user.upload(input!, files);

    await waitFor(() => expect(onUpload).toHaveBeenCalledWith(files, "person-anna"));
    expect(screen.getByRole("status")).toHaveTextContent("2 Dokumente wurden hinzugefügt");
    expect(input).toHaveValue("");
  });

  it("liefert getrennte Desktop- und Mobile-Strukturen", () => {
    const { container } = render(<ReimbursementsPage summary={summary} cases={cases} />);
    expect(container.querySelector(".reimbursement-table-region")).toBeInTheDocument();
    expect(container.querySelector(".reimbursement-mobile-cases")).toBeInTheDocument();
  });

  it("filtert Belege nach Akte samt Unterakten und zählt im Browser", async () => {
    const collections = [
      akte("gesundheit", "Gesundheit", { reimbursement_source: true }),
      akte("musterkasse", "Musterkasse", { parent_id: "gesundheit" }),
      akte("jahr", "2026", { parent_id: "musterkasse" }),
      akte("steuer", "Steuer"),
      akte("sonstiges", "Sonstiges"),
    ];
    const documents = [
      receipt("in-jahr", "person-anna", "jahr.pdf", ["jahr"]),
      receipt("in-gesundheit", "person-anna", "direkt.pdf", ["gesundheit"]),
      // Liegt in Unterakte und Elternakte: zählt dort trotzdem nur einmal.
      receipt("doppelt", "person-luis", "doppelt.pdf", ["musterkasse", "gesundheit"]),
      receipt("sonst", "person-luis", "sonst.pdf", ["sonstiges"]),
      receipt("ohne", "person-luis", "ohne.pdf", []),
    ];
    render(<ReimbursementsPage cases={cases} documents={documents} collections={collections} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: /Dokumente/ }));

    const tree = screen.getByRole("tree", { name: "Belege nach Akte filtern" });
    const item = (name: RegExp) => within(tree).getByRole("treeitem", { name });
    expect(within(item(/^Alle Belege/)).getByLabelText("5 Dokumente")).toBeInTheDocument();
    expect(within(item(/^Ohne Akte/)).getByLabelText("1 Dokument")).toBeInTheDocument();
    expect(within(item(/^Gesundheit/)).getByLabelText("3 Dokumente")).toBeInTheDocument();
    expect(within(item(/^Musterkasse/)).getByLabelText("2 Dokumente")).toBeInTheDocument();
    expect(within(item(/^2026/)).getByLabelText("1 Dokument")).toBeInTheDocument();
    // Keine Quelle, aber ein Beleg liegt darin.
    expect(within(item(/^Sonstiges/)).getByLabelText("1 Dokument")).toBeInTheDocument();
    // Weder Quelle noch Belege: bleibt aus dem Filter.
    expect(within(tree).queryByRole("treeitem", { name: /^Steuer/ })).not.toBeInTheDocument();

    const panel = screen.getByRole("tabpanel", { name: /Dokumente/ });
    await user.click(item(/^Musterkasse/));
    expect(item(/^Musterkasse/)).toHaveAttribute("aria-selected", "true");
    expect(within(panel).getByText("jahr.pdf")).toBeInTheDocument();
    expect(within(panel).getByText("doppelt.pdf")).toBeInTheDocument();
    expect(within(panel).queryByText("direkt.pdf")).not.toBeInTheDocument();
    expect(within(panel).queryByText("ohne.pdf")).not.toBeInTheDocument();
    expect(within(panel).getByText(/2 von 5 Belegen/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "In Dokumente verwalten" })).toHaveAttribute(
      "href",
      "/dokumente?collection_id=musterkasse",
    );

    await user.click(item(/^Ohne Akte/));
    expect(within(panel).getByText("ohne.pdf")).toBeInTheDocument();
    expect(within(panel).queryByText("jahr.pdf")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "In Dokumente verwalten" })).toHaveAttribute(
      "href",
      "/dokumente",
    );

    await user.click(within(panel).getByRole("button", { name: "Alle Belege zeigen" }));
    expect(within(panel).getByText("jahr.pdf")).toBeInTheDocument();
    expect(within(panel).getByText("ohne.pdf")).toBeInTheDocument();
  });

  it("zeigt den DMS-Titel statt des Dateinamens und behält den Dateinamen als Zusatz", async () => {
    const documents = [
      { ...receipt("titled", "person-anna", "scan_0001.pdf", []), title: "Rechnung Musterpraxis" },
      { ...receipt("untitled", "person-anna", "beleg.pdf", []), title: null },
    ];
    const { rerender } = render(<ReimbursementsPage cases={cases} documents={documents} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: /Dokumente/ }));

    const titled = screen.getByRole("button", { name: /Rechnung Musterpraxis/ });
    expect(within(titled).getByText("Rechnung Musterpraxis")).toHaveClass(
      "reimbursement-document-name",
    );
    expect(within(titled).getByText(/scan_0001\.pdf/)).toHaveClass(
      "reimbursement-document-filename",
    );
    expect(
      within(screen.getByRole("button", { name: /beleg\.pdf/ })).getByText("beleg.pdf"),
    ).toHaveClass("reimbursement-document-name");

    rerender(
      <ReimbursementsPage
        cases={cases}
        documents={documents}
        selectedDocumentId="titled"
        documentInspector={<p>Inspektor</p>}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Rechnung Musterpraxis" });
    expect(within(dialog).getByText(/scan_0001\.pdf/)).toBeInTheDocument();
  });

  it("legt Uploads in die gewählte manuelle Akte, aber nicht in die private Akte einer anderen Person", async () => {
    const collections = [
      akte("musterkasse", "Musterkasse", { reimbursement_source: true }),
      akte("privat-luis", "Musterkasse privat", {
        reimbursement_source: true,
        health_person_id: "person-luis",
        health_person_name: "Testperson Beispiel",
      }),
      akte("regel", "Nach Regel", { kind: "smart", reimbursement_source: false }),
    ];
    const onUpload = vi.fn(
      async (_files: File[], _personId: string, _collectionId?: string) => undefined,
    );
    const { container } = render(
      <ReimbursementsPage
        cases={cases}
        documents={[receipt("regel-beleg", "person-anna", "regel.pdf", ["regel"])]}
        collections={collections}
        onUpload={onUpload}
      />,
    );
    const user = userEvent.setup();
    const input = container.querySelector<HTMLInputElement>("#reimbursement-document-input");
    const file = new File(["invoice"], "rechnung.pdf", { type: "application/pdf" });
    await user.click(screen.getByRole("tab", { name: /Dokumente/ }));
    // Der Personenfilter baut die Liste neu auf: den Baum jedes Mal neu suchen.
    const tree = () => screen.getByRole("tree", { name: "Belege nach Akte filtern" });

    // Manuelle Akte: der Beleg landet direkt darin.
    await user.click(within(tree()).getByRole("treeitem", { name: /^Musterkasse(?! privat)/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Person" }), "person-anna");
    await user.upload(input!, [file]);
    await waitFor(() =>
      expect(onUpload).toHaveBeenLastCalledWith([file], "person-anna", "musterkasse"),
    );
    expect(await screen.findByText("Ablage in der Akte „Musterkasse“.")).toBeInTheDocument();

    // Private Akte einer anderen Person: Hinweis, keine Akte beim Upload.
    await user.selectOptions(screen.getByRole("combobox", { name: "Person" }), "all");
    await user.click(within(tree()).getByRole("treeitem", { name: /^Musterkasse privat/ }));
    await user.upload(input!, [file]);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Versicherte Person" }),
      "person-anna",
    );
    expect(
      screen.getByText(/ist privat für Testperson Beispiel; der Beleg kommt in keine Akte/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hochladen" }));
    await waitFor(() => expect(onUpload).toHaveBeenLastCalledWith([file], "person-anna"));

    // Intelligente Akte: füllt sich über ihre Regel, kein collection_id.
    await user.click(within(tree()).getByRole("treeitem", { name: /^Nach Regel/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Person" }), "person-anna");
    await user.upload(input!, [file]);
    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(3));
    expect(onUpload).toHaveBeenLastCalledWith([file], "person-anna");
  });
});
