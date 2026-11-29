import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { DetailPanel } from "../DetailPanel";
import { TabPanel, Tabs, type TabDefinition } from "../Tabs";
import { useFormatDate } from "../../hooks/useProfile";
import { formatMinorUnitsAsEuro } from "../../lib/money";
import {
  deadlineOriginLabel,
  isHealthScoped,
  nextDeadlineDate,
  openSpecialTermination,
  ANCHOR_BASIS_KIND_LABEL,
  DATE_SOURCE_LABEL,
  DEADLINE_KIND_LABEL,
  FREQUENCY_LABEL,
  NOTICE_ANCHOR_LABEL,
  NOTICE_TERMS_SOURCE_LABEL,
  POLICY_STATUS_LABEL,
  PREMIUM_PAYER_LABEL,
  type ConfirmLineInput,
  type Frequency,
  type InsuranceLine,
  type InsurancePolicy,
  type PolicyPurpose,
} from "../../lib/insuranceApi";
import { EntityDocuments } from "../documents/EntityDocuments";
import { ClaimDetailModal } from "./ClaimDetailModal";
import { ClaimTable } from "./ClaimTable";
import { CoverageEditor } from "./CoverageEditor";
import { ObjectsPanel } from "./ObjectsPanel";
import { PersonsEditor } from "./PersonsEditor";
import { DeadlineValue } from "./PolicyList";
import {
  PremiumEditor,
  PremiumHistory,
  SpecialTerminationBand,
  type PremiumEditorKind,
  type PremiumRegisterData,
} from "./PremiumHistory";
import { RegistrationHistoryPanel } from "./RegistrationHistoryPanel";
import { focusInsuranceSection } from "./recordFocus";
import "./insuranceRecordDetail.css";

function frequencyLabel(value: string | null): string {
  if (!value) return "Zahlweise unbekannt";
  return FREQUENCY_LABEL[value as Frequency] ?? value;
}

/** Eine Zeile der Stammdatenliste. Fehlt der Wert, steht dort ein Satz und
 *  kein Gedankenstrich: das Werkzeug sagt, was fehlt, statt es zu verschweigen. */
function Row({
  label,
  value,
  origin,
}: {
  label: string;
  value: ReactNode;
  origin?: string | null;
}) {
  return (
    <div className="insurance-kv-row">
      <dt>{label}</dt>
      <dd>
        {value}
        {origin && <span className="insurance-kv-origin">{origin}</span>}
      </dd>
    </div>
  );
}

/**
 * Register des Detaildialogs. Sie wachsen mit dem Funktionsumfang, und
 * keines wird vorab leer registriert - deshalb entsteht "Beiträge" erst, wenn
 * die Datenanbindung des Beitragsregisters uebergeben wird.
 *
 * Die vier Register Personen, Objekte, Kennzeichen und Deckung stehen
 * dagegen immer. Sie haengen an keiner
 * Datenanbindung von aussen: jedes holt seinen eigenen Bestand, sobald es
 * gewaehlt wird. Insbesondere steht "Kennzeichen" auch an einer Hausratpolice
 * und sagt dort in einem Satz, dass kein Fahrzeug daranhaengt. Die Alternative
 * waere gewesen, das Register aus der Sparte zu erraten - und es genau dort zu
 * verstecken, wo es am noetigsten ist: an einer aus dem Bestand uebernommenen
 * Kfz-Police, deren Sparte noch `unknown` ist.
 *
 * **"Schaeden" ist die eine Ausnahme von dieser Regel, und zwar aus
 * fachlichem Grund.** An einer gesundheitsnahen Police wird ein Vorgang von
 * einem Trigger abgewiesen: Krankheitskosten laufen ueber
 * `health_expense_cases` und die Erstattungsseite. Ein Register, das dort
 * stuende und jeden Anlageversuch mit einem Serverfehler beantwortete, waere
 * schlimmer als keines. Es entfaellt deshalb - und an seiner Stelle steht in
 * der Uebersicht der Verweis darauf, wo diese Vorgaenge stattdessen leben.
 */
type DetailTab =
  | "overview"
  | "premium"
  | "coverage"
  | "persons"
  | "objects"
  | "registrations"
  | "claims"
  | "documents";

