import type {
  OnboardingCompanySizeFilter,
  OnboardingPrimaryRoleFilter,
  OnboardingUseCaseFilter,
} from "@oa/provision/onboarding-profile";
import {
  type Attention,
  type InstallState,
  InstallStateSchema,
  type JobListItem,
  type World,
} from "@oa/provisioning-contract";
import {
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@oa/ui/shadcn";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import type { AdminInstallSummary } from "../api/client";
import { installsQuery, worldQuery } from "../api/queries";
import { Pager } from "../components/Bits";
import { fmtBytes, fmtInt, fmtRelShort } from "../components/format";
import {
  alertLabel,
  fmtClock,
  fmtDay,
  HEALTH_LABEL,
  HEALTH_TONE,
  JOB_VERB,
  jobTarget,
  providerLabel,
  STATE_LABEL,
  STATE_TONE,
  stepCount,
  tierText,
} from "../components/labels";
import {
  fmtProfileDate,
  hasRecordedOnboardingProfile,
  ONBOARDING_COMPANY_SIZE_LABELS,
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_FILTER_UNSET,
  ONBOARDING_NOT_SET_LABEL,
  ONBOARDING_PRIMARY_ROLE_LABELS,
  ONBOARDING_PRIMARY_ROLES,
  ONBOARDING_USE_CASE_LABELS,
  ONBOARDING_USE_CASES,
  parseCompanySizeFilter,
  parsePrimaryRoleFilter,
  parseUseCaseFilter,
} from "../components/onboardingProfile";
import { canSeePii, useCan, useEnv, useMe } from "../hooks/useEnv";
import { usePaging } from "../hooks/usePaging";
import { LoadError } from "../layout/LoadError";

export const SEARCH_DELAY_MS = 300;
/** The state filter's "any state" value (Radix Select has no empty value). */
const ALL = "all";
/**
 * The list filter in the URL (`?state=`): an install state, sent as R2
 * `state`, or "attention", which R2 has no param for. That one lists the
 * loaded page's installs that appear in the world's attention list.
 */
export const ATTENTION = "attention";
export type StateFilter = InstallState | typeof ATTENTION;
export const parseStateFilter = (v: unknown): StateFilter | undefined =>
  v === ATTENTION || InstallStateSchema.safeParse(v).success
    ? (v as StateFilter)
    : undefined;

type TileDef = { f: StateFilter; label: string; n: number; id: string };

/** One status tile that filters the list; pressed while it is the filter. */
function TileButton({
  t,
  filter,
  onPick,
  className = "oa-tile oa-tile-btn",
}: {
  t: TileDef;
  filter: StateFilter | undefined;
  onPick: (f: StateFilter | undefined) => void;
  className?: string;
}) {
  const on = filter === t.f;
  return (
    <button
      type="button"
      className={`${className} ${t.f === ATTENTION && t.n > 0 ? "warn" : ""}`}
      data-testid={t.id}
      aria-pressed={on}
      onClick={() => onPick(on ? undefined : t.f)}
    >
      <span className="k">{t.label}</span>
      <span className="v">{t.n}</span>
    </button>
  );
}

function Tiles({
  world,
  filter,
  onPick,
}: {
  world: World;
  filter: StateFilter | undefined;
  onPick: (f: StateFilter | undefined) => void;
}) {
  const by = world.installs.byState;
  // Installs, not alerts: one install with two alerts counts once.
  const attention = new Set(world.attention.map((a) => a.installId)).size;
  const tok = world.provisioningToken;
  const tile = (t: TileDef) => (
    <TileButton key={t.f} t={t} filter={filter} onPick={onPick} />
  );
  return (
    <section className="oa-tiles" aria-label="Overview">
      {tile({ f: "active", label: "Active", n: by.active, id: "tile-active" })}
      {tile({
        f: "provisioning",
        label: "Creating",
        n: by.provisioning,
        id: "tile-creating",
      })}
      {/* Paused and Deleted, restorable: one tile, each half filters on its own. */}
      <div className="oa-tile oa-tile-split">
        <TileButton
          t={{
            f: "suspended",
            label: "Paused",
            n: by.suspended,
            id: "tile-paused",
          }}
          filter={filter}
          onPick={onPick}
          className="oa-tile-seg"
        />
        <TileButton
          t={{
            f: "deleting",
            label: STATE_LABEL.deleting,
            n: by.deleting,
            id: "tile-deleting",
          }}
          filter={filter}
          onPick={onPick}
          className="oa-tile-seg"
        />
      </div>
      {tile({
        f: ATTENTION,
        label: "Needs attention",
        n: attention,
        id: "tile-attention",
      })}
      <div
        className={`oa-tile ${tok.status === "active" ? "" : "warn"}`}
        data-testid="tile-token"
      >
        <div className="k">Provisioning token</div>
        <div className="v">
          {tok.status === "invalid"
            ? "Not working"
            : tok.daysLeft === null
              ? "No end date"
              : tok.daysLeft}{" "}
          {tok.daysLeft !== null && tok.status !== "invalid" && (
            <small>days left</small>
          )}
        </div>
      </div>
      <div className="oa-tile" data-testid="tile-prodclean">
        <div className="k">Prod clean</div>
        <div className="v">
          {world.prodClean ? (
            <>
              {fmtClock(world.prodClean.at)}{" "}
              <small>{world.prodClean.ok ? "passed" : "failed"}</small>
            </>
          ) : (
            <small>never run</small>
          )}
        </div>
      </div>
    </section>
  );
}

/** What the State cell says: the label, then what a running job or an alert adds. */
function StateCell({
  i,
  job,
  alerts,
}: {
  i: AdminInstallSummary;
  job: JobListItem | undefined;
  alerts: Attention[];
}) {
  const failedHere = alerts.find((a) => a.kind === "job_failed" && a.code);
  const step = job ? stepCount(job) : null;
  const bar = step && (
    <span className="oa-mini" aria-hidden="true">
      <b style={{ width: `${step.of ? (100 * step.n) / step.of : 0}%` }} />
    </span>
  );
  return (
    <>
      <span className="oa-st" data-tone={STATE_TONE[i.state]}>
        {STATE_LABEL[i.state]}
      </span>
      {job && step && i.state === "active" && job.status !== "done" && (
        <span className="oa-chip oa-chip-accent">
          {JOB_VERB[job.kind].ing}
          {jobTarget(job.args) ? ` to ${jobTarget(job.args)}` : ""} · {step.n}/
          {step.of}
          {bar}
        </span>
      )}
      {step && i.state === "provisioning" && (
        <span className="oa-chip oa-chip-accent">
          Creating · {step.n}/{step.of}
          {bar}
        </span>
      )}
      {i.state === "failed" && failedHere?.code && (
        <span className="oa-chip oa-chip-danger oa-code">
          {failedHere.code}
        </span>
      )}
    </>
  );
}

type SortKey =
  | "slug"
  | "version"
  | "lastActiveAt"
  | "creators30d"
  | "storageBytes"
  | "createdAt";
const SORTS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: "slug", label: "Install" },
  { key: "version", label: "Release" },
  { key: "lastActiveAt", label: "Last active" },
  { key: "creators30d", label: "Creators", numeric: true },
  { key: "storageBytes", label: "Storage", numeric: true },
  { key: "createdAt", label: "Created" },
];

