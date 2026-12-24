import { describe, expect, it, vi } from "vitest";
import {
  type CustomDomainCfClient,
  type CustomHostnameRecord,
  createProvisioningClient,
  customDomainVerifyName,
  customDomainVerifyValue,
  HOSTED_DOMAINS,
  type InstallDbRow,
  isCustomAppHost,
  isInstallId,
  type OaEnv,
  type ProvisioningApiClient,
  parseCliArgs,
  parseHostsValue,
  Refused,
  registryKey,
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
    claimsTable?: Record<
      string,
      {
        host: string;
        state: "attaching" | "binding" | "active" | "unbinding";
        cf_hostname_id?: string | null;
      }
    >;
    installsByHost?: Record<string, string>;
    kv?: Record<string, string>;
    customHostname?: CustomHostnameRecord | null;
    turnstileDomains?: string[];
    txtRecords?: Record<string, string[]>;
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
  const claimsTable: Record<
    string,
    {
      host: string;
      state: "attaching" | "binding" | "active" | "unbinding";
      cf_hostname_id: string | null;
    }
  > = Object.fromEntries(
    Object.entries(opts.claimsTable ?? {}).map(([k, v]) => [
      k,
      {
        host: v.host,
        state: v.state,
        cf_hostname_id: v.cf_hostname_id ?? null,
      },
    ]),
  );
  const kv = new Map<string, string>(
    Object.entries({
      [DEFAULT_HOST]: `shared:${ID}`,
      [CONTENT_HOST]: `shared:${ID}`,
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
      if (!/^\s*SELECT\b/i.test(sql)) {
        throw new Error(`CLI must not execute non-SELECT D1 SQL: ${sql}`);
      }
      if (sql.includes("FROM installs i")) {
        return params[0] === row.id
          ? [row as unknown as Record<string, unknown>]
          : [];
      }
      if (sql.includes("FROM custom_domain_claims WHERE install_id")) {
        const claim = claimsTable[String(params[0])];
        return claim ? [claim] : [];
      }
      if (sql.includes("FROM custom_domain_claims WHERE host")) {
        const target = String(params[0]);
        const entry = Object.entries(claimsTable).find(
          ([, c]) => c.host === target,
        );
        return entry ? [{ install_id: entry[0] }] : [];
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
    turnstileFind: vi.fn(async () => widget),
  };
  const provisioningCalls: Parameters<
    ProvisioningApiClient["setCustomDomain"]
  >[0][] = [];
  const provisioning: ProvisioningApiClient = {
    setCustomDomain: vi.fn(async (input) => {
      writes.push(
        `prov:${input.installId}:${String(input.customHost)}${input.attachOnly ? ":attachOnly" : ""}`,
      );
      provisioningCalls.push(input);
      if (input.attachOnly && input.customHost) {
        claimsTable[input.installId] = {
          host: input.customHost,
          state: "attaching",
          cf_hostname_id: "ch_123",
        };
        ch = {
          id: "ch_123",
          hostname: input.customHost,
          status: "pending",
          ownership_verification: {
            type: "txt",
            name: `_cf-custom-hostname.${input.customHost}`,
            value: "verify-tok",
          },
          ssl: {
            status: "pending_validation",
            method: "txt",
            type: "dv",
            validation_records: [
              {
                txt_name: `_acme-challenge.${input.customHost}`,
                txt_value: "dcv-tok",
              },
            ],
          },
        };
      }
      return { jobId: "01JOBCUSTOMDOMAIN0000000001", status: "done" };
    }),
  };
  const txtRecords: Record<string, string[]> = opts.txtRecords ?? {
    [customDomainVerifyName(CUSTOM)]: [customDomainVerifyValue(ID, "staging")],
  };
  const lookupTxt = vi.fn(async (fqdn: string) => txtRecords[fqdn] ?? []);
  const logs: string[] = [];
  return {
    cf,
    provisioning,
    provisioningCalls,
    lookupTxt,
    writes,
    logs,
    claimsTable,
    widget,
    getCustomHostname: () => ch,
    setCustomHostname: (next: CustomHostnameRecord | null) => {
      ch = next;
    },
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
  it("attach: dry-run writes nothing; --apply requires OA_PROVISIONING_TOKEN, delegates via provisioning API (attachOnly: true) with zero direct D1/CF writes, and prints CNAME + TXT instructions", async () => {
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

    // Without OA_PROVISIONING_TOKEN -> refused cleanly with zero writes.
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
        cf: f.cf,
        log: f.log,
      }),
    ).rejects.toThrow(/OA_PROVISIONING_TOKEN is required for attach --apply/);
    expect(f.writes).toEqual([]);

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
      provisioning: f.provisioning,
      log: f.log,
      requestId: () => "cd-att-fixed123",
    });
    expect(applied.applied).toBe(true);
    expect(applied.jobId).toBe("01JOBCUSTOMDOMAIN0000000001");
    expect(f.writes).toEqual([`prov:${ID}:${CUSTOM}:attachOnly`]);
    expect(f.provisioningCalls[0]).toEqual({
      installId: ID,
      customHost: CUSTOM,
      attachOnly: true,
      confirmSlug: "finqore",
      reason: `Attach custom subdomain ${CUSTOM}`,
      requestId: "cd-att-fixed123",
    });
    expect(f.claimsTable[ID]).toEqual({
      host: CUSTOM,
      state: "attaching",
      cf_hostname_id: "ch_123",
    });
    expect(applied.dns?.map((d) => `${d.type}:${d.name}`)).toEqual([
      `CNAME:${CUSTOM}`,
      `TXT:_oa-verify.${CUSTOM}`,
      `TXT:_cf-custom-hostname.${CUSTOM}`,
      `TXT:_acme-challenge.${CUSTOM}`,
    ]);
    expect(applied.dns?.[1]).toMatchObject({
      type: "TXT",
      name: `_oa-verify.${CUSTOM}`,
      value: `oa-install=${ID};env=staging`,
    });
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
      kv: { [CUSTOM]: `shared:${OTHER}` },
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

  it("activate fails closed unless CF Custom Hostname status === active, ssl.status === active, AND _oa-verify TXT matches", async () => {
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
          lookupTxt: f.lookupTxt,
          log: f.log,
        }),
      ).rejects.toThrow(Refused);
      expect(f.writes).toEqual([]);
    }

    // Missing, wrong-install, or wrong-env _oa-verify TXT refuses with zero writes.
    const activeCh: CustomHostnameRecord = {
      id: "ch_active",
      hostname: CUSTOM,
      status: "active",
      ssl: { status: "active" },
    };
    for (const badTxt of [
      {},
      {
        [customDomainVerifyName(CUSTOM)]: [
          customDomainVerifyValue(OTHER, "staging"),
        ],
      },
      {
        [customDomainVerifyName(CUSTOM)]: [customDomainVerifyValue(ID, "prod")],
      },
    ]) {
      const f = makeFixture({ customHostname: activeCh, txtRecords: badTxt });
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
          lookupTxt: f.lookupTxt,
          log: f.log,
        }),
      ).rejects.toThrow(/missing or mismatched TXT record/);
      expect(f.writes).toEqual([]);
    }
  });

  it("activate --apply delegates Turnstile and sealed APP_HOST lifecycle to provisioning API without client-side Turnstile writes", async () => {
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
      lookupTxt: f.lookupTxt,
      log: f.log,
    });
    expect(dry.applied).toBe(false);
    expect(f.writes).toEqual([]);

    // Apply: delegates Turnstile + D1/KV flip exclusively to provisioning API.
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
      lookupTxt: f.lookupTxt,
      log: f.log,
      requestId: () => "cd-act-fixed123",
    });
    expect(applied.applied).toBe(true);
    expect(applied.currentAppHost).toBe(CUSTOM);
    expect(applied.jobId).toBe("01JOBCUSTOMDOMAIN0000000001");
    expect(f.writes).toEqual([`prov:${ID}:${CUSTOM}`]);
    expect(f.provisioningCalls[0]).toEqual({
      installId: ID,
      customHost: CUSTOM,
      confirmSlug: "finqore",
      reason: `Activate custom subdomain ${CUSTOM}`,
      requestId: "cd-act-fixed123",
    });
  });

  it("status reports CF Custom Hostname, _oa-verify TXT, D1 app_host, HOSTS KV, BROKER_REGISTRY, and Turnstile without mutating", async () => {
    const f = makeFixture({
      row: { app_host: CUSTOM },
      kv: {
        [CUSTOM]: JSON.stringify({
          id: ID,
          topology: "shared",
          mode: "serving",
          appHost: CUSTOM,
          slug: "finqore",
        }),
        [DEFAULT_HOST]: JSON.stringify({
          id: ID,
          mode: "redirect",
          redirectTo: CUSTOM,
        }),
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
      lookupTxt: f.lookupTxt,
      log: f.log,
    });
    expect(f.writes).toEqual([]);
    expect(res.currentAppHost).toBe(CUSTOM);
    expect(res.brokerOrigin).toBe(`https://${CUSTOM}`);
    expect(res.turnstileDomainsIncludesHost).toBe(true);
    expect(res.customHostname?.status).toBe("active");
    expect(res.oaVerifyTxt).toEqual({
      name: `_oa-verify.${CUSTOM}`,
      expected: `oa-install=${ID};env=staging`,
      found: [`oa-install=${ID};env=staging`],
      verified: true,
    });
  });

  it("refuses direct customA -> customB replacement and mistyped --hostname on unbind with zero writes (Finding 5)", async () => {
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
    // Direct customA -> customB on activate refused.
    await expect(
      runCustomDomain({
        args: parseCliArgs([
          "activate",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          "docs.finqore.com",
          "--apply",
        ]),
        cf: f.cf,
        provisioning: f.provisioning,
        lookupTxt: f.lookupTxt,
        log: f.log,
      }),
    ).rejects.toThrow(/unbind it before activating/);
    expect(f.writes).toEqual([]);

    // Mistyped --hostname on unbind refused with ZERO API/Turnstile/CF calls.
    await expect(
      runCustomDomain({
        args: parseCliArgs([
          "unbind",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          "wrong.example.com",
          "--apply",
        ]),
        cf: f.cf,
        provisioning: f.provisioning,
        log: f.log,
      }),
    ).rejects.toThrow(/hostname mismatch/);
    expect(f.writes).toEqual([]);
    expect(f.cf.turnstileFind).not.toHaveBeenCalled();
    expect(f.cf.customHostnameFind).not.toHaveBeenCalled();
    expect(f.provisioning.setCustomDomain).not.toHaveBeenCalled();
  });

  it("unbind requires a durable D1 ownership record, supports recovery via provisioning API for binding/unbinding claims, and refuses unrecorded hostnames (R2 Findings 1 & 2)", async () => {
    // 1. Recovery when installs.app_host is already on defaultHost BUT D1
    //    `custom_domain_claims` still holds an 'attaching', 'binding', or
    //    'unbinding' claim -> submits cancellation/recovery unbind job.
    for (const claimState of ["attaching", "unbinding", "binding"] as const) {
      const recovery = makeFixture({
        row: { app_host: DEFAULT_HOST },
        hostsTable: claimState === "attaching" ? {} : { [CUSTOM]: ID },
        claimsTable: {
          [ID]: {
            host: CUSTOM,
            state: claimState,
            cf_hostname_id: "ch_dangling",
          },
        },
        customHostname: {
          id: "ch_dangling",
          hostname: CUSTOM,
          status: claimState === "attaching" ? "pending" : "active",
          ssl: {
            status:
              claimState === "attaching" ? "pending_validation" : "active",
          },
        },
        turnstileDomains:
          claimState === "attaching"
            ? ["open-artifacts-staging.app"]
            : ["open-artifacts-staging.app", CUSTOM],
      });
      const recRes = await runCustomDomain({
        args: parseCliArgs([
          "unbind",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          CUSTOM,
          "--apply",
        ]),
        cf: recovery.cf,
        provisioning: recovery.provisioning,
        log: recovery.log,
      });
      expect(recRes.applied).toBe(true);
      expect(recRes.jobId).toBe("01JOBCUSTOMDOMAIN0000000001");
      expect(recovery.writes).toEqual([`prov:${ID}:null`]);

      // 2. Mistyped --hostname against a pending D1 claim fails closed.
      await expect(
        runCustomDomain({
          args: parseCliArgs([
            "unbind",
            "--env",
            "staging",
            "--install",
            ID,
            "--hostname",
            "wrong.example.com",
            "--apply",
          ]),
          cf: recovery.cf,
          provisioning: recovery.provisioning,
          log: recovery.log,
        }),
      ).rejects.toThrow(/hostname mismatch/);

      // 4. Competing attach/activate while pending claim exists is refused.
      await expect(
        runCustomDomain({
          args: parseCliArgs([
            "attach",
            "--env",
            "staging",
            "--install",
            ID,
            "--hostname",
            "docs.finqore.com",
            "--apply",
          ]),
          cf: recovery.cf,
          log: recovery.log,
        }),
      ).rejects.toThrow(/unbind it before attaching/);
    }

    // 3. No durable ownership record in installs.app_host OR custom_domain_claims
    //    -> refuses even if a dangling CF Custom Hostname / Turnstile domain exists!
    const unrecorded = makeFixture({
      row: { app_host: DEFAULT_HOST },
      customHostname: {
        id: "ch_unrecorded",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
      turnstileDomains: ["open-artifacts-staging.app", CUSTOM],
    });
    await expect(
      runCustomDomain({
        args: parseCliArgs([
          "unbind",
          "--env",
          "staging",
          "--install",
          ID,
          "--hostname",
          CUSTOM,
          "--apply",
        ]),
        cf: unrecorded.cf,
        provisioning: unrecorded.provisioning,
        log: unrecorded.log,
      }),
    ).rejects.toThrow(
      /no recorded custom domain in D1 installs or custom_domain_claims/,
    );
    expect(unrecorded.writes).toEqual([]);
    expect(unrecorded.provisioning.setCustomDomain).not.toHaveBeenCalled();
  });

  it("R4 Repro 1: attach --apply delegates serialized attaching claim + CF create to provisioning API and immediate unbind --apply on the same fixture succeeds without touching Turnstile", async () => {
    const f = makeFixture({ txtRecords: {} });

    // 1. attach --apply submits attachOnly: true via provisioning API with zero
    //    direct D1/CF mutations and without touching Turnstile.
    const attached = await runCustomDomain({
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
      provisioning: f.provisioning,
      lookupTxt: f.lookupTxt,
      log: f.log,
      requestId: () => "cd-att-r4repro1",
    });
    expect(attached.applied).toBe(true);
    expect(f.writes).toEqual([`prov:${ID}:${CUSTOM}:attachOnly`]);
    expect(f.claimsTable[ID]).toEqual({
      host: CUSTOM,
      state: "attaching",
      cf_hostname_id: "ch_123",
    });
    expect(f.widget.domains).toEqual(["open-artifacts-staging.app"]);

    // 2. Idempotent attach --apply on the same owned CF record succeeds with applied: false
    //    and submits no extra provisioning job.
    const repeatAttach = await runCustomDomain({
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
      provisioning: f.provisioning,
      lookupTxt: f.lookupTxt,
      log: f.log,
    });
    expect(repeatAttach.applied).toBe(false);
    expect(f.writes).toHaveLength(1);

    // 3. Dry-run unbind immediately after attach --apply discovers the attaching claim.
    const dryUnbind = await runCustomDomain({
      args: parseCliArgs(["unbind", "--env", "staging", "--install", ID]),
      cf: f.cf,
      provisioning: f.provisioning,
      log: f.log,
    });
    expect(dryUnbind.applied).toBe(false);
    expect(dryUnbind.hostname).toBe(CUSTOM);
    expect(dryUnbind.turnstileDomainsIncludesHost).toBe(false);

    // 4. Immediate unbind --apply on the SAME fixture succeeds.
    const unbound = await runCustomDomain({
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
      requestId: () => "cd-unb-r4repro1",
    });
    expect(unbound.applied).toBe(true);
    expect(unbound.hostname).toBe(CUSTOM);
    expect(unbound.jobId).toBe("01JOBCUSTOMDOMAIN0000000001");
    expect(f.provisioningCalls).toEqual([
      {
        installId: ID,
        customHost: CUSTOM,
        attachOnly: true,
        confirmSlug: "finqore",
        reason: `Attach custom subdomain ${CUSTOM}`,
        requestId: "cd-att-r4repro1",
      },
      {
        installId: ID,
        customHost: null,
        confirmSlug: "finqore",
        reason: `Unbind custom subdomain ${CUSTOM}`,
        requestId: "cd-unb-r4repro1",
      },
    ]);
    expect(f.widget.domains).toEqual(["open-artifacts-staging.app"]);
  });

  it("R4/R5 refusal & recovery: refuses pre-existing/unrelated CF records, refuses mismatched activate IDs, handles interrupted pre-create via provisioning API, and sends attachOnly: true via createProvisioningClient", async () => {
    // 1. Pre-existing CF Custom Hostname with NO owned claim -> BOTH dry-run
    //    and --apply attach REFUSE with zero writes and never adopt it.
    const preExisting = makeFixture({
      customHostname: {
        id: "ch_preexisting",
        hostname: CUSTOM,
        status: "pending",
        ssl: { status: "pending_validation" },
      },
    });
    for (const extra of [[], ["--apply"]]) {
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
            ...extra,
          ]),
          cf: preExisting.cf,
          provisioning: preExisting.provisioning,
          log: preExisting.log,
        }),
      ).rejects.toThrow(/pre-existing or unrelated CF Custom Hostname/);
      expect(preExisting.writes).toEqual([]);
      expect(preExisting.claimsTable[ID]).toBeUndefined();
    }

    // 2. Interrupted pre-create (attaching with cf_hostname_id = NULL) while
    //    a live CF object exists -> attach REFUSES with ambiguous ownership.
    const ambiguous = makeFixture({
      claimsTable: {
        [ID]: { host: CUSTOM, state: "attaching", cf_hostname_id: null },
      },
      customHostname: {
        id: "ch_mystery",
        hostname: CUSTOM,
        status: "pending",
        ssl: { status: "pending_validation" },
      },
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
        cf: ambiguous.cf,
        provisioning: ambiguous.provisioning,
        log: ambiguous.log,
      }),
    ).rejects.toThrow(/ambiguous ownership/);
    expect(ambiguous.writes).toEqual([]);

    // 3. Interrupted pre-create (attaching with cf_hostname_id = NULL) when CF
    //    has NO object -> attach --apply submits serialized attachOnly job!
    const retryable = makeFixture({
      claimsTable: {
        [ID]: { host: CUSTOM, state: "attaching", cf_hostname_id: null },
      },
      customHostname: null,
    });
    const retried = await runCustomDomain({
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
      cf: retryable.cf,
      provisioning: retryable.provisioning,
      log: retryable.log,
    });
    expect(retried.applied).toBe(true);
    expect(retryable.writes).toEqual([`prov:${ID}:${CUSTOM}:attachOnly`]);
    expect(retryable.claimsTable[ID]).toEqual({
      host: CUSTOM,
      state: "attaching",
      cf_hostname_id: "ch_123",
    });

    // 4. createProvisioningClient sends attachOnly: true in POST body and polls R15.
    const attachJobId = "01JOBATTACHONLY00000000001";
    const sentBodies: Record<string, unknown>[] = [];
    const httpFix = makeFixture();
    const attachFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/v1/installs/${ID}/custom-domain`)) {
          sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
          httpFix.setCustomHostname({
            id: "ch_http_1",
            hostname: CUSTOM,
            status: "pending",
            ssl: { status: "pending_validation" },
          });
          return new Response(
            JSON.stringify({ id: attachJobId, status: "queued" }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith(`/v1/jobs/${attachJobId}?wait=25000`)) {
          return new Response(
            JSON.stringify({ id: attachJobId, status: "done" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`unexpected URL ${url}`);
      },
    ) as unknown as typeof fetch;
    const httpAttach = await runCustomDomain({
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
      cf: httpFix.cf,
      provisioning: createProvisioningClient({
        env: "staging",
        token: "oauth-tok",
        fetcher: attachFetch,
      }),
      log: httpFix.log,
      requestId: () => "cd-att-http1",
    });
    expect(httpAttach.applied).toBe(true);
    expect(httpAttach.jobId).toBe(attachJobId);
    expect(httpAttach.customHostname?.id).toBe("ch_http_1");
    expect(sentBodies).toEqual([
      {
        customHost: CUSTOM,
        attachOnly: true,
        confirmSlug: "finqore",
        reason: `Attach custom subdomain ${CUSTOM}`,
        requestId: "cd-att-http1",
      },
    ]);

    // 5. activate refuses when live CF Custom Hostname id != claimed cf_hostname_id!
    const mismatchedActivate = makeFixture({
      claimsTable: {
        [ID]: { host: CUSTOM, state: "attaching", cf_hostname_id: "ch_owned" },
      },
      customHostname: {
        id: "ch_other",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
    });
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
        cf: mismatchedActivate.cf,
        provisioning: mismatchedActivate.provisioning,
        lookupTxt: mismatchedActivate.lookupTxt,
        log: mismatchedActivate.log,
      }),
    ).rejects.toThrow(/does not match claimed cf_hostname_id/);
    expect(mismatchedActivate.writes).toEqual([]);
  });

  it("does not mistake registered SITE_HOSTS in D1 hosts for pending custom APP_HOSTs across attach, status, activate, and unbind (R3 Finding 3)", async () => {
    const siteHost = "docs.finqore.com";
    const activeCh: CustomHostnameRecord = {
      id: "ch_active",
      hostname: CUSTOM,
      status: "active",
      ssl: { status: "active" },
    };
    const f = makeFixture({
      row: { app_host: DEFAULT_HOST },
      hostsTable: { [siteHost]: ID },
      customHostname: null,
    });

    // 1. status reports hostname: null (ignores siteHost in D1 hosts).
    const statusRes = await runCustomDomain({
      args: parseCliArgs(["status", "--env", "staging", "--install", ID]),
      cf: f.cf,
      lookupTxt: f.lookupTxt,
      log: f.log,
    });
    expect(statusRes.hostname).toBeNull();

    // 2. attach allows attaching CUSTOM alongside siteHost.
    const attachRes = await runCustomDomain({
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
    expect(attachRes.hostname).toBe(CUSTOM);

    // 3. activate allows activating CUSTOM alongside siteHost.
    f.setCustomHostname(activeCh);
    const activateRes = await runCustomDomain({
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
      lookupTxt: f.lookupTxt,
      log: f.log,
    });
    expect(activateRes.applied).toBe(true);
    expect(f.writes).toEqual([`prov:${ID}:${CUSTOM}`]);

    // 4. unbind refuses when no custom APP_HOST claim exists (never touches siteHost!).
    await expect(
      runCustomDomain({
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
      }),
    ).rejects.toThrow(
      /no recorded custom domain in D1 installs or custom_domain_claims/,
    );
    expect(f.provisioningCalls).toHaveLength(1);
  });

  it("createProvisioningClient polls R15 top-level status with wait=25000 in 1 poll for activate & unbind, and aborts cleanup on failed/403/500/timeout (Finding 2)", async () => {
    const jobId = "01JOBR15TEST00000000000001";

    // 1. activate --apply with real HTTP client: POST returns 202 { id, status: "queued" },
    //    R15 GET /v1/jobs/:id?wait=25000 returns top-level { id, status: "done" } in 1 poll.
    const activateCalls: string[] = [];
    const activateFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      activateCalls.push(url);
      if (url.endsWith(`/v1/installs/${ID}/custom-domain`)) {
        return new Response(JSON.stringify({ id: jobId, status: "queued" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(`/v1/jobs/${jobId}?wait=25000`)) {
        return new Response(JSON.stringify({ id: jobId, status: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const actFix = makeFixture({
      customHostname: {
        id: "ch_active",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
    });
    const actRes = await runCustomDomain({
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
      cf: actFix.cf,
      provisioning: createProvisioningClient({
        env: "staging",
        token: "oauth-tok",
        fetcher: activateFetch,
      }),
      lookupTxt: actFix.lookupTxt,
      log: actFix.log,
    });
    expect(actRes.applied).toBe(true);
    expect(actRes.jobId).toBe(jobId);
    expect(activateCalls).toEqual([
      `https://api.open-artifacts-staging.app/v1/installs/${ID}/custom-domain`,
      `https://api.open-artifacts-staging.app/v1/jobs/${jobId}?wait=25000`,
    ]);

    // 2. unbind --apply with real HTTP client: waits for R15 "done" in 1 poll (all cleanup runs server-side).
    const unbindEvents: string[] = [];
    const unbindFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/v1/installs/${ID}/custom-domain`)) {
        unbindEvents.push("post");
        return new Response(
          JSON.stringify({ job: { id: jobId, status: "queued" } }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith(`/v1/jobs/${jobId}?wait=25000`)) {
        unbindEvents.push("r15:done");
        return new Response(JSON.stringify({ id: jobId, status: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const unbFix = makeFixture({
      row: { app_host: CUSTOM },
      customHostname: {
        id: "ch_active",
        hostname: CUSTOM,
        status: "active",
        ssl: { status: "active" },
      },
      turnstileDomains: ["open-artifacts-staging.app", CUSTOM],
    });

    const unbRes = await runCustomDomain({
      args: parseCliArgs([
        "unbind",
        "--env",
        "staging",
        "--install",
        ID,
        "--apply",
      ]),
      cf: unbFix.cf,
      provisioning: createProvisioningClient({
        env: "staging",
        token: "oauth-tok",
        fetcher: unbindFetch,
      }),
      log: unbFix.log,
    });
    expect(unbRes.applied).toBe(true);
    expect(unbindEvents).toEqual(["post", "r15:done"]);
    expect(unbFix.writes).toEqual([]);

    // 3. R15 terminal failed, HTTP 403 (missing installs:read), HTTP 500, and timeout -> throw & skip unbind cleanup!
    for (const [label, pollResponse, expectMsg] of [
      [
        "failed",
        () =>
          new Response(
            JSON.stringify({
              id: jobId,
              status: "failed",
              error: { code: "invalid_state", message: "verification failed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        /failed.*invalid_state/,
      ],
      [
        "403",
        () =>
          new Response(
            JSON.stringify({
              error: { code: "forbidden", message: "missing scope" },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
        /installs:read/,
      ],
      [
        "500",
        () =>
          new Response(JSON.stringify({ error: { code: "internal" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        /HTTP 500/,
      ],
      [
        "timeout",
        () =>
          new Response(JSON.stringify({ id: jobId, status: "running" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        /timed out/,
      ],
    ] as const) {
      const failFix = makeFixture({
        row: { app_host: CUSTOM },
        customHostname: {
          id: "ch_active",
          hostname: CUSTOM,
          status: "active",
          ssl: { status: "active" },
        },
        turnstileDomains: ["open-artifacts-staging.app", CUSTOM],
      });
      const failFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/v1/installs/${ID}/custom-domain`)) {
          return new Response(
            JSON.stringify({ job: { id: jobId, status: "queued" } }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        return pollResponse();
      }) as unknown as typeof fetch;

      await expect(
        runCustomDomain({
          args: parseCliArgs([
            "unbind",
            "--env",
            "staging",
            "--install",
            ID,
            "--apply",
          ]),
          cf: failFix.cf,
          provisioning: createProvisioningClient({
            env: "staging",
            token: "oauth-tok",
            fetcher: failFetch,
            maxPolls: 2,
          }),
          log: failFix.log,
        }),
        label,
      ).rejects.toThrow(expectMsg);
      expect(failFix.writes, label).toEqual([]);
    }
  });

  it("unbind --apply delegates default host restoration and provider cleanup exclusively to provisioning API", async () => {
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

    // Apply: delegates host restore, Turnstile removal, and CF Custom Hostname delete to provisioning API.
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
    expect(f.writes).toEqual([`prov:${ID}:null`]);
  });
});

