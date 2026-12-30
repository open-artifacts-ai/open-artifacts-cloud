import {
  ONBOARDING_COMPANY_SIZE_FILTERS,
  ONBOARDING_FILTER_UNSET,
  ONBOARDING_PRIMARY_ROLE_FILTERS,
  ONBOARDING_USE_CASE_FILTERS,
  type OnboardingProfile,
} from "@oa/provision/onboarding-profile";
import { PAGE_LIMIT } from "@oa/provisioning-contract";
import { FIXTURE_IDS } from "@oa/provisioning-contract/fixtures";
import type { ProvisioningMock } from "@oa/provisioning-contract/mocks";
import { type HttpHandler, HttpResponse, http } from "msw";

/**
 * Realistic onboarding profiles for the default mock fleet (cloud #1192):
 * - leo: completed Screen 2 profile
 * - acme: partial profile (companySize unset)
 * - broken: omitted (legacy/skipped -> Not set)
 */
export const MOCK_ONBOARDING_PROFILES: Record<string, OnboardingProfile> = {
  [FIXTURE_IDS.leo]: {
    useCase: "team_docs",
    primaryRole: "engineering",
    companySize: "11_50",
    updatedAt: Date.UTC(2026, 11, 30, 14, 0, 0),
  },
  [FIXTURE_IDS.acme]: {
    useCase: "personal_notes",
    primaryRole: "research",
    companySize: null,
    updatedAt: Date.UTC(2026, 11, 29, 10, 0, 0),
  },
};

const USE_CASE_SET: ReadonlySet<string> = new Set(ONBOARDING_USE_CASE_FILTERS);
const PRIMARY_ROLE_SET: ReadonlySet<string> = new Set(
  ONBOARDING_PRIMARY_ROLE_FILTERS,
);
const COMPANY_SIZE_SET: ReadonlySet<string> = new Set(
  ONBOARDING_COMPANY_SIZE_FILTERS,
);

export function matchesOnboardingFilter(
  profile: OnboardingProfile | undefined,
  filter: {
    use_case?: string;
    primary_role?: string;
    company_size?: string;
  },
): boolean {
  if (filter.use_case) {
    if (filter.use_case === ONBOARDING_FILTER_UNSET) {
      if (profile?.useCase != null) return false;
    } else if (profile?.useCase !== filter.use_case) {
      return false;
    }
  }
  if (filter.primary_role) {
    if (filter.primary_role === ONBOARDING_FILTER_UNSET) {
      if (profile?.primaryRole != null) return false;
    } else if (profile?.primaryRole !== filter.primary_role) {
      return false;
    }
  }
  if (filter.company_size) {
    if (filter.company_size === ONBOARDING_FILTER_UNSET) {
      if (profile?.companySize != null) return false;
    } else if (profile?.companySize !== filter.company_size) {
      return false;
    }
  }
  return true;
}

const queryTag = (filters: Record<string, string | undefined>) =>
  `R2:${JSON.stringify(
    Object.entries(filters)
      .filter(([, v]) => v !== undefined && v !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  )}`;