function sortValue(
  i: AdminInstallSummary,
  key: SortKey,
): string | number | null {
  if (key === "lastActiveAt") return i.telemetry?.lastActiveAt ?? null;
  if (key === "creators30d") return i.telemetry?.creators30d ?? null;
  if (key === "storageBytes") return i.telemetry?.storageBytes ?? null;
  return i[key] ?? null;
}

export function Installs() {
  // The overview is R27; a session it refuses (the test admin) skips it.
  const world = useQuery({ ...worldQuery(), enabled: useCan("R27") });
  const env = useEnv();
  const mayCreate = useCan("R4");
  // R2's q matches owner email only for a pii caller (#1074).
  const me = useMe().data;
  const searchLabel = canSeePii(me)
    ? "Search slug, id, host or email"
    : "Search slug, id or host";
  const navigate = useNavigate();
  const searchParams = useSearch({ strict: false }) as {
    state?: unknown;
    use_case?: unknown;
    primary_role?: unknown;
    company_size?: unknown;
  };
  const filter = parseStateFilter(searchParams.state);
  const useCase = parseUseCaseFilter(searchParams.use_case);
  const primaryRole = parsePrimaryRoleFilter(searchParams.primary_role);
  const companySize = parseCompanySizeFilter(searchParams.company_size);
  const state = filter === ATTENTION ? undefined : filter;
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null);
  // Keyed on all filters and search: a new one starts at page 1 in the same
  // render, whether picked here or by Back/Forward, so no cursor from the old
  // filter is ever sent with the new one.
  const paging = usePaging(
    `${filter ?? ""}\u0000${q}\u0000${useCase ?? ""}\u0000${primaryRole ?? ""}\u0000${companySize ?? ""}`,
  );
  const updateSearch = (patch: {
    state?: StateFilter | undefined;
    use_case?: OnboardingUseCaseFilter | undefined;
    primary_role?: OnboardingPrimaryRoleFilter | undefined;
    company_size?: OnboardingCompanySizeFilter | undefined;
  }) => {
    const nextState = "state" in patch ? patch.state : filter;
    const nextUseCase = "use_case" in patch ? patch.use_case : useCase;
    const nextRole = "primary_role" in patch ? patch.primary_role : primaryRole;
    const nextSize = "company_size" in patch ? patch.company_size : companySize;
    void navigate({
      to: "/installs",
      search: {
        ...(nextState ? { state: nextState } : {}),
        ...(nextUseCase ? { use_case: nextUseCase } : {}),
        ...(nextRole ? { primary_role: nextRole } : {}),
        ...(nextSize ? { company_size: nextSize } : {}),
      },
    });
  };
  const setFilter = (f: StateFilter | undefined) => updateSearch({ state: f });
  const clearFilters = () => {
    setTyped("");
    setQ("");
    void navigate({ to: "/installs", search: {} });
  };
  // The search runs on the server (R2 `q`) once typing pauses.
  useEffect(() => {
    const next = typed.trim();
    // Nothing typed yet (or back to the applied search): leave the page alone.
    // Resetting here would undo a Next click made before the first tick.
    if (next === q) return;
    const t = setTimeout(() => setQ(next), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [typed, q]);
  const list = useQuery(
    installsQuery({
      cursor: paging.cursor,
      state,
      q: q || undefined,
      use_case: useCase,
      primary_role: primaryRole,
      company_size: companySize,
    }),
  );
  const jobs = useMemo(
    () =>
      new Map((world.data?.jobs.recent ?? []).map((j) => [j.id, j] as const)),
    [world.data],
  );
  const alerted = useMemo(
    () => new Set((world.data?.attention ?? []).map((a) => a.installId)),
    [world.data],
  );
  const rows = useMemo(() => {
    const items = (list.data?.items ?? []).filter(
      (i) => filter !== ATTENTION || alerted.has(i.id),
    );
    if (!sort) return items;
    return [...items].sort((a, b) => {
      const av = sortValue(a, sort.key);
      const bv = sortValue(b, sort.key);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * sort.dir;
    });
  }, [list.data, sort, filter, alerted]);
  const hasOnboardingFilter = !!useCase || !!primaryRole || !!companySize;
  const hasActiveFilters =
    !!filter || !!q || !!typed.trim() || hasOnboardingFilter;
  const filtering = !!filter || !!q || hasOnboardingFilter || paging.canPrev;
  // Nothing to search or filter yet: the empty card carries the next step.
  const none =
    !filtering && list.data?.items.length === 0 && !list.data.nextCursor;
  return (
    <>
      <div className="oa-head">
        <div>
          <h1>Installs</h1>
          {me?.principal === "test-admin" && (
            <p className="oa-sub">
              Test admin: no overview, agent tokens, or actions beyond Create
              and Upgrade.
            </p>
          )}
          {world.data && (
            <p className="oa-sub">
              {world.data.installs.total}{" "}
              {world.data.installs.total === 1 ? "install" : "installs"} on{" "}
              {(env ?? world.data.env) === "prod" ? "production" : "staging"}.
            </p>
          )}
        </div>
      </div>
      {world.data && (
        <>
          <Tiles world={world.data} filter={filter} onPick={setFilter} />
          {world.data.truncated && (
            <p className="oa-note">The overview shows the newest 50 items.</p>
          )}
        </>
      )}
      {world.isError && (
        <LoadError
          title="Couldn't load the overview"
          error={world.error}
          onRetry={() => void world.refetch()}
        />
      )}
      {!none && (
        <div className="oa-tools oa-list-tools">
          <span className="oa-search">
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3 3" />
            </svg>
            <Input
              type="search"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </span>
          <Select
            value={filter ?? ALL}
            onValueChange={(v) => setFilter(parseStateFilter(v))}
          >
            <SelectTrigger aria-label="State" className="oa-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              <SelectItem value={ALL}>All states</SelectItem>
              {InstallStateSchema.options.map((s) => (
                <SelectItem key={s} value={s}>
                  {STATE_LABEL[s]}
                </SelectItem>
              ))}
              <SelectItem value={ATTENTION}>Needs attention</SelectItem>
            </SelectContent>
          </Select>
          <select
            className={`oa-filter-select${useCase ? " is-active" : ""}`}
            data-filter="useCase"
            aria-label="Use case"
            value={useCase ?? ""}
            onChange={(e) =>
              updateSearch({ use_case: parseUseCaseFilter(e.target.value) })
            }
          >
            <option value="">Use case: All</option>
            {ONBOARDING_USE_CASES.map((uc) => (
              <option key={uc} value={uc}>
                {ONBOARDING_USE_CASE_LABELS[uc]}
              </option>
            ))}
            <option value={ONBOARDING_FILTER_UNSET}>
              {ONBOARDING_NOT_SET_LABEL}
            </option>
          </select>
          <select
            className={`oa-filter-select${primaryRole ? " is-active" : ""}`}
            data-filter="primaryRole"
            aria-label="Primary role"
            value={primaryRole ?? ""}
            onChange={(e) =>
              updateSearch({
                primary_role: parsePrimaryRoleFilter(e.target.value),
              })
            }
          >
            <option value="">Primary role: All</option>
            {ONBOARDING_PRIMARY_ROLES.map((role) => (
              <option key={role} value={role}>
                {ONBOARDING_PRIMARY_ROLE_LABELS[role]}
              </option>
            ))}
            <option value={ONBOARDING_FILTER_UNSET}>
              {ONBOARDING_NOT_SET_LABEL}
            </option>
          </select>
          <select
            className={`oa-filter-select${companySize ? " is-active" : ""}`}
            data-filter="companySize"
            aria-label="Company size"
            value={companySize ?? ""}
            onChange={(e) =>
              updateSearch({
                company_size: parseCompanySizeFilter(e.target.value),
              })
            }
          >
            <option value="">Company size: All</option>
            {ONBOARDING_COMPANY_SIZES.map((sz) => (
              <option key={sz} value={sz}>
                {ONBOARDING_COMPANY_SIZE_LABELS[sz]}
              </option>
            ))}
            <option value={ONBOARDING_FILTER_UNSET}>
              {ONBOARDING_NOT_SET_LABEL}
            </option>
          </select>
          {hasActiveFilters && (
            <button
              type="button"
              className="oa-clear-btn"
              onClick={clearFilters}
            >
              Clear filters
            </button>
          )}
          <span className="oa-spacer" />
          {mayCreate && (
            <Link to="/installs/new" className="oa-cta">
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 3v10M3 8h10" />
              </svg>
              Create install
            </Link>
          )}
        </div>
      )}
      {list.data && !none && (
        <div className="oa-result-row">
          <p className="oa-count" data-testid="installs-count">
            {world.data
              ? paging.canPrev || list.data.nextCursor
                ? `Showing ${rows.length} on this page (${world.data.installs.total} total)`
                : `Showing ${rows.length} of ${world.data.installs.total} ${world.data.installs.total === 1 ? "workspace" : "workspaces"}`
              : `Showing ${rows.length} ${rows.length === 1 ? "workspace" : "workspaces"}`}
          </p>
        </div>
      )}
      {list.isError ? (
        <LoadError
          title="Couldn't load installs"
          error={list.error}
          onRetry={() => void list.refetch()}
        />
      ) : list.data && list.data.items.length === 0 ? (
        filtering ? (
          <div
            className="oa-card oa-empty"
            data-testid="installs-filtered-empty"
          >
            <p>
              {hasOnboardingFilter
                ? "No workspaces match the selected filters."
                : "No installs match."}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                className="oa-clear-btn oa-empty-clear"
                onClick={clearFilters}
              >
                Clear filters
              </button>
            )}
          </div>
        ) : (
          <div className="oa-card oa-empty">
            <p>
              <strong>No installs yet</strong>
            </p>
            <p>
              Create the first one. It runs as a job, and nothing is reachable
              until every check passes.
            </p>
            {mayCreate && (
              <Link to="/installs/new" className="oa-cta oa-empty-cta">
                Create install
              </Link>
            )}
          </div>
        )
      ) : list.data && rows.length === 0 ? (
        // Needs attention filters the loaded page: the next page may have some.
        <>
          <div className="oa-card oa-empty">
            <p>No installs on this page need attention.</p>
          </div>
          <Pager
            canPrev={paging.canPrev}
            next={list.data.nextCursor}
            onPrev={paging.prev}
            onNext={paging.next}
          />
        </>
      ) : list.data ? (
        <>
          {filter === ATTENTION && (
            <p className="oa-note">
              Showing the installs on this page that need attention.
            </p>
          )}
          <div className="oa-tablewrap oa-installs">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortHead s={SORTS[0]} sort={sort} set={setSort} />
                  <TableHead>Tier</TableHead>
                  <TableHead>Use case</TableHead>
                  <TableHead>Primary role</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Health</TableHead>
                  <SortHead s={SORTS[1]} sort={sort} set={setSort} />
                  <TableHead>Sign-in</TableHead>
                  <SortHead s={SORTS[2]} sort={sort} set={setSort} />
                  <SortHead s={SORTS[3]} sort={sort} set={setSort} />
                  <SortHead s={SORTS[4]} sort={sort} set={setSort} />
                  <SortHead s={SORTS[5]} sort={sort} set={setSort} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((i) => {
                  const alerts = (world.data?.attention ?? []).filter(
                    (a) => a.installId === i.id,
                  );
                  const unavailTitle = i.version
                    ? `Unavailable on ${i.version}`
                    : "Unavailable";
                  const lastActive = fmtRelShort(i.telemetry?.lastActiveAt);
                  const creators = i.telemetry?.creators30d;
                  const storage = i.telemetry?.storageBytes;
                  const hasTelemetry =
                    lastActive != null || creators != null || storage != null;
                  const tierLabel = tierText(i);
                  const effectiveTier = i.billingTier ?? i.tier;
                  const tierIsTeam =
                    effectiveTier === "team" || effectiveTier === "business";
                  const profile = i.onboardingProfile;
                  return (
                    <TableRow
                      key={i.id}
                      className={hasTelemetry ? "oa-has-telemetry" : undefined}
                    >
                      <TableCell className="oa-col-install">
                        <Link to="/installs/$id" params={{ id: i.id }}>
                          {i.slug}
                        </Link>
                        <span className="oa-mut">{i.appHost}</span>
                      </TableCell>
                      <TableCell className="oa-col-tier">
                        {tierLabel ? (
                          <span
                            className={`oa-tier-pill${tierIsTeam ? " is-team" : ""}`}
                          >
                            {tierLabel}
                          </span>
                        ) : (
                          <span className="oa-note">–</span>
                        )}
                      </TableCell>
                      <TableCell
                        className="oa-col-usecase"
                        data-label="Use case"
                      >
                        {profile?.useCase ? (
                          <span className="oa-meta-text">
                            {ONBOARDING_USE_CASE_LABELS[profile.useCase]}
                          </span>
                        ) : (
                          <span className="oa-not-set">
                            {ONBOARDING_NOT_SET_LABEL}
                          </span>
                        )}
                      </TableCell>
                      <TableCell
                        className="oa-col-role"
                        data-label="Primary role"
                      >
                        {profile?.primaryRole ? (
                          <span className="oa-pill">
                            {
                              ONBOARDING_PRIMARY_ROLE_LABELS[
                                profile.primaryRole
                              ]
                            }
                          </span>
                        ) : (
                          <span className="oa-not-set">
                            {ONBOARDING_NOT_SET_LABEL}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="oa-col-size" data-label="Size">
                        {profile?.companySize ? (
                          <span className="oa-mono oa-profile-size">
                            {
                              ONBOARDING_COMPANY_SIZE_LABELS[
                                profile.companySize
                              ]
                            }
                          </span>
                        ) : (
                          <span className="oa-not-set">
                            {ONBOARDING_NOT_SET_LABEL}
                          </span>
                        )}
                      </TableCell>
                      <TableCell
                        className="oa-col-updated"
                        data-label="Updated"
                      >
                        {hasRecordedOnboardingProfile(profile) ? (
                          <span className="oa-profile-updated">
                            {fmtProfileDate(profile.updatedAt)}
                          </span>
                        ) : (
                          <span className="oa-not-set">
                            {ONBOARDING_NOT_SET_LABEL}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="oa-col-state" data-testid="state">
                        <StateCell
                          i={i}
                          job={
                            i.activeJobId ? jobs.get(i.activeJobId) : undefined
                          }
                          alerts={alerts}
                        />
                        {alerts
                          .filter(
                            (a) =>
                              !(
                                i.state === "failed" &&
                                (a.kind === "job_failed" ||
                                  a.kind === "install_failed")
                              ),
                          )
                          .map((a) => (
                            <span
                              key={`${a.kind}:${a.since}`}
                              className={`oa-chip ${a.kind === "job_failed" || a.kind === "health_failing" ? "oa-chip-danger" : ""}`}
                              title={a.message ?? undefined}
                            >
                              {alertLabel(a.kind)}
                            </span>
                          ))}
                      </TableCell>
                      <TableCell className="oa-col-health">
                        {i.state === "provisioning" ||
                        i.state === "failed" ||
                        i.state === "deleting" ||
                        i.state === "deleted" ? (
                          <span className="oa-note">–</span>
                        ) : (
                          <span
                            className="oa-st"
                            data-tone={HEALTH_TONE[i.health]}
                          >
                            {HEALTH_LABEL[i.health]}
                          </span>
                        )}
                      </TableCell>
                      <TableCell
                        className={`oa-col-release${i.version ? " oa-mono" : ""}`}
                      >
                        {i.version ?? <span className="oa-note">–</span>}
                      </TableCell>
                      <TableCell className="oa-col-signin">
                        {i.auth.providers.map(providerLabel).join(" · ")}
                        {i.auth.domainCount > 0 &&
                          ` · ${i.auth.domainCount} ${i.auth.domainCount === 1 ? "domain" : "domains"}`}
                      </TableCell>
                      <TableCell className="oa-col-active">
                        {lastActive ?? (
                          <span className="oa-note" title={unavailTitle}>
                            –
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="oa-col-creators num">
                        {creators != null ? (
                          fmtInt(creators)
                        ) : (
                          <span className="oa-note" title={unavailTitle}>
                            –
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="oa-col-storage num">
                        {storage != null ? (
                          fmtBytes(storage)
                        ) : (
                          <span className="oa-note" title={unavailTitle}>
                            –
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="oa-col-created oa-note">
                        {fmtDay(i.createdAt)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <Pager
            canPrev={paging.canPrev}
            next={list.data.nextCursor}
            onPrev={paging.prev}
            onNext={paging.next}
          />
        </>
      ) : null}
    </>
  );
}

function SortHead({
  s,
  sort,
  set,
}: {
  s: { key: SortKey; label: string; numeric?: boolean };
  sort: { key: SortKey; dir: 1 | -1 } | null;
  set: (v: { key: SortKey; dir: 1 | -1 } | null) => void;
}) {
  const on = sort?.key === s.key;
  return (
    <TableHead
      className={s.numeric ? "num" : undefined}
      aria-sort={on ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        className="oa-th"
        title={on ? "Sorted within this page only." : undefined}
        onClick={() => set({ key: s.key, dir: on && sort.dir === 1 ? -1 : 1 })}
      >
        {s.label}
        {on && (sort.dir === 1 ? " ▲" : " ▼")}
      </button>
    </TableHead>
  );
}
