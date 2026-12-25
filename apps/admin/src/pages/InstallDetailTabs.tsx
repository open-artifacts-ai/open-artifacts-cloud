import type { CheckStatus } from "@oa/provision/telemetry";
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
import { fmtClock, fmtDayClock, type Tone } from "../components/labels";
import { actionPhrase } from "./audit-actions";

type Install = Results["R3"];
const REAUTH_MS = 10 * 60_000;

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
    .map((v, idx) => {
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

export function OverviewTelemetry({
  telemetry,
  onOpenDiagnostics,
}: {
  telemetry: InstallTelemetryResponse | undefined;
  onOpenDiagnostics: () => void;
}) {
  const snap = telemetry?.snapshot;
  const ov = snap?.overview;
  const rel = ov ? fmtRelParts(ov.lastActiveAt) : null;
  const storage = ov ? fmtBytesParts(ov.storageBytes) : null;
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
          value={ov ? fmtInt(ov.creators30d) : "–"}
          sub={ov ? `of ${fmtInt(ov.membersTotal)} members` : undefined}
        />
        <KpiTile
          label="Artifacts"
          value={ov ? fmtInt(ov.artifactsTotal) : "–"}
        />
        <KpiTile
          label="Storage"
          value={storage ? storage.value : "–"}
          sub={storage?.unit}
        />
        <KpiTile
          label="Errors, 24h"
          value={ov ? fmtInt(ov.errors24h) : "–"}
          warn={!!ov && ov.errors24h > 0}
        />
        <KpiTile
          label="AI credits"
          value={
            ov?.aiCreditsUsedPct != null ? String(ov.aiCreditsUsedPct) : "–"
          }
          sub={ov?.aiCreditsUsedPct != null ? "% used" : undefined}
        />
      </section>
      {snap?.diagnostics.emailDomainVerified === false && (
        <p className="oa-banner oa-banner-warn" role="status">
          <strong>Email sending domain isn't verified.</strong> Invites may land
          in spam.{" "}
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
  const { flags, settings, connections, billing } = snap.features;
  const links = telemetry.links;
  const bStatus = billingStatusMeta(
    telemetry.billing.status ?? install.billingStatus ?? null,
  );
  const plan = billingPlanLabel(
    telemetry.billing.tier ?? install.billingTier ?? install.tier,
  );
  return (
    <>
      <p className="oa-note">Read only. Change these where they live.</p>
      <h2>Feature flags</h2>
      {flags.length === 0 ? (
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
              {flags.map((f) => (
                <TableRow key={f.key}>
                  <TableCell>
                    <code>{f.key}</code>
                  </TableCell>
                  <TableCell>{f.enabled ? "On" : "Off"}</TableCell>
                  <TableCell className="oa-note">{f.rule}</TableCell>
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
              <dt>Public sharing</dt>
              <dd>{settings.publicSharing ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Anonymous comments</dt>
              <dd>{settings.anonymousComments ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Join by domain</dt>
              <dd>{settings.joinByDomain ? "On" : "Off"}</dd>
            </div>
            <div>
              <dt>Trash retention</dt>
              <dd>{settings.trashRetentionDays} days</dd>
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
              <dd>
                {fmtInt(connections.connectorsConnected)} connected ·{" "}
                {fmtInt(connections.connectorsFailing)} failing
              </dd>
            </div>
            <div>
              <dt>Bring-your-own keys</dt>
              <dd>{fmtInt(connections.byokKeysSet)} set</dd>
            </div>
            <div>
              <dt>Bus</dt>
              <dd>
                {fmtInt(connections.busAgents)} agents ·{" "}
                {fmtInt(connections.busNamespaces)} namespaces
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
              <dd>{billing.seats != null ? fmtInt(billing.seats) : "–"}</dd>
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

  const {
    members,
    creators30d,
    viewersOnly30d,
    counts,
    sparklines,
    aiCredits,
  } = snap.usage;
  const creditBars = aiCredits
    ? (() => {
        const total = Math.max(
          1,
          aiCredits.searchAndAnswers +
            aiCredits.autoFiling +
            aiCredits.memory +
            aiCredits.remaining,
        );
        return [
          {
            label: "Search and answers",
            display: fmtInt(aiCredits.searchAndAnswers),
            pct: (aiCredits.searchAndAnswers / total) * 100,
          },
          {
            label: "Auto filing",
            display: fmtInt(aiCredits.autoFiling),
            pct: (aiCredits.autoFiling / total) * 100,
          },
          {
            label: "Memory",
            display: fmtInt(aiCredits.memory),
            pct: (aiCredits.memory / total) * 100,
          },
          {
            label: "Left",
            display: fmtInt(aiCredits.remaining),
            pct: (aiCredits.remaining / total) * 100,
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

  return (
    <>
      <section className="oa-tiles oa-kpis" aria-label="Member counts">
        <KpiTile label="Members" value={fmtInt(members)} />
        <KpiTile label="Creators, 30d" value={fmtInt(creators30d)} />
        <KpiTile label="Viewers only, 30d" value={fmtInt(viewersOnly30d)} />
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
            {[
              ["Artifacts created", counts.artifactsCreated],
              ["Versions published", counts.versionsPublished],
              ["Comments", counts.comments],
              ["Asks answered", counts.asksAnswered],
              ["Active agents", counts.activeAgents],
            ].map(([label, c]) => {
              const row = c as { d7: number; d30: number; allTime: number };
              return (
                <TableRow key={label as string}>
                  <TableCell>{label as string}</TableCell>
                  <TableCell>{fmtInt(row.d7)}</TableCell>
                  <TableCell>{fmtInt(row.d30)}</TableCell>
                  <TableCell>{fmtInt(row.allTime)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <div className="oa-cols">
        <SparklineTile
          title="Publishes"
          total={fmtInt(sparklines.publishes30dTotal)}
          points={sparklines.publishes30d}
        />
        <SparklineTile
          title="Active members"
          total={fmtInt(sparklines.activeMembers30dTotal)}
          points={sparklines.activeMembers30d}
        />
        <SparklineTile
          title="Agent sessions"
          total={fmtInt(sparklines.agentSessions30dTotal)}
          points={sparklines.agentSessions30d}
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
        ) : telemetry.supportAccess.members.length === 0 ? (
          <p className="oa-note">No members found.</p>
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
                  <TableRow key={m.userId}>
                    <TableCell>{m.label}</TableCell>
                    <TableCell>
                      {m.allowed && m.allowedUntil ? (
                        <span className="oa-st" data-tone="success">
                          Allowed until {fmtDayMonthClock(m.allowedUntil)}
                        </span>
                      ) : (
                        <span className="oa-note">Not allowed</span>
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
                ? reason.trim().length >= 4 && reason.trim().length <= 500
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
                  maxLength={500}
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
  const dbParts = fmtBytesParts(st.databaseBytes);
  const filesParts = fmtBytesParts(st.filesBytes);
  const vecParts = fmtVectorsParts(st.vectorsCount);
  const byType = st.fileBytesByType;
  const typeTotal = Math.max(
    1,
    byType.html + byType.images + byType.pdf + byType.other,
  );
  return (
    <>
      <section className="oa-tiles oa-kpis" aria-label="Storage summary">
        <KpiTile label="Database" value={dbParts.value} sub={dbParts.unit} />
        <KpiTile label="Files" value={filesParts.value} sub={filesParts.unit} />
        <KpiTile
          label="Search index"
          value={vecParts.value}
          sub={vecParts.unit}
        />
        <KpiTile label="In trash" value={fmtInt(st.trashItems)} sub="items" />
      </section>
      <div className="oa-cols">
        <section className="oa-card">
          <h2>Database rows</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Artifacts</dt>
              <dd>{fmtInt(st.databaseRows.artifacts)}</dd>
            </div>
            <div>
              <dt>Versions</dt>
              <dd>{fmtInt(st.databaseRows.versions)}</dd>
            </div>
            <div>
              <dt>Comments</dt>
              <dd>{fmtInt(st.databaseRows.comments)}</dd>
            </div>
            <div>
              <dt>Audit events</dt>
              <dd>{fmtInt(st.databaseRows.auditEvents)}</dd>
            </div>
          </dl>
        </section>
        <section className="oa-card">
          <h2>Search index</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>Vectors</dt>
              <dd>{fmtInt(st.searchIndex.vectors)}</dd>
            </div>
            <div>
              <dt>Dimensions</dt>
              <dd>{fmtInt(st.searchIndex.dimensions)}</dd>
            </div>
            <div>
              <dt>Waiting to index</dt>
              <dd>{fmtInt(st.searchIndex.waitingToIndex)}</dd>
            </div>
            <div>
              <dt>Last indexed</dt>
              <dd>{fmtRelShort(st.searchIndex.lastIndexedAt) ?? "–"}</dd>
            </div>
          </dl>
        </section>
        <section className="oa-card">
          <h2>Trash and retention</h2>
          <dl className="oa-fields oa-fields-flat">
            <div>
              <dt>In trash</dt>
              <dd>
                {fmtInt(st.trash.items)} items · {fmtBytes(st.trash.bytes)}
              </dd>
            </div>
            <div>
              <dt>Purged after</dt>
              <dd>{st.trash.purgedAfterDays} days</dd>
            </div>
            <div>
              <dt>Next purge</dt>
              <dd>
                {st.trash.nextPurgeAt != null
                  ? `${fmtDayMonthClock(st.trash.nextPurgeAt)} UTC`
                  : "–"}
              </dd>
            </div>
          </dl>
        </section>
      </div>
      <section className="oa-card">
        <h2>File storage by type</h2>
        <BarList
          items={[
            {
              label: "HTML",
              display: fmtBytes(byType.html),
              pct: (byType.html / typeTotal) * 100,
            },
            {
              label: "Images",
              display: fmtBytes(byType.images),
              pct: (byType.images / typeTotal) * 100,
            },
            {
              label: "PDF",
              display: fmtBytes(byType.pdf),
              pct: (byType.pdf / typeTotal) * 100,
            },
            {
              label: "Other",
              display: fmtBytes(byType.other),
              pct: (byType.other / typeTotal) * 100,
            },
          ]}
        />
      </section>
    </>
  );
}

function checkStatusTone(s: CheckStatus): Tone {
  if (s === "ok") return "success";
  if (s === "warning") return "warning";
  if (s === "failing") return "danger";
  return "muted";
}

function checkStatusLabel(s: CheckStatus): string {
  if (s === "ok") return "Correct";
  if (s === "warning") return "Needs attention";
  if (s === "failing") return "Failing";
  return "Unknown";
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
  "impersonation.start": "View as user started",
  "impersonation.refused": "View as user refused",
};

function shortAuditAction(action: string): string {
  if (Object.hasOwn(AUDIT_SHORT_LABEL, action))
    return AUDIT_SHORT_LABEL[action];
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
  const brokerCheck = useMutation({
    mutationFn: () => runInstallBrokerCheck(install.id),
    onSuccess: (res) => {
      setBroker(res);
      void qc.invalidateQueries({ queryKey: ["audit"] });
    },
  });
  const auditLog = useQuery(auditQuery({ installId: install.id }));
  const snap = telemetry?.snapshot;
  const diag = snap?.diagnostics;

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
              {diag ? (
                <span
                  className="oa-st"
                  data-tone={checkStatusTone(diag.dnsStatus)}
                >
                  {checkStatusLabel(diag.dnsStatus)}
                </span>
              ) : (
                <span className="oa-note">
                  Unavailable on{" "}
                  <span className="oa-mono">
                    {telemetry?.availability.version ??
                      install.version ??
                      "unknown"}
                  </span>
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>TLS</dt>
            <dd>
              {diag?.tlsValidUntil ? (
                <span className="oa-st" data-tone="success">
                  Valid until {fmtDayYear(diag.tlsValidUntil)}
                </span>
              ) : diag ? (
                <span className="oa-st" data-tone="muted">
                  Unknown
                </span>
              ) : (
                <span className="oa-note">
                  Unavailable on{" "}
                  <span className="oa-mono">
                    {telemetry?.availability.version ??
                      install.version ??
                      "unknown"}
                  </span>
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Email domain</dt>
            <dd>
              {diag && diag.emailDomainVerified !== null ? (
                <span
                  className="oa-st"
                  data-tone={diag.emailDomainVerified ? "success" : "warning"}
                >
                  {diag.emailDomainVerified ? "Verified" : "Not verified"}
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
      {!diag ? (
        <section className="oa-card">
          <p className="oa-note">
            Unavailable on{" "}
            <span className="oa-mono">
              {telemetry?.availability.version ?? install.version ?? "unknown"}
            </span>
            . Upgrade the install to see this.
          </p>
        </section>
      ) : diag.errorsByCode.length === 0 ? (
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
                <TableHead>Last seen</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {diag.errorsByCode.map((e) => (
                <TableRow key={e.code}>
                  <TableCell>
                    <code>{e.code}</code>
                  </TableCell>
                  <TableCell>{fmtInt(e.count24h)}</TableCell>
                  <TableCell>{fmtInt(e.count7d)}</TableCell>
                  <TableCell className="oa-mono">
                    {e.lastSeenAt != null ? fmtClock(e.lastSeenAt) : "–"}
                  </TableCell>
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
