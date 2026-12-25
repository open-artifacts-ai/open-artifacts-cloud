import type { InstallTelemetrySnapshot } from "@oa/provision/telemetry";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./client";

export type SupportAccessMember = {
  userId: string;
  label: string;
  grantId: string;
  status: "active" | "live";
  allowed: boolean;
  allowedUntil: number;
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
