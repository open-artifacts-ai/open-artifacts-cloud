import {
  ONBOARDING_COMPANY_SIZE_FILTERS,
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_FILTER_UNSET,
  ONBOARDING_PRIMARY_ROLE_FILTERS,
  ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_USE_CASE_FILTERS,
  ONBOARDING_USE_CASES,
  type OnboardingCompanySize,
  type OnboardingCompanySizeFilter,
  type OnboardingPrimaryRole,
  type OnboardingPrimaryRoleFilter,
  type OnboardingProfile,
  type OnboardingUseCase,
  type OnboardingUseCaseFilter,
} from "@oa/provision/onboarding-profile";

export const ONBOARDING_USE_CASE_LABELS: Record<OnboardingUseCase, string> = {
  personal_notes: "Personal notes & research",
  team_docs: "Team docs & decisions",
  product_engineering: "Product & engineering",
  client_deliverables: "Client deliverables",
  writing_kb: "Writing & knowledge base",
};

export const ONBOARDING_PRIMARY_ROLE_LABELS: Record<
  OnboardingPrimaryRole,
  string
> = {
  founder_exec: "Founder / Exec",
  product: "Product",
  engineering: "Engineering",
  design: "Design",
  operations: "Operations",
  research: "Research",
  other: "Other",
};

export const ONBOARDING_COMPANY_SIZE_LABELS: Record<
  OnboardingCompanySize,
  string
> = {
  just_me: "Just me",
  "2_10": "2-10",
  "11_50": "11-50",
  "51_200": "51-200",
  "200_plus": "200+",
};

export const ONBOARDING_NOT_SET_LABEL = "Not set";

export {
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_FILTER_UNSET,
  ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_USE_CASES,
};

const USE_CASE_FILTER_SET: ReadonlySet<string> = new Set(
  ONBOARDING_USE_CASE_FILTERS,
);
const PRIMARY_ROLE_FILTER_SET: ReadonlySet<string> = new Set(
  ONBOARDING_PRIMARY_ROLE_FILTERS,
);
const COMPANY_SIZE_FILTER_SET: ReadonlySet<string> = new Set(
  ONBOARDING_COMPANY_SIZE_FILTERS,
);

export const parseUseCaseFilter = (
  v: unknown,
): OnboardingUseCaseFilter | undefined =>
  typeof v === "string" && USE_CASE_FILTER_SET.has(v)
    ? (v as OnboardingUseCaseFilter)
    : undefined;

export const parsePrimaryRoleFilter = (
  v: unknown,
): OnboardingPrimaryRoleFilter | undefined =>
  typeof v === "string" && PRIMARY_ROLE_FILTER_SET.has(v)
    ? (v as OnboardingPrimaryRoleFilter)
    : undefined;

export const parseCompanySizeFilter = (
  v: unknown,
): OnboardingCompanySizeFilter | undefined =>
  typeof v === "string" && COMPANY_SIZE_FILTER_SET.has(v)
    ? (v as OnboardingCompanySizeFilter)
    : undefined;

export function hasRecordedOnboardingProfile(
  profile: OnboardingProfile | undefined,
): profile is OnboardingProfile {
  return (
    profile !== undefined &&
    (profile.useCase !== null ||
      profile.primaryRole !== null ||
      profile.companySize !== null)
  );
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "Dec 30, 2026" (UTC), matching the Onboarding Profile DoR format. */
export function fmtProfileDate(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function OnboardingProfileCard({
  profile,
}: {
  profile: OnboardingProfile | undefined;
}) {
  const recorded = hasRecordedOnboardingProfile(profile);
  const useCaseLabel = profile?.useCase
    ? ONBOARDING_USE_CASE_LABELS[profile.useCase]
    : null;
  const roleLabel = profile?.primaryRole
    ? ONBOARDING_PRIMARY_ROLE_LABELS[profile.primaryRole]
    : null;
  const sizeLabel = profile?.companySize
    ? ONBOARDING_COMPANY_SIZE_LABELS[profile.companySize]
    : null;

  return (
    <section
      className="oa-card oa-profile-card"
      data-testid="onboarding-profile-card"
      aria-label="Onboarding profile"
    >
      <div className="oa-card-head">
        <h2>Onboarding profile</h2>
        <span className="oa-card-head-meta">
          {recorded ? "Screen 2" : "Not recorded"}
        </span>
      </div>
      <dl className="oa-kv-list">
        <div className="oa-kv-row">
          <dt>Use case</dt>
          <dd className={useCaseLabel ? undefined : "is-not-set"}>
            {useCaseLabel ?? ONBOARDING_NOT_SET_LABEL}
          </dd>
        </div>
        <div className="oa-kv-row">
          <dt>Primary role</dt>
          <dd className={roleLabel ? undefined : "is-not-set"}>
            {roleLabel ?? ONBOARDING_NOT_SET_LABEL}
          </dd>
        </div>
        <div className="oa-kv-row">
          <dt>Company size</dt>
          <dd className={sizeLabel ? "is-mono" : "is-not-set"}>
            {sizeLabel ?? ONBOARDING_NOT_SET_LABEL}
          </dd>
        </div>
      </dl>
      <div className="oa-card-foot">
        {recorded ? (
          <span>
            Captured from Screen 2 · {fmtProfileDate(profile.updatedAt)}
          </span>
        ) : (
          <span className="oa-helper-line">
            Legacy install or onboarding step skipped.
          </span>
        )}
      </div>
    </section>
  );
}
