import { NavIcon } from "../NavIcon";
import type { RiskField } from "../../lib/insuranceApi";
import { RISK_AREAS } from "./insurancePresentation";

export function InsuranceAreaIcon({ area }: { area: RiskField }) {
  return (
    <span className="insurance-area-icon" aria-hidden="true">
      {area === "mobility" ? (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m5 11 2-5h10l2 5M4 11h16a2 2 0 0 1 2 2v4H2v-4a2 2 0 0 1 2-2ZM5 17v2m14-2v2M6 14h1m10 0h1" />
        </svg>
      ) : (
        <NavIcon name={RISK_AREAS[area]?.icon ?? "folder"} className="insurance-glyph" />
      )}
    </span>
  );
}
