import type {
  DomainCheckItem,
  DomainHealthReport,
  TelemetryAiFeature,
  TelemetryFlagValue,
} from "@oa/provision/telemetry";
import type { AuditEntry } from "@oa/provisioning-contract";
import {
  Button,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@oa/ui/shadcn";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api, type Results } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import {
  type BrokerCheckResult,
  type ImpersonationStartResult,
  type InstallTelemetryResponse,
  runInstallBrokerCheck,
  runInstallDomainCheck,
  type SupportAccessMember,
  startInstallImpersonation,
} from "../api/observability";
import { auditQuery } from "../api/queries";
import { reauthHref } from "../api/reauth";
import { ActionDialog } from "../components/ActionDialog";
import {
  fmtBytes,
  fmtBytesParts,
  fmtDayMonthClock,
  fmtDayYear,
  fmtInt,
  fmtRelParts,
  fmtRelShort,
  fmtVectorsParts,
} from "../components/format";
import { fmtDayClock, type Tone } from "../components/labels";
import { actionPhrase } from "./audit-actions";

type Install = Results["R3"];
const REAUTH_MS = 10 * 60_000;
const REASON_MAX = 200;

export const DETAIL_TABS = [
  { id: "overview", label: "Overview", unavailableTitle: "Overview" },
  {
    id: "features",
    label: "Features & Config",
    unavailableTitle: "Settings and flags",
  },
  { id: "usage", label: "Usage & Activity", unavailableTitle: "Usage" },
  {
    id: "storage",
    label: "Storage & Resources",
    unavailableTitle: "Storage",
  },
  {
    id: "diagnostics",
    label: "Diagnostics & Audit",
    unavailableTitle: "Diagnostics",
  },
] as const;

export type DetailTabId = (typeof DETAIL_TABS)[number]["id"];

const AI_FEATURE_LABELS: Record<TelemetryAiFeature, string> = {
  assistant: "Search and answers",
  capture: "Auto filing",
  memory: "Memory",
  other: "Other",
};

const FORMAT_LABELS: Record<string, string> = {
  html: "HTML",
  image: "Images",
  images: "Images",
  markdown: "Markdown",
  md: "Markdown",
  pdf: "PDF",
  deck: "Decks",
  decks: "Decks",
  slides: "Decks",
  audio: "Audio",
  video: "Video",
  code: "Code",
  text: "Text",
  txt: "Text",
  other: "Other",
};

function formatDisplayLabel(rawKey: string): string {
  const key = rawKey.trim().toLowerCase();
  const mapped = FORMAT_LABELS[key];
  if (mapped) return mapped;
  return key.length > 0 ? key.charAt(0).toUpperCase() + key.slice(1) : "Other";
}

function KpiTile({
  label,
  value,
  sub,
  warn = false,
}: {
  label: string;
  value: string;
  sub?: string;
  warn?: boolean;
}) {
  return (
    <div className={`oa-tile${warn ? " warn" : ""}`}>
      <div className="k">{label}</div>
      <div className="v">
        {value}
        {sub ? (
          <>
            {" "}
            <small>{sub}</small>
          </>
        ) : null}
      </div>
    </div>
  );
}

function UnavailableCard({
  title,
  version,
  reason,
}: {
  title: string;
  version: string | null;
  reason?: string;
}) {
  return (
    <section className="oa-card" data-testid="telemetry-unavailable">
      <h2>{title}</h2>
      <p className="oa-note">
        {version ? (
          <>
            Unavailable on <span className="oa-mono">{version}</span>. Upgrade
            the install to see this.
          </>
        ) : (
          (reason ?? "Unavailable right now. Try refreshing once active.")
        )}
      </p>
    </section>
  );
}

function BarList({
  items,
}: {
  items: { label: string; display: string; pct: number }[];
}) {
  return (
    <div className="oa-bars">
      {items.map((item) => (
        <div key={item.label} style={{ display: "contents" }}>
          <span>{item.label}</span>
          <span className="oa-bar" aria-hidden="true">
            <b
              style={{
                width: `${Math.max(0, Math.min(100, Math.round(item.pct)))}%`,
              }}
            />
          </span>
          <span className="num">{item.display}</span>
        </div>
      ))}
    </div>
  );
}