describe("parity with packages/provision/src/names.ts", () => {
  it("matches isCustomAppHost, customDomainVerifyName/Value, HOSTED_DOMAINS, isInstallId, registryKey, and parseHostsValue", async () => {
    const namesPath = "../../packages/provision/src/names.ts";
    const names = (await import(namesPath)) as {
      HOSTED_DOMAINS: Record<OaEnv, { app: string; content: string }>;
      isCustomAppHost: (host: unknown, env: OaEnv) => boolean;
      customDomainVerifyName: (host: string) => string;
      customDomainVerifyValue: (installId: string, env: OaEnv) => string;
      isInstallId: (s: string) => boolean;
      parseHostsValue: (v: unknown) => { installId: string } | null;
      registryKey: (id: string) => string;
    };

    expect(HOSTED_DOMAINS).toEqual(names.HOSTED_DOMAINS);
    expect(customDomainVerifyName(CUSTOM)).toBe(
      names.customDomainVerifyName(CUSTOM),
    );
    expect(customDomainVerifyValue(ID, "staging")).toBe(
      names.customDomainVerifyValue(ID, "staging"),
    );
    expect(customDomainVerifyValue(ID, "prod")).toBe(
      names.customDomainVerifyValue(ID, "prod"),
    );
    for (const id of [ID, OTHER, "bad", "i000000admin", "iABC123def45"]) {
      expect(isInstallId(id), id).toBe(names.isInstallId(id));
    }
    expect(registryKey(ID)).toBe(names.registryKey(ID));

    const hostCases: unknown[] = [
      "artifacts.finqore.com",
      "docs.sub.finqore.co.uk",
      "a.b.c",
      "finqore.com",
      "www.finqore.com",
      "Artifacts.FinQore.com",
      "a.open-artifacts.app",
      "a.open-artifacts.page",
      "a.open-artifacts-staging.app",
      "a.open-artifacts-staging.page",
      "open-artifacts.app",
      "open-artifacts-staging.app",
      "xn--bcher-kva.example.com",
      "a.b.localhost",
      "a.b.local",
      "a.b.internal",
      "a.b.arpa",
      "a.b.invalid",
      "a.b.example",
      "a.b.test",
      "1.2.3.4",
      "a.-bad.com",
      "a.bad-.com",
      "",
      null,
      42,
      `${"a".repeat(64)}.finqore.com`,
      `${"a.".repeat(127)}com`,
    ];
    for (const env of ["staging", "prod"] as const) {
      for (const h of hostCases) {
        expect(isCustomAppHost(h, env), `${env}:${String(h)}`).toBe(
          names.isCustomAppHost(h, env),
        );
      }
    }

    const kvCases: unknown[] = [
      ID,
      `shared:${ID}`,
      `paused:shared:${ID}`,
      `closed:${ID}`,
      "i000000admin",
      JSON.stringify({
        id: ID,
        topology: "shared",
        mode: "serving",
        appHost: CUSTOM,
        slug: "finqore",
      }),
      JSON.stringify({ id: ID, mode: "redirect", redirectTo: CUSTOM }),
      JSON.stringify({ id: ID, mode: "redirect", redirectTo: "finqore.com" }),
      "{not-json",
      "",
    ];
    for (const v of kvCases) {
      expect(parseHostsValue(v)?.installId ?? null, String(v)).toBe(
        names.parseHostsValue(v)?.installId ?? null,
      );
    }
  });
});
