import { describe, expect, it, vi } from "vitest";
import {
  formatHostsRedirect,
  formatHostsValue,
  hostsValue,
  registryKey,
} from "../../packages/provision/src/names.ts";
import {
  type CustomDomainCfClient,
  type CustomHostnameRecord,
  type InstallDbRow,
  type ProvisioningApiClient,
  parseCliArgs,
  Refused,
  runCustomDomain,
  type TurnstileWidgetInfo,
} from "./custom-domain.ts";

const ID = "iabc123def45";
const OTHER = "izzz999yyy88";
const CUSTOM = "artifacts.finqore.com";
const DEFAULT_HOST = "finqore.open-artifacts-staging.app";
const CONTENT_HOST = "finqore.open-artifacts-staging.page";

function makeFixture(
  opts: {
    row?: Partial<InstallDbRow>;
    hostsTable?: Record<string, string>;
    installsByHost?: Record<string, string>;
    kv?: Record<string, string>;
    customHostname?: CustomHostnameRecord | null;
    turnstileDomains?: string[];
  } = {},
) {
  const row: InstallDbRow = {
    id: ID,
    slug: "finqore",
    app_host: DEFAULT_HOST,
    content_host: CONTENT_HOST,
    topology: "shared",
    state: "active",
    test_hooks: 0,
    serving_mode: "serving",
    suspended_at: null,
    deleted_at: null,
    ...opts.row,
  };
  const hostsTable: Record<string, string> = {
    [DEFAULT_HOST]: ID,
    [CONTENT_HOST]: ID,
    ...(opts.hostsTable ?? {}),
  };
  const kv = new Map<string, string>(
    Object.entries({
      [DEFAULT_HOST]: hostsValue(ID, "serving", "shared"),
      [CONTENT_HOST]: hostsValue(ID, "serving", "shared"),
      [registryKey(ID)]: JSON.stringify({
        installId: ID,
        origin: `https://${row.app_host}`,
        keys: [{ kid: "k1", x: "x1" }],
        domains: [],
      }),
      ...(opts.kv ?? {}),
    }),
  );
  let ch: CustomHostnameRecord | null = opts.customHostname ?? null;
  const widget: TurnstileWidgetInfo = {
    sitekey: "0xsitekey",
    name: "oa-s-turnstile",
    mode: "managed",
    domains: opts.turnstileDomains ?? ["open-artifacts-staging.app"],
  };
  const writes: string[] = [];
  const cf: CustomDomainCfClient = {
    zoneId: vi.fn(async () => "a".repeat(32)),
    d1Find: vi.fn(async () => "db-uuid"),
    d1Query: vi.fn(async (_dbId, sql, params = []) => {
      if (sql.includes("FROM installs i")) {
        return params[0] === row.id
          ? [row as unknown as Record<string, unknown>]
          : [];
      }
      if (sql.includes("FROM hosts WHERE host")) {
        const owner = hostsTable[String(params[0])];
        return owner ? [{ install_id: owner }] : [];
      }
      if (sql.includes("FROM installs WHERE app_host")) {
        const owner =
          opts.installsByHost?.[String(params[0])] ??
          (row.app_host === String(params[0]) ? row.id : undefined);
        return owner ? [{ id: owner }] : [];
      }
      return [];
    }) as CustomDomainCfClient["d1Query"],
    kvFind: vi.fn(async (title) => `kv-${title}`),
    kvGet: vi.fn(async (_kvId, key) => kv.get(key) ?? null),
    customHostnameFind: vi.fn(async () => ch),
    customHostnameCreate: vi.fn(async (_z, hostname) => {
      writes.push(`cf:create:${hostname}`);
      ch = {
        id: "ch_123",
        hostname,
        status: "pending",
        ownership_verification: {
          type: "txt",
          name: `_cf-custom-hostname.${hostname}`,
          value: "verify-tok",
        },
        ssl: {
          status: "pending_validation",
          method: "txt",
          type: "dv",
          validation_records: [
            {
              txt_name: `_acme-challenge.${hostname}`,
              txt_value: "dcv-tok",
            },
          ],
        },
      };
      return ch;
    }),
    customHostnameDelete: vi.fn(async (_z, id) => {
      writes.push(`cf:delete:${id}`);
      ch = null;
    }),
    turnstileFind: vi.fn(async () => widget),
    turnstileUpdateDomains: vi.fn(async (w, domains) => {
      writes.push(`turnstile:${domains.join(",")}`);
      widget.domains = domains;
      return { ...w, domains };
    }),
  };
  const provisioningCalls: Parameters<
    ProvisioningApiClient["setCustomDomain"]
  >[0][] = [];
  const provisioning: ProvisioningApiClient = {
    setCustomDomain: vi.fn(async (input) => {
      writes.push(`prov:${input.installId}:${String(input.customHost)}`);
      provisioningCalls.push(input);
      return { jobId: "01JOBCUSTOMDOMAIN0000000001", status: "done" };
    }),
  };
  const logs: string[] = [];
  return {
    cf,
    provisioning,
    provisioningCalls,
    writes,
    logs,
    log: (l: string) => logs.push(l),
  };
}

