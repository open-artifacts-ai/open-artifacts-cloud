// Workspace owner Screen 2 onboarding profile contract (cloud #1192, oa #6109).
// Pure TypeScript constants and types (no node:*, no external deps) so Workers,
// Node tools, and the Admin SPA can all import the same canonical allowlists.

export const ONBOARDING_USE_CASES = [
  "personal_notes",
  "team_docs",
  "product_engineering",
  "client_deliverables",
  "writing_kb",
] as const;
export type OnboardingUseCase = (typeof ONBOARDING_USE_CASES)[number];

export const ONBOARDING_PRIMARY_ROLES = [
  "founder_exec",
  "product",
  "engineering",
  "design",
  "operations",
  "research",
  "other",
] as const;
export type OnboardingPrimaryRole = (typeof ONBOARDING_PRIMARY_ROLES)[number];

export const ONBOARDING_COMPANY_SIZES = [
  "just_me",
  "2_10",
  "11_50",
  "51_200",
  "200_plus",
] as const;
export type OnboardingCompanySize = (typeof ONBOARDING_COMPANY_SIZES)[number];

export const ONBOARDING_FILTER_UNSET = "unset" as const;

export const ONBOARDING_USE_CASE_FILTERS = [
  ...ONBOARDING_USE_CASES,
  ONBOARDING_FILTER_UNSET,
] as const;
export type OnboardingUseCaseFilter =
  (typeof ONBOARDING_USE_CASE_FILTERS)[number];

export const ONBOARDING_PRIMARY_ROLE_FILTERS = [
  ...ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_FILTER_UNSET,
] as const;
export type OnboardingPrimaryRoleFilter =
  (typeof ONBOARDING_PRIMARY_ROLE_FILTERS)[number];

export const ONBOARDING_COMPANY_SIZE_FILTERS = [
  ...ONBOARDING_COMPANY_SIZES,
  ONBOARDING_FILTER_UNSET,
] as const;
export type OnboardingCompanySizeFilter =
  (typeof ONBOARDING_COMPANY_SIZE_FILTERS)[number];

export interface OnboardingProfile {
  useCase: OnboardingUseCase | null;
  primaryRole: OnboardingPrimaryRole | null;
  companySize: OnboardingCompanySize | null;
  updatedAt: number;
}

const USE_CASE_SET: ReadonlySet<string> = new Set(ONBOARDING_USE_CASES);
const PRIMARY_ROLE_SET: ReadonlySet<string> = new Set(ONBOARDING_PRIMARY_ROLES);
const COMPANY_SIZE_SET: ReadonlySet<string> = new Set(ONBOARDING_COMPANY_SIZES);

export function isOnboardingUseCase(v: unknown): v is OnboardingUseCase {
  return typeof v === "string" && USE_CASE_SET.has(v);
}

export function isOnboardingPrimaryRole(
  v: unknown,
): v is OnboardingPrimaryRole {
  return typeof v === "string" && PRIMARY_ROLE_SET.has(v);
}

export function isOnboardingCompanySize(
  v: unknown,
): v is OnboardingCompanySize {
  return typeof v === "string" && COMPANY_SIZE_SET.has(v);
}
