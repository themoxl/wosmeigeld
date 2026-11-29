import { apiFetch } from "./api";
import type { FundingProgramDetail } from "./types";

export type FundingProgramVersion = NonNullable<FundingProgramDetail["current_version"]>;
export type FundingProgramVersionRef = Pick<
  FundingProgramVersion,
  "id" | "source_version" | "retrieved_at" | "valid_from" | "valid_to"
>;

export function listFundingProgramVersions(token: string, householdId: string, programId: string) {
  return apiFetch<FundingProgramVersionRef[]>(
    `/v1/funding/programs/${encodeURIComponent(programId)}/versions`,
    { token, householdId },
  );
}

export function getFundingProgramVersion(
  token: string,
  householdId: string,
  programId: string,
  versionId: string,
) {
  return apiFetch<FundingProgramVersion>(
    `/v1/funding/programs/${encodeURIComponent(programId)}/versions/${encodeURIComponent(versionId)}`,
    { token, householdId },
  );
}
