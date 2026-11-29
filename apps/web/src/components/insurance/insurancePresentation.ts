import {
  NEEDS_OUTCOME_LABEL,
  type NeedsCompletenessItem,
  type NeedsFinding,
  type RiskField,
} from "../../lib/insuranceApi";

export const RISK_AREAS: Record<RiskField, { label: string; icon: string }> = {
  health: { label: "Gesundheit", icon: "heart" },
  income: { label: "Einkommen & Beruf", icon: "trending-up" },
  liability: { label: "Haftung", icon: "umbrella" },
  property: { label: "Wohnen & Eigentum", icon: "home" },
  mobility: { label: "Mobilität", icon: "car" },
  retirement: { label: "Altersvorsorge", icon: "target" },
  legal: { label: "Rechtsschutz", icon: "file-text" },
  other: { label: "Sonstiges", icon: "folder" },
};

/** Nur die vom Server für genau diese Prüfung benannten Datenfelder. */
export function missingFieldForFinding(finding: NeedsFinding, missing: NeedsCompletenessItem[]) {
  if (finding.outcome !== "unclear") return undefined;
  const candidates = missing.filter((item) => item.blocks_rule_keys.includes(finding.rule_key));
  return (
    (finding.person_id
      ? candidates.find((item) => item.person_id === finding.person_id)
      : undefined) ?? candidates.find((item) => item.person_id == null)
  );
}

export const INSURANCE_OVERVIEW_QUESTION =
  "Fasse meine erfassten Versicherungen übersichtlich zusammen. Nenne die hinterlegten Beiträge und offene Angaben. Unterscheide Vertragsbeiträge von Beiträgen außerhalb der Fixkosten und bestätigte von angenommenen Angaben. Verlinke die Quellen in meinem Bestand. Gib keine Tarif-, Anbieter- oder Kündigungsempfehlung und bewerte nicht meinen Versicherungsschutz.";

export const INSURANCE_DEADLINES_QUESTION =
  "Welche bestätigten Versicherungsfristen stehen an und welche Angaben zu Fristen fehlen noch in meinem Bestand? Unterscheide das Fristende vom empfohlenen Handlungsdatum und kennzeichne angenommene Termine. Verlinke die zugehörigen Policen, ohne eine Handlung oder Kündigung zu empfehlen.";

export const INSURANCE_CHECK_QUESTION =
  "Hilf mir, meinen erfassten Versicherungsbestand für den regelbasierten Bedarfscheck zu verstehen. Erkläre, welche Informationen in den Policen hinterlegt sind und welche Vertragsangaben ich noch nachschlagen könnte. Fehlende Daten sind kein Nachweis für fehlenden Schutz. Keine Bewertung, keine Tarif-, Anbieter- oder Kündigungsempfehlungen.";

/** Nur den Regeltext in den sichtbaren Chatentwurf übernehmen, keine
 *  Personennamen, Profilfelder, Policen-IDs oder andere Rohdaten. */
export function insuranceFindingQuestion(finding: NeedsFinding): string {
  return [
    "Erkläre mir diesen Hinweis aus dem regelbasierten Versicherungscheck in einfacher Sprache.",
    `Regel ${finding.rule_key}: ${finding.headline}. Status: ${NEEDS_OUTCOME_LABEL[finding.outcome]}.`,
    `Regeltext: ${finding.rationale}`,
    "Erkläre den Unterschied zwischen einer fehlenden Angabe und einem fehlenden Policeneintrag. Sage, was für die Klärung nachzuschlagen wäre, wenn der Hinweis dies erlaubt. Keine individuelle Bewertung, Tarif-, Anbieter- oder Kündigungsempfehlung.",
  ].join("\n\n");
}