describe("custom-domain CLI arg parsing", () => {
  it("parses valid subcommands and rejects invalid hosts/envs/flags", () => {
    expect(
      parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        "Artifacts.FinQore.com",
      ]),
    ).toEqual({
      subcommand: "attach",
      env: "staging",
      installId: ID,
      hostname: CUSTOM,
      apply: false,
      reason: undefined,
    });
    expect(
      parseCliArgs(["unbind", "--env", "prod", "--install", ID, "--apply"]),
    ).toMatchObject({ subcommand: "unbind", env: "prod", apply: true });

    for (const bad of [
      ["bad"],
      ["attach", "--env", "dev", "--install", ID, "--hostname", CUSTOM],
      ["attach", "--env", "staging", "--install", "bad", "--hostname", CUSTOM],
      ["attach", "--env", "staging", "--install", ID],
      [
        "attach",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        "finqore.com",
      ],
      [
        "attach",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        "a.open-artifacts.app",
      ],
      ["status", "--env", "staging", "--install", ID, "--apply"],
    ]) {
      expect(() => parseCliArgs(bad), JSON.stringify(bad)).toThrow(Refused);
    }
  });
});

describe("custom-domain operator flows (cloud #1090)", () => {
  it("attach: dry-run writes nothing; --apply creates CF Custom Hostname and prints CNAME + TXT instructions", async () => {
    const f = makeFixture();
    const dry = await runCustomDomain({
      args: parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        CUSTOM,
      ]),
      cf: f.cf,
      log: f.log,
    });
    expect(dry.applied).toBe(false);
    expect(f.writes).toEqual([]);
    expect(dry.dns?.[0]).toMatchObject({
      type: "CNAME",
      name: CUSTOM,
      value: "fallback.open-artifacts-staging.app",
    });

    const applied = await runCustomDomain({
      args: parseCliArgs([
        "attach",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        CUSTOM,
        "--apply",
      ]),
      cf: f.cf,
      log: f.log,
    });
    expect(applied.applied).toBe(true);
    expect(f.writes).toEqual([`cf:create:${CUSTOM}`]);
    expect(applied.dns?.map((d) => `${d.type}:${d.name}`)).toEqual([
      `CNAME:${CUSTOM}`,
      `TXT:_cf-custom-hostname.${CUSTOM}`,
      `TXT:_acme-challenge.${CUSTOM}`,
    ]);
  });

  it("attach & activate enforce anti-hijack across D1 hosts, installs, and HOSTS KV", async () => {
    const d1HostHijack = makeFixture({ hostsTable: { [CUSTOM]: OTHER } });
    await expect(
      runCustomDomain({
        args: parseCliArgs([
          "attach",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          CUSTOM,
          "--apply",
        ]),
        cf: d1HostHijack.cf,
        log: d1HostHijack.log,
      }),
    ).rejects.toThrow(/anti-hijack/);
    expect(d1HostHijack.writes).toEqual([]);

    const kvHijack = makeFixture({
      kv: { [CUSTOM]: hostsValue(OTHER, "serving", "shared") },
    });
    await expect(
      runCustomDomain({
        args: parseCliArgs([
          "attach",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          CUSTOM,
          "--apply",
        ]),
        cf: kvHijack.cf,
        log: kvHijack.log,
      }),
    ).rejects.toThrow(/anti-hijack/);
    expect(kvHijack.writes).toEqual([]);
  });

  it("activate fails closed unless CF Custom Hostname status === active AND ssl.status === active", async () => {
    for (const ch of [
      null,
      {
        id: "ch_1",
        hostname: CUSTOM,
        status: "pending",
        ssl: { status: "active" },
      },
      {
        id: "ch_1",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "pending_validation" },
      },
    ]) {
      const f = makeFixture({ customHostname: ch });
      await expect(
        runCustomDomain({
          args: parseCliArgs([
            "activate",
            "--env",
            "staging",
            "--install",
            ID,
            "--hostname",
            CUSTOM,
            "--apply",
          ]),
          cf: f.cf,
          provisioning: f.provisioning,
          log: f.log,
        }),
      ).rejects.toThrow(Refused);
      expect(f.writes).toEqual([]);
    }
  });

  it("activate --apply adds host to Turnstile widget domains and flips sealed APP_HOST via provisioning API", async () => {
    const activeCh: CustomHostnameRecord = {
      id: "ch_active",
      hostname: CUSTOM,
      status: "active",
      ssl: { status: "active", method: "txt", type: "dv" },
    };
    const f = makeFixture({ customHostname: activeCh });
    // Dry-run first: zero writes.
    const dry = await runCustomDomain({
      args: parseCliArgs([
        "activate",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        CUSTOM,
      ]),
      cf: f.cf,
      provisioning: f.provisioning,
      log: f.log,
    });
    expect(dry.applied).toBe(false);
    expect(f.writes).toEqual([]);

    // Apply: Turnstile domain added BEFORE provisioning API flip.
    const applied = await runCustomDomain({
      args: parseCliArgs([
        "activate",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        CUSTOM,
        "--apply",
      ]),
      cf: f.cf,
      provisioning: f.provisioning,
      log: f.log,
      requestId: () => "cd-act-fixed123",
    });
    expect(applied.applied).toBe(true);
    expect(applied.currentAppHost).toBe(CUSTOM);
    expect(applied.jobId).toBe("01JOBCUSTOMDOMAIN0000000001");
    expect(f.writes).toEqual([
      `turnstile:open-artifacts-staging.app,${CUSTOM}`,
      `prov:${ID}:${CUSTOM}`,
    ]);
    expect(f.provisioningCalls[0]).toEqual({
      installId: ID,
      customHost: CUSTOM,
      confirmSlug: "finqore",
      reason: `Activate custom subdomain ${CUSTOM}`,
      requestId: "cd-act-fixed123",
    });
  });

  it("status reports CF Custom Hostname, D1 app_host, HOSTS KV, BROKER_REGISTRY, and Turnstile without mutating", async () => {
    const f = makeFixture({
      row: { app_host: CUSTOM },
      kv: {
        [CUSTOM]: formatHostsValue({
          id: ID,
          topology: "shared",
          mode: "serving",
          appHost: CUSTOM,
          slug: "finqore",
        }),
        [DEFAULT_HOST]: formatHostsRedirect({ id: ID, redirectTo: CUSTOM }),
      },
      customHostname: {
        id: "ch_active",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
      turnstileDomains: ["open-artifacts-staging.app", CUSTOM],
    });
    const res = await runCustomDomain({
      args: parseCliArgs([
        "status",
        "--env",
        "staging",
        "--install",
        ID,
        "--hostname",
        CUSTOM,
      ]),
      cf: f.cf,
      log: f.log,
    });
    expect(f.writes).toEqual([]);
    expect(res.currentAppHost).toBe(CUSTOM);
    expect(res.brokerOrigin).toBe(`https://${CUSTOM}`);
    expect(res.turnstileDomainsIncludesHost).toBe(true);
    expect(res.customHostname?.status).toBe("active");
  });

  it("unbind --apply restores default host via provisioning API, removes Turnstile domain, and deletes CF Custom Hostname", async () => {
    const f = makeFixture({
      row: { app_host: CUSTOM },
      customHostname: {
        id: "ch_active",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
      turnstileDomains: ["open-artifacts-staging.app", CUSTOM],
    });
    // Dry-run writes nothing.
    const dry = await runCustomDomain({
      args: parseCliArgs(["unbind", "--env", "staging", "--install", ID]),
      cf: f.cf,
      provisioning: f.provisioning,
      log: f.log,
    });
    expect(dry.applied).toBe(false);
    expect(f.writes).toEqual([]);

    // Apply: flips host back first, then removes Turnstile domain, then deletes CF Custom Hostname.
    const res = await runCustomDomain({
      args: parseCliArgs([
        "unbind",
        "--env",
        "staging",
        "--install",
        ID,
        "--apply",
      ]),
      cf: f.cf,
      provisioning: f.provisioning,
      log: f.log,
      requestId: () => "cd-unb-fixed123",
    });
    expect(res.applied).toBe(true);
    expect(res.currentAppHost).toBe(DEFAULT_HOST);
    expect(f.writes).toEqual([
      `prov:${ID}:null`,
      "turnstile:open-artifacts-staging.app",
      "cf:delete:ch_active",
    ]);
  });
});