function SparklineTile({
  title,
  total,
  points,
}: {
  title: string;
  total: string;
  points: number[];
}) {
  const safe = points.length >= 2 ? points : [0, 0];
  const peak = Math.max(1, ...safe);
  const W = 240;
  const H = 40;
  const poly = safe
    .map((v: number, idx: number) => {
      const x = 2 + (idx * (W - 4)) / (safe.length - 1);
      const y = H - 3 - (v / peak) * (H - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <div className="oa-tile oa-sp">
      <div className="k">{title} · 30 days</div>
      <div className="v">{total}</div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${title} per day, last 30 days, peak ${Math.max(0, ...safe)}`}
        preserveAspectRatio="none"
      >
        <polyline
          fill="none"
          stroke="var(--oa-accent)"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          points={poly}
        />
      </svg>
    </div>
  );
}

function fmtUsdCents(cents: number): string {
  const neg = cents < 0 ? "-" : "";
  return `${neg}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export function OverviewTelemetry({
  install,
  telemetry,
  onOpenDiagnostics,
}: {
  install: Install;
  telemetry: InstallTelemetryResponse | undefined;
  onOpenDiagnostics: () => void;
}) {
  if (!telemetry) return null;
  const snap = telemetry.snapshot;
  if (!snap) {
    return (
      <UnavailableCard
        title="Overview"
        version={telemetry.availability.version ?? install.version}
        reason={telemetry.availability.reason}
      />
    );
  }
  const rel = fmtRelParts(snap.lastActiveAt);
  const totalBytes =
    snap.storage.storedBytesTotal + (snap.storage.sqliteBytes ?? 0);
  const storage = fmtBytesParts(totalBytes);
  const aiPct =
    snap.aiCredits.configured &&
    snap.aiCredits.monthlyLimitCents !== null &&
    snap.aiCredits.monthlyLimitCents > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (snap.aiCredits.used30dCents / snap.aiCredits.monthlyLimitCents) *
                100,
            ),
          ),
        )
      : null;
  const dh = telemetry.domainHealth;
  const emailUnverified =
    dh?.emailDomain.status === "degraded" ||
    dh?.emailDomain.status === "error" ||
    !snap.config.emailEnabled;
  const domainAlert =
    dh?.dns.status === "degraded" ||
    dh?.dns.status === "error" ||
    dh?.tls.status === "degraded" ||
    dh?.tls.status === "error";

  return (
    <>
      <section className="oa-tiles oa-kpis" aria-label="Key metrics">
        <KpiTile
          label="Last active"
          value={rel ? rel.value : "–"}
          sub={rel?.unit || undefined}
        />
        <KpiTile
          label="Creators"
          value={fmtInt(snap.members.creators30d)}
          sub={`of ${fmtInt(snap.members.total)} members`}
        />
        <KpiTile
          label="Artifacts"
          value={fmtInt(snap.content.artifactsTotal)}
        />
        <KpiTile label="Storage" value={storage.value} sub={storage.unit} />
        <KpiTile
          label="Errors, 24h"
          value={fmtInt(snap.errors.total24h)}
          warn={snap.errors.total24h > 0}
        />
        <KpiTile
          label="AI credits"
          value={aiPct != null ? String(aiPct) : "–"}
          sub={aiPct != null ? "% used" : undefined}
        />
      </section>
      {emailUnverified && (
        <p className="oa-banner oa-banner-warn" role="status">
          <strong>Email sending domain isn't verified.</strong> Invites may land
          in spam.{" "}
          <button type="button" className="oa-link" onClick={onOpenDiagnostics}>
            See diagnostics.
          </button>
        </p>
      )}
      {domainAlert && (
        <p className="oa-banner oa-banner-warn" role="status">
          <strong>DNS or TLS check needs attention.</strong>{" "}
          <button type="button" className="oa-link" onClick={onOpenDiagnostics}>
            See diagnostics.
          </button>
        </p>
      )}
    </>
  );
}

function billingStatusMeta(status: string | null): {
  label: string;
  tone: Tone;
} {
  if (status === "active") return { label: "Paid", tone: "success" };
  if (status === "past_due") return { label: "Past due", tone: "warning" };
  if (status === "lapsed" || status === "suspended")
    return {
      label: status === "lapsed" ? "Lapsed" : "Suspended",
      tone: "danger",
    };
  return { label: "Unknown", tone: "muted" };
}

function billingPlanLabel(tier: string | null): string {
  if (!tier) return "–";
  const map: Record<string, string> = {
    free: "Free",
    solo: "Solo",
    trial: "Business trial",
    team: "Team",
    business: "Business",
  };
  return map[tier] ?? tier;
}

function directoryModeLabel(
  mode: "off" | "sync_google" | "sync_frozen",
  status: string | null,
): string {
  const base =
    mode === "sync_google"
      ? "Google Workspace"
      : mode === "sync_frozen"
        ? "Frozen"
        : "Off";
  return status ? `${base} (${status})` : base;
}

export function FeaturesTab({
  install,
  telemetry,
}: {
  install: Install;
  telemetry: InstallTelemetryResponse | undefined;
}) {
  const snap = telemetry?.snapshot;
  if (!snap) {
    return (
      <UnavailableCard
        title="Settings and flags"
        version={telemetry?.availability.version ?? install.version}
        reason={telemetry?.availability.reason}
      />
    );
  }
  const flagEntries: [string, TelemetryFlagValue][] = Object.entries(
    snap.config.flags,
  ).sort(([a], [b]) => a.localeCompare(b));
  const links = telemetry.links;
  const bStatus = billingStatusMeta(
    telemetry.billing.status ?? install.billingStatus ?? null,
  );
  const plan = billingPlanLabel(
    telemetry.billing.tier ?? snap.tier ?? install.billingTier ?? install.tier,
  );
  return (
    <>
      <p className="oa-note">Read only. Change these where they live.</p>
      <h2>Feature flags</h2>
      {flagEntries.length === 0 ? (
        <section className="oa-card">
          <p className="oa-note">No resolved feature flags reported.</p>
        </section>
      ) : (
        <div className="oa-tablewrap">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Flag</TableHead>
                <TableHead>Value</TableHead>
                <TableHead>Rule</TableHead>
                <TableHead>Change in</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {flagEntries.map(([key, f]) => (
                <TableRow key={key}>
                  <TableCell>
                    <code>{key}</code>
                  </TableCell>
                  <TableCell>{f.enabled ? "On" : "Off"}</TableCell>
                  <TableCell className="oa-note">{f.source}</TableCell>
                  <TableCell>
                    <a
                      href={links.quonfigUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="oa-ext-link"
                    >
                      Quonfig ↗
                    </a>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <div className="oa-cols">
        <section className="oa-card">
          <h2>Settings</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Default visibility</dt>
              <dd>
                {snap.config.defaultVisibility === "team" ? "Team" : "Private"}
              </dd>
            </div>
            <div>
              <dt>Public sharing</dt>
              <dd>{snap.config.publicSharingEnabled ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Anonymous comments</dt>
              <dd>{snap.config.anonymousCommentsEnabled ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Join by domain</dt>
              <dd>{snap.config.domainJoinEnabled ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Outside sharing</dt>
              <dd>{snap.config.outsideSharingEnabled ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Trash retention</dt>
              <dd>{snap.storage.trashRetentionDays} days</dd>
            </div>
          </dl>
          <a
            href={links.settingsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="oa-ext-link"
          >
            Workspace settings ↗
          </a>
        </section>
        <section className="oa-card">
          <h2>Connections</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Connectors</dt>
              <dd>{fmtInt(snap.config.connectorsCount)} connected</dd>
            </div>
            <div>
              <dt>Bring-your-own keys</dt>
              <dd>{fmtInt(snap.config.byokConfiguredCount)} set</dd>
            </div>
            <div>
              <dt>Bus</dt>
              <dd>
                {fmtInt(snap.agents.busMachinesActive)} active ·{" "}
                {fmtInt(snap.agents.busMachinesTotal)} machines
              </dd>
            </div>
            <div>
              <dt>Directory sync</dt>
              <dd>
                {directoryModeLabel(
                  snap.config.directoryMode,
                  snap.config.directoryStatus,
                )}
              </dd>
            </div>
          </dl>
        </section>
        <section className="oa-card">
          <h2>Billing</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Plan</dt>
              <dd>{plan}</dd>
            </div>
            <div>
              <dt>Seats</dt>
              <dd>{fmtInt(snap.members.active)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>
                <span className="oa-st" data-tone={bStatus.tone}>
                  {bStatus.label}
                </span>
              </dd>
            </div>
          </dl>
          {links.stripeUrl && (
            <a
              href={links.stripeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="oa-ext-link"
            >
              Stripe ↗
            </a>
          )}
        </section>
      </div>
    </>
  );
}

export function UsageTab({
  install,
  telemetry,
}: {
  install: Install;
  telemetry: InstallTelemetryResponse | undefined;
}) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const [target, setTarget] = useState<SupportAccessMember | null>(null);
  const [reason, setReason] = useState("");
  const [ttl, setTtl] = useState<15 | 30>(15);
  const [started, setStarted] = useState<ImpersonationStartResult | null>(null);

  const authAt = me.data?.authAt ?? null;
  const authAgeMs = authAt != null ? Math.max(0, Date.now() - authAt) : null;
  const fresh = authAgeMs != null && authAgeMs <= REAUTH_MS;
  const signedInMins =
    authAgeMs != null ? Math.max(0, Math.round(authAgeMs / 60_000)) : null;

  const impersonate = useMutation({
    mutationFn: async () => {
      if (!target) throw new Error("No member selected");
      return startInstallImpersonation(install.id, {
        userId: target.userId,
        ...(target.grantId ? { grantId: target.grantId } : {}),
        reason: reason.trim(),
        ttlMinutes: ttl,
      });
    },
    onSuccess: (res) => {
      setStarted(res);
      void qc.invalidateQueries({ queryKey: ["audit"] });
      void qc.invalidateQueries({
        queryKey: ["install-telemetry", install.id],
      });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "reauth_required") {
        api.redirect(
          reauthHref(`${window.location.pathname}${window.location.search}`),
        );
      }
    },
  });

  const snap = telemetry?.snapshot;
  if (!snap) {
    return (
      <UnavailableCard
        title="Usage"
        version={telemetry?.availability.version ?? install.version}
        reason={telemetry?.availability.reason}
      />
    );
  }

  const pubSum = snap.sparklines30d.publishes.reduce(
    (acc: number, n: number) => acc + n,
    0,
  );
  const agentSum = snap.sparklines30d.agentActivity.reduce(
    (acc: number, n: number) => acc + n,
    0,
  );

  const creditBars = snap.aiCredits.configured
    ? (() => {
        const balance = Math.max(0, snap.aiCredits.balanceCents);
        const byFeature = snap.aiCredits.byFeature;
        if (byFeature.length > 0) {
          const featureSum = byFeature.reduce(
            (acc: number, item) => acc + item.used30dCents,
            0,
          );
          const denom = Math.max(
            1,
            snap.aiCredits.monthlyLimitCents ?? featureSum + balance,
          );
          return [
            ...byFeature.map((item) => ({
              label: AI_FEATURE_LABELS[item.feature],
              display: fmtUsdCents(item.used30dCents),
              pct: (item.used30dCents / denom) * 100,
            })),
            {
              label: "Left",
              display: fmtUsdCents(snap.aiCredits.balanceCents),
              pct: (balance / denom) * 100,
            },
          ];
        }
        const used = snap.aiCredits.used30dCents;
        const denom = Math.max(
          1,
          snap.aiCredits.monthlyLimitCents ?? used + balance,
        );
        return [
          {
            label: "Used (30 days)",
            display: fmtUsdCents(used),
            pct: (used / denom) * 100,
          },
          {
            label: "Left",
            display: fmtUsdCents(snap.aiCredits.balanceCents),
            pct: (balance / denom) * 100,
          },
        ];
      })()
    : null;

  const closeDialog = () => {
    setTarget(null);
    setReason("");
    setTtl(15);
    setStarted(null);
    impersonate.reset();
  };

  const countRows: [string, { d7: number; d30: number; allTime: number }][] = [
    [
      "Artifacts created",
      {
        d7: snap.content.artifacts7d,
        d30: snap.content.artifacts30d,
        allTime: snap.content.artifactsTotal,
      },
    ],
    [
      "Versions published",
      {
        d7: snap.content.versions7d,
        d30: snap.content.versions30d,
        allTime: snap.content.versionsTotal,
      },
    ],
    [
      "Comments",
      {
        d7: snap.content.comments7d,
        d30: snap.content.comments30d,
        allTime: snap.content.commentsTotal,
      },
    ],
    [
      "Asks answered",
      {
        d7: snap.content.asksAnswered7d,
        d30: snap.content.asksAnswered30d,
        allTime: snap.content.asksAnsweredTotal,
      },
    ],
    [
      "Active agents",
      {
        d7: snap.agents.active7d,
        d30: snap.agents.active30d,
        allTime: snap.agents.activeAllTime,
      },
    ],
  ];

  return (
    <>
      <section className="oa-tiles oa-kpis" aria-label="Member counts">
        <KpiTile label="Members" value={fmtInt(snap.members.total)} />
        <KpiTile
          label="Creators, 30d"
          value={fmtInt(snap.members.creators30d)}
        />
        <KpiTile
          label="Viewers only, 30d"
          value={fmtInt(snap.members.viewersOnly30d)}
        />
      </section>
      <div className="oa-tablewrap nums">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Count</TableHead>
              <TableHead>7 days</TableHead>
              <TableHead>30 days</TableHead>
              <TableHead>All time</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {countRows.map(([label, row]) => (
              <TableRow key={label}>
                <TableCell>{label}</TableCell>
                <TableCell>{fmtInt(row.d7)}</TableCell>
                <TableCell>{fmtInt(row.d30)}</TableCell>
                <TableCell>{fmtInt(row.allTime)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="oa-cols">
        <SparklineTile
          title="Publishes"
          total={fmtInt(pubSum)}
          points={snap.sparklines30d.publishes}
        />
        <SparklineTile
          title="Active members"
          total={fmtInt(snap.members.active30d)}
          points={snap.sparklines30d.activeMembers}
        />
        <SparklineTile
          title="Agent sessions"
          total={fmtInt(agentSum)}
          points={snap.sparklines30d.agentActivity}
        />
      </div>
      {creditBars && (
        <section className="oa-card">
          <h2>AI credits this period</h2>
          <BarList items={creditBars} />
        </section>
      )}
      <section className="oa-card">
        <h2>View as user</h2>
        <p className="oa-note">
          Read-only. Works only after the person allows support access in their
          settings.
        </p>
        {!telemetry.supportAccess.available ? (
          <p className="oa-note">
            Unavailable on{" "}
            <span className="oa-mono">
              {telemetry.availability.version ?? install.version ?? "unknown"}
            </span>
            . Upgrade the install to see support access grants.
          </p>
        ) : !telemetry.supportAccess.enabled ? (
          <p className="oa-note">Support access is disabled on this install.</p>
        ) : telemetry.supportAccess.members.length === 0 ? (
          <p className="oa-note">
            No workspace members available. A member must allow support access
            in their settings first.
          </p>
        ) : (
          <div className="oa-tablewrap">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead>Support access</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {telemetry.supportAccess.members.map((m) => (
                  <TableRow key={m.grantId ?? m.userId}>
                    <TableCell>{m.label}</TableCell>
                    <TableCell>
                      {m.status === "live" && m.impersonationExpiresAt ? (
                        <span className="oa-st" data-tone="info">
                          Live session until{" "}
                          {fmtDayMonthClock(m.impersonationExpiresAt)}
                        </span>
                      ) : m.allowed && m.allowedUntil ? (
                        <span className="oa-st" data-tone="success">
                          Allowed until {fmtDayMonthClock(m.allowedUntil)}
                        </span>
                      ) : (
                        <span className="oa-note">No access grant</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!m.allowed || install.state !== "active"}
                        onClick={() => {
                          setStarted(null);
                          impersonate.reset();
                          setTarget(m);
                        }}
                      >
                        View as user
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      {target && (
        <ActionDialog
          open
          onClose={closeDialog}
          title="View as user"
          description={
            <>
              Read-only session as {target.label}. Both audit logs record it.
              {fresh && signedInMins != null ? (
                ` You signed in ${signedInMins === 0 ? "just now" : `${signedInMins} ${signedInMins === 1 ? "minute" : "minutes"} ago`}.`
              ) : (
                <span className="oa-banner oa-banner-warn oa-dialog-banner">
                  Sign in again to continue (requires sign-in within 10
                  minutes).
                </span>
              )}
            </>
          }
          submitLabel={
            started ? "Done" : fresh ? "Start viewing" : "Sign in again"
          }
          canSubmit={
            started
              ? true
              : fresh
                ? reason.trim().length >= 4 &&
                  reason.trim().length <= REASON_MAX
                : true
          }
          blocker={
            !started && fresh && reason.trim().length < 4
              ? "Add a reason."
              : undefined
          }
          pending={impersonate.isPending}
          error={impersonate.error}
          onSubmit={() => {
            if (started) {
              closeDialog();
              return;
            }
            if (!fresh) {
              api.redirect(
                reauthHref(
                  `${window.location.pathname}${window.location.search}`,
                ),
              );
              return;
            }
            impersonate.mutate();
          }}
        >
          {started ? (
            <div className="oa-banner oa-banner-info" role="status">
              <p>
                <strong>Read-only session ready</strong> until{" "}
                {fmtDayMonthClock(started.expiresAt)} UTC.
              </p>
              <a
                href={started.handoffUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="oa-ext-link"
              >
                Open read-only session ↗
              </a>
            </div>
          ) : fresh ? (
            <>
              <div>
                <Label htmlFor="imp-reason">Reason</Label>
                <textarea
                  id="imp-reason"
                  placeholder="Ticket or what you are checking"
                  value={reason}
                  maxLength={REASON_MAX}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="imp-ttl">Ends after</Label>
                <select
                  id="imp-ttl"
                  value={String(ttl)}
                  onChange={(e) =>
                    setTtl(Number(e.target.value) === 30 ? 30 : 15)
                  }
                >
                  <option value="15">15 minutes</option>
                  <option value="30">30 minutes</option>
                </select>
              </div>
            </>
          ) : null}
        </ActionDialog>
      )}
    </>
  );
}

export function StorageTab({
  install,
  telemetry,
}: {
  install: Install;
  telemetry: InstallTelemetryResponse | undefined;
}) {
  const snap = telemetry?.snapshot;
  if (!snap) {
    return (
      <UnavailableCard
        title="Storage"
        version={telemetry?.availability.version ?? install.version}
        reason={telemetry?.availability.reason}
      />
    );
  }
  const st = snap.storage;
  const dbParts =
    st.sqliteBytes != null
      ? fmtBytesParts(st.sqliteBytes)
      : { value: "–", unit: "" };
  const filesParts = fmtBytesParts(st.storedBytesTotal);
  const vecParts = fmtVectorsParts(st.vectorCount);

  // Merge aliased format keys under human-readable labels (e.g. image/images -> Images).
  const byLabel = new Map<string, { bytes: number; count: number }>();
  for (const [rawKey, bucket] of Object.entries(st.byFormat)) {
    const label = formatDisplayLabel(rawKey);
    const prev = byLabel.get(label);
    byLabel.set(label, {
      bytes: (prev?.bytes ?? 0) + bucket.bytes,
      count: (prev?.count ?? 0) + bucket.count,
    });
  }
  const formatEntries = [...byLabel.entries()].sort(
    ([, a], [, b]) => b.bytes - a.bytes,
  );
  const typeTotal = Math.max(
    1,
    formatEntries.reduce((acc: number, [, b]) => acc + b.bytes, 0),
  );

  return (
    <>
      <section className="oa-tiles oa-kpis" aria-label="Storage summary">
        <KpiTile
          label="Database"
          value={dbParts.value}
          sub={dbParts.unit || undefined}
        />
        <KpiTile label="Files" value={filesParts.value} sub={filesParts.unit} />
        <KpiTile
          label="Search index"
          value={vecParts.value}
          sub={vecParts.unit}
        />
        <KpiTile
          label="In trash"
          value={fmtInt(st.trashItemCount)}
          sub="items"
        />
      </section>
      <div className="oa-cols">
        <section className="oa-card">
          <h2>Database rows</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Artifacts</dt>
              <dd>{fmtInt(snap.content.artifactsTotal)}</dd>
            </div>
            <div>
              <dt>Versions</dt>
              <dd>{fmtInt(snap.content.versionsTotal)}</dd>
            </div>
            <div>
              <dt>Comments</dt>
              <dd>{fmtInt(snap.content.commentsTotal)}</dd>
            </div>
            <div>
              <dt>Audit events</dt>
              <dd>{fmtInt(snap.content.auditEventsTotal)}</dd>
            </div>
          </dl>
        </section>
        <section className="oa-card">
          <h2>Search index</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Vectors</dt>
              <dd>{fmtInt(st.vectorCount)}</dd>
            </div>
            <div>
              <dt>Dimensions</dt>
              <dd>{fmtInt(st.vectorDimensions)}</dd>
            </div>
            <div>
              <dt>Waiting to index</dt>
              <dd>{fmtInt(st.vectorPendingCount)}</dd>
            </div>
            <div>
              <dt>Last indexed</dt>
              <dd>{fmtRelShort(st.lastIndexedAt) ?? "–"}</dd>
            </div>
          </dl>
        </section>
        <section className="oa-card">
          <h2>Trash and retention</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>In trash</dt>
              <dd>
                {fmtInt(st.trashItemCount)} items ·{" "}
                {fmtBytes(st.trashBytesTotal)}
              </dd>
            </div>
            <div>
              <dt>Purged after</dt>
              <dd>{st.trashRetentionDays} days</dd>
            </div>
            <div>
              <dt>Next purge</dt>
              <dd>
                {st.nextPurgeAt != null
                  ? `${fmtDayMonthClock(st.nextPurgeAt)} UTC`
                  : "–"}
              </dd>
            </div>
          </dl>
        </section>
      </div>
      <section className="oa-card">
        <h2>File storage by type</h2>
        {formatEntries.length === 0 ? (
          <p className="oa-note">No stored files yet.</p>
        ) : (
          <BarList
            items={formatEntries.map(([label, bucket]) => ({
              label,
              display: fmtBytes(bucket.bytes),
              pct: (bucket.bytes / typeTotal) * 100,
            }))}
          />
        )}
      </section>
    </>
  );
}

function domainTone(item: DomainCheckItem | undefined): Tone {
  if (!item) return "muted";
  if (item.status === "ok") return "success";
  if (item.status === "pending" || item.status === "degraded") return "warning";
  if (item.status === "error") return "danger";
  return "muted";
}

function tlsLabel(item: DomainCheckItem | undefined): string {
  if (!item) return "Unknown";
  if (item.status === "ok" && item.validUntil)
    return `Valid until ${fmtDayYear(item.validUntil)}`;
  return item.detail;
}

function auditReason(e: AuditEntry): string {
  const r = e.detail?.reason;
  if (typeof r === "string" && r.trim()) return r;
  return "–";
}

const AUDIT_SHORT_LABEL: Record<string, string> = {
  "telemetry.read": "Telemetry read",
  "telemetry.refresh": "Telemetry refreshed",
  "diagnostics.broker_check": "Broker check",
  "diagnostics.domain_check": "Domain check",
  "impersonation.start": "View as user started",
  "impersonation.refused": "View as user refused",
};

function shortAuditAction(action: string): string {
  if (Object.hasOwn(AUDIT_SHORT_LABEL, action))
    return AUDIT_SHORT_LABEL[action] ?? action;
  const phrase = actionPhrase(action);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

export function DiagnosticsTab({
  install,
  telemetry,
}: {
  install: Install;
  telemetry: InstallTelemetryResponse | undefined;
}) {
  const qc = useQueryClient();
  const [broker, setBroker] = useState<BrokerCheckResult | null>(null);
  const [liveDomain, setLiveDomain] = useState<DomainHealthReport | null>(null);
  const brokerCheck = useMutation({
    mutationFn: () => runInstallBrokerCheck(install.id),
    onSuccess: (res) => {
      setBroker(res);
      void qc.invalidateQueries({ queryKey: ["audit"] });
    },
  });
  const domainCheck = useMutation({
    mutationFn: () => runInstallDomainCheck(install.id),
    onSuccess: (res) => {
      setLiveDomain(res);
      void qc.invalidateQueries({ queryKey: ["audit"] });
    },
  });
  const auditLog = useQuery(auditQuery({ installId: install.id }));
  const snap = telemetry?.snapshot;
  const dh = liveDomain ?? telemetry?.domainHealth ?? null;

  return (
    <>
      <section className="oa-card">
        <h2>Checks</h2>
        <dl className="oa-fields oa-fields-flat">
          <div>
            <dt>Broker</dt>
            <dd>
              <span className="oa-check-row">
                {broker ? (
                  <span
                    className="oa-st"
                    data-tone={broker.reachable ? "success" : "danger"}
                  >
                    {broker.reachable
                      ? `Reachable, ${broker.latencyMs} ms`
                      : "Unreachable"}
                  </span>
                ) : (
                  <span className="oa-st" data-tone="muted">
                    Not checked yet
                  </span>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={brokerCheck.isPending}
                  onClick={() => brokerCheck.mutate()}
                >
                  {brokerCheck.isPending ? "Checking…" : "Run check"}
                </Button>
              </span>
              {brokerCheck.isError && (
                <span className="oa-help oa-help-bad" role="alert">
                  {errorCopy(brokerCheck.error)}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>DNS</dt>
            <dd>
              <span className="oa-check-row">
                {dh ? (
                  <span className="oa-st" data-tone={domainTone(dh.dns)}>
                    {dh.dns.detail}
                  </span>
                ) : (
                  <span className="oa-st" data-tone="muted">
                    Unknown
                  </span>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={domainCheck.isPending}
                  onClick={() => domainCheck.mutate()}
                >
                  {domainCheck.isPending ? "Checking…" : "Check domains"}
                </Button>
              </span>
              {domainCheck.isError && (
                <span className="oa-help oa-help-bad" role="alert">
                  {errorCopy(domainCheck.error)}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>TLS</dt>
            <dd>
              {dh ? (
                <span className="oa-st" data-tone={domainTone(dh.tls)}>
                  {tlsLabel(dh.tls)}
                </span>
              ) : (
                <span className="oa-st" data-tone="muted">
                  Unknown
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Email domain</dt>
            <dd>
              {dh ? (
                <span className="oa-st" data-tone={domainTone(dh.emailDomain)}>
                  {dh.emailDomain.detail}
                </span>
              ) : (
                <span className="oa-st" data-tone="muted">
                  Unknown
                </span>
              )}
            </dd>
          </div>
        </dl>
      </section>

      <h2>Errors by code</h2>
      {!snap ? (
        <section className="oa-card">
          <p className="oa-note">
            Unavailable on{" "}
            <span className="oa-mono">
              {telemetry?.availability.version ?? install.version ?? "unknown"}
            </span>
            . Upgrade the install to see this.
          </p>
        </section>
      ) : snap.errors.byCode.length === 0 ? (
        <section className="oa-card">
          <p className="oa-note">No errors in the last 7 days.</p>
        </section>
      ) : (
        <div className="oa-tablewrap nums">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Code</TableHead>
                <TableHead>24 hours</TableHead>
                <TableHead>7 days</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {snap.errors.byCode.map((e) => (
                <TableRow key={e.code}>
                  <TableCell>
                    <code>{e.code}</code>
                  </TableCell>
                  <TableCell>{fmtInt(e.count24h)}</TableCell>
                  <TableCell>{fmtInt(e.count7d)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <h2>Operator audit log</h2>
      {auditLog.data && auditLog.data.items.length === 0 ? (
        <section className="oa-card">
          <p className="oa-note">No operator events yet.</p>
        </section>
      ) : auditLog.data ? (
        <div className="oa-tablewrap">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Operator</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Reason</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {auditLog.data.items.slice(0, 15).map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="oa-mono">{fmtDayClock(e.at)}</TableCell>
                  <TableCell>{e.actor.label}</TableCell>
                  <TableCell>{shortAuditAction(e.action)}</TableCell>
                  <TableCell>{auditReason(e)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </>
  );
}