const TAB_PREFIX = "insurance-detail";

export type PolicyFocusTarget = "line" | "main-due" | "premium";

type PolicyWork =
  { kind: "claim"; id: string; title: string } | { kind: "premium"; editor: PremiumEditorKind };

export interface PolicyDetailProps {
  policy: InsurancePolicy;
  purpose: PolicyPurpose | null;
  purposeLoading: boolean;
  purposeError: string | null;
  lines: InsuranceLine[];
  canEdit: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirmMainDue: (policyId: string, mainDueOn: string) => void;
  onConfirmNoticeTerms: (policyId: string, months: number) => void;
  onConfirmLine: (policyId: string, input: ConfirmLineInput) => void;

  /* ---- Beitraege ---------------------------------------------------------
   *
   * Bewusst optional und als ein Buendel: fehlt es, gibt es weder das Register
   * noch das Sonderkuendigungsband. Ein leeres Register waere schlimmer als
   * keines - es behauptete, hier stehe nichts an, wo in Wahrheit nichts
   * geladen wurde.
   */
  premiumRegister?: PremiumRegisterData;
  /** Ankertag fuer Countdown und Verfallspruefung. Als Eigenschaft, damit das
   *  Band pruefbar bleibt. */
  today?: Date;
  /** Deep-Link "?claim_id=": dieser Schadenfall geht im Register "Schäden"
   *  sofort auf. */
  linkedClaimId?: string | null;
  linkedClaimTitle?: string;
  onLinkedClaimClose?: () => void;
  focusRequest?: { target: PolicyFocusTarget; sequence: number } | null;
}