const encodeCursor = (offset: number, tag: string) =>
  btoa(JSON.stringify({ q: tag, k: offset }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const decodeCursor = (cursor: string, tag: string): number | null => {
  try {
    const o = JSON.parse(
      atob(cursor.replaceAll("-", "+").replaceAll("_", "/")),
    ) as { q?: unknown; k?: unknown };
    return o?.q === tag && Number.isInteger(o.k) && (o.k as number) >= 0
      ? (o.k as number)
      : null;
  } catch {
    return null;
  }
};

function badInput(message: string, fields?: string[]) {
  return HttpResponse.json(
    {
      error: {
        code: "invalid_input",
        message,
        ...(fields ? { details: { fields } } : {}),
      },
    },
    { status: 400 },
  );
}

/**
 * Extends the contract provisioning MSW mock with cloud #1192 onboarding
 * profile data and query filtering (`use_case`, `primary_role`, `company_size`,
 * including `"unset"`) on R2 and R3 without issuing extra fetch calls.
 */
export function wrapProvisioningMockWithOnboarding(
  base: ProvisioningMock,
  profiles: Record<string, OnboardingProfile> = MOCK_ONBOARDING_PROFILES,
): ProvisioningMock {
  const findBase = (header: string): HttpHandler | undefined =>
    base.handlers.find((h) => h.info.header === header);

  const baseList = findBase("GET */api/v1/installs");
  const baseDetail = findBase("GET */api/v1/installs/:id");
  const rest = base.handlers.filter((h) => h !== baseList && h !== baseDetail);

  const wrapped: HttpHandler[] = [];

  if (baseList) {
    wrapped.push(
      http.get("*/api/v1/installs", async ({ request, requestId }) => {
        const url = new URL(request.url);
        const useCase = url.searchParams.get("use_case") ?? undefined;
        const primaryRole = url.searchParams.get("primary_role") ?? undefined;
        const companySize = url.searchParams.get("company_size") ?? undefined;

        const badFields: string[] = [];
        if (useCase !== undefined && !USE_CASE_SET.has(useCase))
          badFields.push("query.use_case");
        if (primaryRole !== undefined && !PRIMARY_ROLE_SET.has(primaryRole))
          badFields.push("query.primary_role");
        if (companySize !== undefined && !COMPANY_SIZE_SET.has(companySize))
          badFields.push("query.company_size");
        if (badFields.length > 0) return badInput("invalid input", badFields);

        const rawLimit = url.searchParams.get("limit");
        const limit =
          rawLimit !== null
            ? Number.parseInt(rawLimit, 10)
            : PAGE_LIMIT.default;
        const cursor = url.searchParams.get("cursor") ?? undefined;

        const state = url.searchParams.get("state") ?? undefined;
        const source = url.searchParams.get("source") ?? undefined;
        const q = url.searchParams.get("q") ?? undefined;

        const baseUrl = new URL(request.url);
        baseUrl.searchParams.delete("use_case");
        baseUrl.searchParams.delete("primary_role");
        baseUrl.searchParams.delete("company_size");
        baseUrl.searchParams.delete("cursor");
        baseUrl.searchParams.set("limit", String(PAGE_LIMIT.max));

        const res = await baseList.run({
          request: new Request(baseUrl.href, { headers: request.headers }),
          requestId,
        });
        if (res?.response?.status !== 200) {
          return res?.response;
        }
        const body = (await res.response.json()) as {
          items: Array<{ id: string; [k: string]: unknown }>;
          nextCursor: string | null;
        };

        const enriched = body.items
          .map((item) => {
            const op = profiles[item.id];
            const telemetry =
              item.telemetry === undefined && item.id === FIXTURE_IDS.leo
                ? {
                    lastActiveAt: Date.now() - 12 * 60_000,
                    creators30d: 18,
                    storageBytes: 3_900_000_000,
                  }
                : undefined;
            return {
              ...item,
              ...(telemetry ? { telemetry } : {}),
              ...(op ? { onboardingProfile: op } : {}),
            };
          })
          .filter((item) =>
            matchesOnboardingFilter(
              (item as { onboardingProfile?: OnboardingProfile })
                .onboardingProfile,
              {
                use_case: useCase,
                primary_role: primaryRole,
                company_size: companySize,
              },
            ),
          );

        const tag = queryTag({
          state,
          source,
          q,
          use_case: useCase,
          primary_role: primaryRole,
          company_size: companySize,
        });
        let start = 0;
        if (cursor !== undefined) {
          const decoded = decodeCursor(cursor, tag);
          if (decoded === null) return badInput("bad cursor");
          start = decoded;
        }
        const safeLimit =
          Number.isInteger(limit) && limit > 0 ? limit : PAGE_LIMIT.default;
        const slice = enriched.slice(start, start + safeLimit);
        const nextCursor =
          start + safeLimit < enriched.length
            ? encodeCursor(start + safeLimit, tag)
            : null;
        return HttpResponse.json({ items: slice, nextCursor });
      }),
    );
  }

  if (baseDetail) {
    wrapped.push(
      http.get("*/api/v1/installs/:id", async ({ request, requestId }) => {
        const res = await baseDetail.run({ request, requestId });
        if (res?.response?.status !== 200) {
          return res?.response;
        }
        const body = (await res.response.json()) as {
          id: string;
          [k: string]: unknown;
        };
        const op = profiles[body.id];
        return HttpResponse.json(
          op ? { ...body, onboardingProfile: op } : body,
        );
      }),
    );
  }

  return {
    ...base,
    handlers: [...wrapped, ...rest],
  };
}
