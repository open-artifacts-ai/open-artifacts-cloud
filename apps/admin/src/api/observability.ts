import type {
  DomainHealthReport,
  InstallTelemetrySnapshot,
  TelemetryMemberRole,
} from "@oa/provision/telemetry";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./client";

export type SupportAccessMember = {
  userId: string;
  label: string;
  role: TelemetryMemberRole | null;
  grantId: string | null;
  status: "none" | "active" | "live";
  allowed: boolean;
  allowedUntil: number | null;
  impersonationExpiresAt: number | null;
};

export type InstallTelemetryResponse = {
  installId: string;
  state: string;
  version: string | null;
  servingMode: string;
  topology: "shared" | "dedicated";
  availability: {
    status: "ok" | "unavailable" | "error" | "empty";
    version: string | null;
    reason?: string;
  };
  collectedAt: number | null;
  refreshCooldownSeconds: number;
  billing: {
    tier: string | null;
    status: string | null;
    seats: number | null;
  };
  links: {
    quonfigUrl: string;
    stripeUrl: string | null;
    settingsUrl: string;
  };
  domainHealth: DomainHealthReport | null;
  snapshot: InstallTelemetrySnapshot | null;
  supportAccess: {
    available: boolean;
    enabled: boolean;
    members: SupportAccessMember[];
  };
};

export type BrokerCheckResult = {
  reachable: boolean;
  latencyMs: number;
  checkedAt: number;
  status: "ok" | "failing";
};

export type ImpersonationStartResult = {
  handoffUrl: string;
  expiresAt: number;
  handoffExpiresAt: number;
  sessionId: string;
  grantId: string;
  readOnly: true;
};

export const installTelemetryQuery = (id: string) =>
  queryOptions({
    queryKey: ["install-telemetry", id],
    queryFn: () =>
      api.get<InstallTelemetryResponse>(
        `/installs/${encodeURIComponent(id)}/telemetry`,
      ),
    retry: false,
  });

export const refreshInstallTelemetry = (id: string) =>
  api.post<InstallTelemetryResponse>(
    `/installs/${encodeURIComponent(id)}/telemetry/refresh`,
  );

export const runInstallBrokerCheck = (id: string) =>
  api.post<BrokerCheckResult>(
    `/installs/${encodeURIComponent(id)}/diagnostics/broker-check`,
  );

export const runInstallDomainCheck = (id: string) =>
  api.post<DomainHealthReport>(
    `/installs/${encodeURIComponent(id)}/diagnostics/domain-check`,
  );

export const startInstallImpersonation = (
  id: string,
  body: {
    userId: string;
    grantId?: string;
    reason: string;
    ttlMinutes: 15 | 30;
  },
) =>
  api.post<ImpersonationStartResult>(
    `/installs/${encodeURIComponent(id)}/impersonation/start`,
    body,
  );