export function PolicyDetail({
  policy,
  purpose,
  purposeLoading,
  purposeError,
  lines,
  canEdit,
  busy,
  error,
  onClose,
  onConfirmMainDue,
  onConfirmNoticeTerms,
  onConfirmLine,
  premiumRegister,
  today,
  linkedClaimId = null,
  linkedClaimTitle = "Vorgang",
  onLinkedClaimClose,
  focusRequest = null,
}: PolicyDetailProps) {
  const { formatDate } = useFormatDate();
  // Die drei Eingaben starten am aktuellen Stand der Police. Die Komponente
  // wird je Police neu gemountet (key), deshalb braucht es keinen Abgleich
  // gegen spaeter geaenderte Eigenschaften.
  const [mainDueInput, setMainDueInput] = useState(policy.main_due_on ?? "");
  const [noticeMonthsInput, setNoticeMonthsInput] = useState(
    policy.notice_period_months === null ? "" : String(policy.notice_period_months),
  );
  const [lineChoice, setLineChoice] = useState(
    policy.line_key === "unknown" ? "" : policy.line_key,
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  // Ein verlinkter Schadenfall oeffnet das Register "Schäden" - beim Oeffnen
  // und, falls die Police schon offen ist, bei jedem neuen Verweis.
  const claimsTabAllowed = !isHealthScoped(policy);
  const [createClaimRequest, setCreateClaimRequest] = useState(0);
  const [claimsVisited, setClaimsVisited] = useState(Boolean(linkedClaimId && claimsTabAllowed));
  const [activeTab, setActiveTab] = useState<DetailTab>(
    linkedClaimId && claimsTabAllowed ? "claims" : "overview",
  );
  const [work, setWork] = useState<PolicyWork | null>(
    linkedClaimId && claimsTabAllowed
      ? { kind: "claim", id: linkedClaimId, title: linkedClaimTitle }
      : null,
  );
  const [seenLinkedClaimId, setSeenLinkedClaimId] = useState(linkedClaimId);
  if (linkedClaimId !== seenLinkedClaimId) {
    setSeenLinkedClaimId(linkedClaimId);
    if (linkedClaimId && claimsTabAllowed) {
      setActiveTab("claims");
      setWork({ kind: "claim", id: linkedClaimId, title: linkedClaimTitle });
    } else if (work?.kind === "claim" && work.id === seenLinkedClaimId) {
      setWork(null);
    }
  }
  const focusSequence = focusRequest?.sequence ?? null;
  const [seenFocusSequence, setSeenFocusSequence] = useState(focusSequence);
  if (seenFocusSequence !== focusSequence) {
    setSeenFocusSequence(focusSequence);
    if (focusSequence !== null) {
      setActiveTab("overview");
      setWork(null);
    }
  }
  if (activeTab === "claims" && !claimsVisited) setClaimsVisited(true);

  const policyBodyRef = useRef<HTMLDivElement>(null);
  const appliedFocusSequence = useRef<number | null>(null);
  const returnPosition = useRef<{ focus: HTMLElement | null; scrollTop: number } | null>(null);

  const showWork = (selection: PolicyWork) => {
    const scroll = policyBodyRef.current?.closest(".detail-panel__body");
    returnPosition.current = {
      focus:
        document.activeElement instanceof HTMLElement &&
        policyBodyRef.current?.contains(document.activeElement)
          ? document.activeElement
          : null,
      scrollTop: scroll?.scrollTop ?? 0,
    };
    setWork(selection);
  };

  const closeWork = () => {
    if (linkedClaimId && work?.kind === "claim" && work.id === linkedClaimId) {
      onLinkedClaimClose?.();
    }
    setWork(null);
  };

  useLayoutEffect(() => {
    const body = policyBodyRef.current;
    const scroll = body?.closest(".detail-panel__body");
    if (!body || !scroll) return;
    if (work) {
      returnPosition.current ??= { focus: null, scrollTop: 0 };
      scroll.scrollTop = 0;
    } else if (returnPosition.current) {
      const { focus, scrollTop } = returnPosition.current;
      const fallback = body.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      const target = focus?.isConnected && !focus.matches(":disabled") ? focus : fallback;
      target?.focus({ preventScroll: true });
      scroll.scrollTop = scrollTop;
      returnPosition.current = null;
    }
  }, [work]);

  useLayoutEffect(() => {
    if (
      !focusRequest ||
      activeTab !== "overview" ||
      work ||
      appliedFocusSequence.current === focusRequest.sequence
    ) {
      return;
    }
    const section = policyBodyRef.current?.querySelector<HTMLElement>(
      '[data-policy-focus="' + focusRequest.target + '"]',
    );
    if (!section) return;
    const firstInput = section.querySelector<HTMLElement>("input:enabled, select:enabled");
    focusInsuranceSection(section, firstInput);
    appliedFocusSequence.current = focusRequest.sequence;
  }, [focusRequest, work, activeTab]);

  const deadline = policy.deadline;
  const premium = policy.premium;
  const lineOpen = policy.line_key === "unknown" && policy.line_deferred_at === null;
  const selectableLines = lines
    .filter((line) => !line.is_placeholder)
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label, "de-DE"));
  const completenessShare =
    policy.completeness_total > 0
      ? Math.round((policy.completeness_filled / policy.completeness_total) * 100)
      : 0;

  // Die Zwischenablage steht nur in einem sicheren Kontext zur Verfuegung. Im
  // LAN-Betrieb ueber schlichtes http fehlt sie - dann darf der Knopf nicht
  // dastehen und nichts tun, sondern gar nicht erst erscheinen. Die Nummer
  // selbst ist markierbarer Text und bleibt erreichbar.
  const canCopy = typeof navigator !== "undefined" && Boolean(navigator.clipboard);

  const copyPolicyNumber = () => {
    const value = policy.policy_number;
    if (!value || !canCopy) return;
    void navigator.clipboard.writeText(value).then(
      () => setCopyState("copied"),
      () => setCopyState("failed"),
    );
  };

  /**
   * Die Ueberschrift der beiden Spalten - und damit die Reichweite der
   * Aussage.
   *
   * `coverage_source` entscheidet, nicht die Sparte und nicht ein Zaehlen im
   * Browser: sobald an der Police Bausteine erfasst sind, spricht die Karte
   * ueber DIESE Police. Der Zusatz "laut erfassten
   * Bausteinen" bleibt dran, damit erkennbar bleibt, woher die Liste kommt.
   */
  const coveragesFromPolicy = purpose?.coverage_source === "policy";
  const coverageHeadings = coveragesFromPolicy
    ? [
        "In dieser Police enthalten · laut erfassten Bausteinen",
        "In dieser Police nicht enthalten · laut erfassten Bausteinen",
      ]
    : ["Typischerweise enthalten", "Typischerweise nicht enthalten"];

  // Das Band entscheidet sich an EINER Stelle, damit Detail und Aufgabenliste
  // nicht zu verschiedenen Antworten kommen. Insbesondere schweigt es bei
  // `dynamic_agreed`: eine vereinbarte Dynamik ist planmaessig und keine
  // Erhoehung im Sinne des Paragraphen 40 VVG.
  const specialTermination = premiumRegister
    ? openSpecialTermination(policy, premiumRegister.notices)
    : null;

  // Gesundheitsnah heisst hier: kein Schadenregister. Die Entscheidung faellt
  // an EINER Stelle und wird zweimal gelesen - vom Registerband und vom
  // Verweis in der Uebersicht.
  const tabs: TabDefinition<DetailTab>[] = [
    { key: "overview", label: "Übersicht" },
    ...(claimsTabAllowed ? [{ key: "claims" as const, label: "Schäden" }] : []),
    { key: "documents", label: "Dokumente" },
    { key: "coverage", label: "Deckung" },
    ...(premiumRegister ? [{ key: "premium" as const, label: "Beiträge" }] : []),
    { key: "persons", label: "Personen" },
    { key: "objects", label: "Objekte" },
    { key: "registrations", label: "Kennzeichen" },
  ];

  const policyTitle = `${policy.line_label} · ${policy.insurer_name}`;
  const title =
    work?.kind === "claim"
      ? work.title
      : work?.kind === "premium"
        ? work.editor === "notice"
          ? "Beitragsanpassung erfassen"
          : "Versicherer wechseln"
        : policyTitle;

  return (
    <DetailPanel
      title={title}
      subtitle={work ? policyTitle : undefined}
      size="wide"
      onClose={onClose}
      onBack={work ? closeWork : undefined}
      backLabel="Zurück zur Police"
      className="insurance-side-panel insurance-record-panel"
    >
      <div ref={policyBodyRef} className="insurance-detail insurance-record" hidden={work !== null}>
        {/* Oben steht, was man im Ernstfall braucht - keine Erklaerung der
            Sparte, sondern eine Telefonnummer. */}
        {activeTab === "overview" && (
          <section className="insurance-emergency" aria-labelledby="insurance-emergency-title">
            <div className="insurance-contact-heading">
              <h3 className="insurance-emergency-title" id="insurance-emergency-title">
                Im Ernstfall
              </h3>
              {claimsTabAllowed && canEdit && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    setActiveTab("claims");
                    setCreateClaimRequest((previous) => previous + 1);
                  }}
                >
                  Schaden erfassen
                </button>
              )}
            </div>
            <div className="insurance-emergency-grid">
              <div>
                <span className="insurance-field-label">Policennummer</span>
                <div className="insurance-contact-number">
                  <span className="insurance-field-value insurance-field-value--mono">
                    {policy.policy_number ?? "nicht erfasst"}
                  </span>
                  {policy.policy_number && canCopy && (
                    <button
                      type="button"
                      className="btn-secondary"
                      aria-label="Nummer kopieren"
                      onClick={copyPolicyNumber}
                    >
                      Kopieren
                    </button>
                  )}
                </div>
                {copyState !== "idle" && (
                  <span className="insurance-contact-copy-feedback" role="status">
                    {copyState === "copied" ? "Kopiert" : "Kopieren nicht möglich"}
                  </span>
                )}
              </div>
              <div>
                <span className="insurance-field-label">
                  {claimsTabAllowed ? "Schaden melden" : "Kontakt zum Versicherer"}
                </span>
                {policy.claims_phone ? (
                  <a
                    className="insurance-field-value insurance-field-value--mono"
                    href={`tel:${policy.claims_phone.replaceAll(" ", "")}`}
                  >
                    {policy.claims_phone}
                  </a>
                ) : (
                  <span className="insurance-field-value insurance-field-value--missing">
                    keine Hotline hinterlegt
                  </span>
                )}
              </div>
              {(policy.broker_name || policy.broker_phone) && (
                <div>
                  <span className="insurance-field-label">Vermittler</span>
                  <span className="insurance-field-value">
                    {[policy.broker_name, policy.broker_phone].filter(Boolean).join(" · ")}
                  </span>
                </div>
              )}
              <div>
                <span className="insurance-field-label">Status</span>
                <span className="insurance-field-value">{POLICY_STATUS_LABEL[policy.status]}</span>
              </div>
              <div>
                <span className="insurance-field-label">Fristende</span>
                <DeadlineValue
                  date={nextDeadlineDate(deadline)}
                  certainty={deadline.certainty}
                  originLabel={deadlineOriginLabel(policy)}
                  daysLeft={deadline.days_left}
                  actionOn={deadline.recommended_action_on}
                  reason={deadline.reason}
                  compact
                />
              </div>
            </div>
            {!claimsTabAllowed && (
              <section
                className="insurance-contact-referral"
                aria-label="Schäden und Leistungsfälle"
              >
                <p className="insurance-note">Diese Police ist gesundheitsnah.</p>
                <Link className="btn-secondary" to="/erstattungen">
                  Zu den Erstattungen
                </Link>
              </section>
            )}
          </section>
        )}

        {error && (
          <p className="insurance-error" role="alert">
            {error}
          </p>
        )}

        {/* Sonderkuendigungsband: es steht oben und nicht im Register, weil
            eine laufende Frist niemanden erreicht, der gerade ein anderes
            Register offen hat. */}
        {premiumRegister && (
          <SpecialTerminationBand
            policy={policy}
            notice={specialTermination}
            busy={premiumRegister.busy}
            canEdit={premiumRegister.canEdit}
            onAck={premiumRegister.onAckNotice}
          />
        )}

        <div className="insurance-record-tabs">
          <Tabs
            idPrefix={TAB_PREFIX}
            label="Bereiche dieser Police"
            tabs={tabs}
            active={activeTab}
            onChange={setActiveTab}
          />
        </div>

        <TabPanel idPrefix={TAB_PREFIX} tabKey="overview" active={activeTab}>
          {/* Sparte: nur solange sie offen ist. Eine bestaetigte Sparte braucht
            kein Formular, sondern hoechstens eine Zeile. */}
          <section
            className="insurance-detail-section"
            aria-labelledby="insurance-line-title"
            data-policy-focus="line"
            tabIndex={-1}
          >
            <h3 id="insurance-line-title">Sparte</h3>
            {lineOpen ? (
              <div className="insurance-action-card">
                {!canEdit && <p className="card-body">Sparte noch offen</p>}
                {canEdit && (
                  <div className="insurance-action-row">
                    <label className="insurance-field">
                      <span>Sparte wählen</span>
                      <select
                        className="form-input"
                        value={lineChoice}
                        onChange={(event) => setLineChoice(event.target.value)}
                      >
                        <option value="">Bitte wählen</option>
                        {selectableLines.map((line) => (
                          <option key={line.line_key} value={line.line_key}>
                            {line.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy || !lineChoice}
                      onClick={() => onConfirmLine(policy.id, { line_key: lineChoice })}
                    >
                      Sparte bestätigen
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => onConfirmLine(policy.id, { defer: true })}
                    >
                      Sparte nicht in der Liste
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <p className="card-body">
                {policy.line_deferred_at
                  ? `Nicht im Katalog · zurückgestellt am ${formatDate(policy.line_deferred_at)}`
                  : policy.line_confirmed_at
                    ? `Bestätigt am ${formatDate(policy.line_confirmed_at)}`
                    : "Aus der Übernahme abgeleitet"}
              </p>
            )}
          </section>

          {/* Frist mit ihrer Herleitung. Jede Zeile traegt ihre Herkunft; die
            Bestaetigungen sind Einfeldaktionen, keine Formulare. */}
          <section
            className="insurance-detail-section"
            aria-labelledby="insurance-deadline-title"
            data-policy-focus="main-due"
            tabIndex={-1}
          >
            <h3 id="insurance-deadline-title">Frist</h3>
            {canEdit && (
              <div className="insurance-action-card">
                <div className="insurance-action-row">
                  <label className="insurance-field">
                    <span>Hauptfälligkeit bestätigen</span>
                    <input
                      type="date"
                      className="form-input"
                      value={mainDueInput}
                      onChange={(event) => setMainDueInput(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || !mainDueInput}
                    onClick={() => onConfirmMainDue(policy.id, mainDueInput)}
                  >
                    {policy.main_due_source === "user_confirmed"
                      ? "Datum ändern"
                      : "Datum bestätigen"}
                  </button>
                </div>
                {policy.notice_terms_source !== "user_confirmed" && (
                  <>
                    <div className="insurance-action-row">
                      <label className="insurance-field">
                        <span>Kündigungsfrist in Monaten</span>
                        <input
                          type="number"
                          min={0}
                          max={36}
                          className="form-input"
                          value={noticeMonthsInput}
                          onChange={(event) => setNoticeMonthsInput(event.target.value)}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={busy || noticeMonthsInput.trim() === ""}
                        onClick={() =>
                          onConfirmNoticeTerms(policy.id, Number.parseInt(noticeMonthsInput, 10))
                        }
                      >
                        Fristlänge bestätigen
                      </button>
                    </div>
                    <p className="card-body">
                      {policy.notice_terms_source === "derived_from_days"
                        ? "Umgerechnet aus Kündigungstagen"
                        : "Vorschlag aus der Sparte"}
                    </p>
                  </>
                )}
              </div>
            )}
            <details className="insurance-record-disclosure">
              <summary>Fristdaten und Quellen</summary>
              <dl className="insurance-kv">
                <Row
                  label="Hauptfälligkeit"
                  value={policy.main_due_on ? formatDate(policy.main_due_on) : "nicht erfasst"}
                  origin={DATE_SOURCE_LABEL[policy.main_due_source]}
                />
                <Row
                  label="Bezugspunkt"
                  value={NOTICE_ANCHOR_LABEL[policy.notice_anchor]}
                  origin={`Grundlage: ${ANCHOR_BASIS_KIND_LABEL[policy.anchor_basis_kind]}`}
                />
                <Row
                  label="Kündigungsfrist"
                  value={
                    policy.notice_period_months === null
                      ? "nicht hinterlegt"
                      : `${policy.notice_period_months} ${
                          policy.notice_period_months === 1 ? "Monat" : "Monate"
                        }`
                  }
                  origin={NOTICE_TERMS_SOURCE_LABEL[policy.notice_terms_source]}
                />
                <Row label="Fristtyp" value={DEADLINE_KIND_LABEL[deadline.deadline_kind]} />
                <Row
                  label="Rechtliches Fristende"
                  value={
                    deadline.deadline_legal_on
                      ? formatDate(deadline.deadline_legal_on)
                      : "nicht berechenbar – Angabe fehlt"
                  }
                />
                <Row
                  label="Letzter sicherer Zustelltag"
                  value={
                    deadline.safe_service_on
                      ? formatDate(deadline.safe_service_on)
                      : "nicht berechenbar"
                  }
                />
                <Row
                  label="Empfohlen absenden bis"
                  value={
                    deadline.recommended_action_on
                      ? formatDate(deadline.recommended_action_on)
                      : "nicht berechenbar"
                  }
                />
                <Row
                  label="Vertragsende"
                  value={
                    deadline.term_ends_on ? formatDate(deadline.term_ends_on) : "nicht berechenbar"
                  }
                />
              </dl>
              {deadline.reason && <p className="insurance-note">{deadline.reason}</p>}
              {canEdit && (
                <p className="insurance-note">
                  Countdown und Erinnerungen setzen eine bestätigte Frist voraus.
                  {policy.notice_terms_source !== "user_confirmed" &&
                    " Prüfe die Fristlänge an deiner Police."}
                </p>
              )}
            </details>
          </section>

          {/* Beitrag: die Police zeigt ihn an, sie fuehrt ihn nicht. */}
          <section
            className="insurance-detail-section"
            aria-labelledby="insurance-premium-title"
            data-policy-focus="premium"
            tabIndex={-1}
          >
            <h3 id="insurance-premium-title">Beitrag</h3>
            {premium.kind === "contract" && (
              <div className="insurance-premium">
                <dl className="insurance-kv">
                  <Row
                    label="Beitrag"
                    value={
                      premium.contract_amount_minor === null
                        ? "nicht erfasst"
                        : formatMinorUnitsAsEuro(premium.contract_amount_minor)
                    }
                    origin={frequencyLabel(premium.contract_frequency)}
                  />
                  {premium.yearly_in_fixed_costs_minor !== null && (
                    <Row
                      label="Im Jahr"
                      value={formatMinorUnitsAsEuro(premium.yearly_in_fixed_costs_minor)}
                      origin="zählt in die Fixkosten"
                    />
                  )}
                </dl>
                {premium.contract_id ? (
                  <Link
                    className="insurance-link-out"
                    to={`/fixkosten?contract_id=${premium.contract_id}`}
                  >
                    Zum Vertrag{premium.contract_name ? ` · ${premium.contract_name}` : ""}{" "}
                    <span aria-hidden="true">→</span>
                  </Link>
                ) : (
                  <p className="insurance-note">
                    Beitrag im Vertrag{premium.contract_name ? ` „${premium.contract_name}“` : ""}
                  </p>
                )}
              </div>
            )}
            {premium.kind === "external" && (
              <div className="insurance-premium">
                <dl className="insurance-kv">
                  <Row
                    label="Beitrag"
                    value={
                      premium.external_premium_minor === null
                        ? "nicht erfasst"
                        : formatMinorUnitsAsEuro(premium.external_premium_minor)
                    }
                    origin={frequencyLabel(premium.external_frequency)}
                  />
                  <Row
                    label="Wer zahlt"
                    value={
                      premium.premium_payer
                        ? PREMIUM_PAYER_LABEL[premium.premium_payer]
                        : "nicht benannt"
                    }
                    origin={premium.premium_payer_note}
                  />
                </dl>
                <p className="card-body">Zählt nicht in die Fixkosten des Haushalts.</p>
              </div>
            )}
            {premium.kind === "none" && (
              <>
                <p className="card-body">Kein Beitrag hinterlegt.</p>
                <details className="insurance-record-disclosure insurance-record-disclosure--quiet">
                  <summary>Erfassung im Vertrag</summary>
                  <p className="insurance-note">
                    Trage selbst gezahlte Beiträge im Vertrag ein, damit sie in Budget und Vorschau
                    einfließen. Das geht auch ohne angebundenes Konto.
                  </p>
                </details>
              </>
            )}
          </section>

          {/* Zweck: der Vorbehalt steht ueber dem Text, den er einordnet, nicht
            als Fussnote darunter. */}
          <section className="insurance-detail-section" aria-labelledby="insurance-purpose-title">
            <details className="insurance-record-disclosure">
              <summary id="insurance-purpose-title">
                {coveragesFromPolicy
                  ? "Erfasster Schutz und Katalog"
                  : "Typischer Schutz laut Katalog"}
              </summary>
              {purposeLoading && <p className="card-body">Der Zwecktext wird geladen …</p>}
              {purposeError && (
                <p className="insurance-error" role="alert">
                  {purposeError}
                </p>
              )}
              {purpose && (
                <div className="insurance-purpose">
                  <p className="insurance-purpose-caveat">{purpose.caveat}</p>
                  <p className="insurance-purpose-text">{purpose.purpose_long}</p>
                  <div className="insurance-coverage-split">
                    <div>
                      <h4>{coverageHeadings[0]}</h4>
                      {purpose.typically_covers.length === 0 ? (
                        <p className="card-body">Keine Angaben erfasst.</p>
                      ) : (
                        <ul>
                          {purpose.typically_covers.map((entry) => (
                            <li key={entry}>{entry}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div>
                      <h4>{coverageHeadings[1]}</h4>
                      {purpose.typically_not_covers.length === 0 ? (
                        <p className="card-body">Keine Angaben erfasst.</p>
                      ) : (
                        <ul>
                          {purpose.typically_not_covers.map((entry) => (
                            <li key={entry}>{entry}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                  {/* Der Vorbehalt oben ordnet den Zwecktext ein - der bleibt
                    auch dann die Aussage des Katalogs, wenn die Spalten es
                    nicht mehr sind. Fuer die Spalten wird er deshalb hier
                    ausdruecklich zurueckgenommen. */}
                  {coveragesFromPolicy && (
                    <p className="insurance-purpose-source">
                      Diese beiden Spalten stammen aus den Bausteinen, die im Register „Deckung“ an
                      dieser Police erfasst sind – nicht aus dem Katalog. Der Vorbehalt oben gilt
                      für sie nicht.
                    </p>
                  )}
                  {purpose.source_url && (
                    <p className="insurance-purpose-source">
                      Quelle:{" "}
                      <a href={purpose.source_url} target="_blank" rel="noreferrer">
                        {purpose.source_url}
                      </a>
                      {purpose.source_checked_on &&
                        ` · Stand ${formatDate(purpose.source_checked_on)}`}
                    </p>
                  )}
                  {purpose.purpose_note && (
                    <p className="insurance-purpose-note">Ihr Zusatz: „{purpose.purpose_note}“</p>
                  )}
                </div>
              )}
            </details>
          </section>

          <div className="insurance-completeness">
            <span>
              {policy.completeness_filled} von {policy.completeness_total} Angaben erfasst
            </span>
            <span className="insurance-completeness-bar" aria-hidden="true">
              <span style={{ width: `${completenessShare}%` }} />
            </span>
          </div>
        </TabPanel>

        {/* Register "Beiträge". Der Bereich wird erst gebaut, wenn er
            gewaehlt ist - `TabPanel` rendert nichts, solange sein Register
            geschlossen ist, und der Treppenverlauf holt dann auch keine
            Zeitreihe, die niemand ansieht. */}
        {premiumRegister && (
          <TabPanel idPrefix={TAB_PREFIX} tabKey="premium" active={activeTab}>
            <PremiumHistory
              policy={policy}
              data={premiumRegister}
              today={today}
              onOpenEditor={(editor) => showWork({ kind: "premium", editor })}
            />
          </TabPanel>
        )}

        {/* Personen, Objekte, Kennzeichen und Deckung. Die vier Register holen
            ihren Bestand selbst - erst beim Oeffnen, weil `TabPanel` sie vorher
            gar nicht baut. Der Weg ueber durchgereichte Eigenschaften waere hier der schlechtere: Personen,
            Objekte, Zulassungen und Bausteine sind vier Abfragen, die niemand
            braucht, solange die Uebersicht offen ist. */}
        <TabPanel idPrefix={TAB_PREFIX} tabKey="coverage" active={activeTab}>
          <CoverageEditor policy={policy} canEdit={canEdit} />
        </TabPanel>
        <TabPanel idPrefix={TAB_PREFIX} tabKey="persons" active={activeTab}>
          <PersonsEditor policy={policy} canEdit={canEdit} />
        </TabPanel>
        <TabPanel idPrefix={TAB_PREFIX} tabKey="objects" active={activeTab}>
          <ObjectsPanel policy={policy} canEdit={canEdit} lines={lines} />
        </TabPanel>
        <TabPanel idPrefix={TAB_PREFIX} tabKey="registrations" active={activeTab}>
          <RegistrationHistoryPanel policy={policy} canEdit={canEdit} />
        </TabPanel>

        {/* Register "Schäden". Wie die vier Register davor holt es seinen Bestand
            selbst - und es entsteht gar nicht erst, wo Vorgaenge fachlich
            nicht hingehoeren. */}
        <TabPanel idPrefix={TAB_PREFIX} tabKey="documents" active={activeTab}>
          <EntityDocuments
            entityType="insurance_policy"
            entityId={policy.id}
            entityLabel={`der Police ${policy.line_label} · ${policy.insurer_name}`}
          />
        </TabPanel>

        {claimsTabAllowed && claimsVisited && (
          <div
            role="tabpanel"
            id={`${TAB_PREFIX}-panel-claims`}
            aria-labelledby={`${TAB_PREFIX}-tab-claims`}
            hidden={activeTab !== "claims"}
            tabIndex={0}
          >
            <ClaimTable
              policy={policy}
              canEdit={canEdit}
              today={today}
              createRequest={createClaimRequest}
              onOpenClaim={(claim) => showWork({ kind: "claim", id: claim.id, title: claim.title })}
            />
          </div>
        )}
      </div>
      {work?.kind === "claim" && (
        <ClaimDetailModal
          key={work.id}
          claimId={work.id}
          policy={policy}
          canEdit={canEdit}
          today={today}
        />
      )}
      {work?.kind === "premium" && premiumRegister && (
        <PremiumEditor
          policy={policy}
          data={premiumRegister}
          kind={work.editor}
          onClose={closeWork}
          embedded
        />
      )}
    </DetailPanel>
  );
}
