import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { root, sandbox } from "../ci/stubs.ts";

// hosted-zones.sh: plan reads only and lists each change; apply makes exactly
// those; a different `*` record or route stops both. Tokens reach curl on stdin.
const SCRIPT = join(root, "scripts/ops/hosted-zones.sh");
const TOK = "cf-token-SHOULD-NEVER-APPEAR";
const APPZ = "a".repeat(32);
const PAGEZ = "b".repeat(32);

// curl: every call must carry the one token (CLOUDFLARE_API_TOKEN) on stdin.
// State: $STATE/wild-<zone>.json, setting-<zone>-<k>.json, routes-<zone>.json,
// workers (names that exist); writes are logged as "WRITE <method> <path> <body>"
// and land in the state, unless $DROP names the kind (dns, setting, route):
// then the API says success and nothing changes.
const curl = `
cfg="$(cat)"
tok=""; case "$cfg" in *"$TOK_EXPECT"*) tok=ok ;; esac
m=GET; body=""
for ((i = 1; i <= $#; i++)); do
  [ "\${!i}" = -X ] && { j=$((i + 1)); m="\${!j}"; }
  [ "\${!i}" = -d ] && { j=$((i + 1)); body="\${!j}"; }
done
url="\${@: -1}"; path="\${url#https://api.cloudflare.com/client/v4}"
echo "CALL $m $path" >> "$STUB_LOG"
[ "$m" = GET ] || echo "WRITE $m $path $body" >> "$STUB_LOG"
ok() { printf '{"success":true,"result":%s}' "$1"; }
case "$path" in
  /accounts/*/workers/scripts/*/settings)
    w="\${path#*/workers/scripts/}"; w="\${w%%/*}"
    # Like Cloudflare: 10007 is "not found"; any other failure is another code.
    if [ "$tok" != ok ]; then echo '{"success":false,"errors":[{"code":10000}]}'
    elif [ -f "$STATE/neterr-$w" ]; then echo "curl: (6) Could not resolve host" >&2; exit 6
    elif [ -f "$STATE/fail-$w" ]; then echo '{"success":false,"errors":[{"code":10001,"message":"boom"}]}'
    elif grep -qx "$w" "$STATE/workers"; then ok '{}'
    else echo '{"success":false,"errors":[{"code":10007,"message":"not found"}]}'; fi ;;
  /user/tokens/verify) [ "$tok" = ok ] && ok '{"status":"active"}' || echo '{"success":false}' ;;
  "/zones?name="*)
    [ "$tok" = ok ] || { echo '{"success":false}'; exit 0; }
    q="\${path#*name=}"; n="\${q%%&*}"
    # Only the account-scoped lookup answers; ZONE_OWNER fakes another account's zone.
    case "$q" in *"&account.id=$STUB_ACCT") ;; *) echo '{"success":false}'; exit 0 ;; esac
    case "$n" in *.page) id="$PAGEZ" ;; *) id="$APPZ" ;; esac
    ok "[{\\"id\\":\\"$id\\",\\"name\\":\\"$n\\",\\"account\\":{\\"id\\":\\"\${ZONE_OWNER:-$STUB_ACCT}\\"}}]" ;;
  /zones/*/dns_records\\?name=fallback.*)
    z="\${path#/zones/}"; z="\${z%%/*}"; ok "$(cat "$STATE/fallback-$z.json" 2>/dev/null || echo '[]')" ;;
  /zones/*/dns_records\\?name=*)
    z="\${path#/zones/}"; z="\${z%%/*}"; ok "$(cat "$STATE/wild-$z.json" 2>/dev/null || echo '[]')" ;;
  /zones/*/dns_records)
    z="\${path#/zones/}"; z="\${z%%/*}"
    if [[ "$body" == *'"name":"fallback"'* ]]; then
      [ "$DROP" = dns_fallback ] || echo '[{"type":"AAAA","content":"100::","proxied":true}]' > "$STATE/fallback-$z.json"
    else
      [ "$DROP" = dns ] || echo '[{"type":"AAAA","content":"100::","proxied":true}]' > "$STATE/wild-$z.json"
    fi
    ok '{}' ;;
  /zones/*/custom_hostnames/fallback_origin)
    z="\${path#/zones/}"; z="\${z%%/*}"
    f="$STATE/fallback-origin-$z.json"
    if [ "$m" = PUT ]; then
      [ "$DROP" = fallback_origin ] || printf '%s' "$body" > "$f"
      ok "$(cat "$f" 2>/dev/null || echo "$body")"
    elif [ -f "$f" ]; then
      ok "$(cat "$f")"
    elif [ -f "$STATE/fallback-origin-err-$z.json" ]; then
      cat "$STATE/fallback-origin-err-$z.json"
    else
      echo '{"success":false,"errors":[{"code":1436,"message":"Custom Hostname Fallback Origin not found"}]}'
    fi ;;
  /zones/*/settings/*)
    z="\${path#/zones/}"; z="\${z%%/*}"; k="\${path##*/}"
    if [ "$m" = PATCH ]; then v="\${body#*:}"; v="\${v%\\}}"
      [ "$DROP" = setting ] || printf '%s' "$v" > "$STATE/setting-$z-$k.json"; ok "{\\"value\\":$v}"
    else ok "{\\"value\\":$(cat "$STATE/setting-$z-$k.json" 2>/dev/null || echo '"off"')}"; fi ;;
  /zones/*/workers/routes)
    z="\${path#/zones/}"; z="\${z%%/*}"
    f="$STATE/routes-$z.json"
    if [ "$m" = POST ]; then
      if [ "$DROP" != route ]; then
        [ -f "$f" ] || echo '[]' > "$f"
        if [ -n "\${READBACK_SCRIPT:-}" ]; then
          jq -c --argjson r "$body" --arg s "$READBACK_SCRIPT" '. + [$r + {script: $s}]' "$f" > "$f.new" && mv "$f.new" "$f"
        elif [ -n "\${READBACK_INJECT_ROUTE:-}" ]; then
          jq -c --argjson r "$body" --argjson extra "$READBACK_INJECT_ROUTE" '. + [$r, $extra]' "$f" > "$f.new" && mv "$f.new" "$f"
        else
          jq -c --argjson r "$body" '. + [$r]' "$f" > "$f.new" && mv "$f.new" "$f"
        fi
      fi
      ok '{}'
    else ok "$(cat "$f" 2>/dev/null || echo '[]')"; fi ;;
  *) echo '{"success":false,"errors":[{"message":"unexpected path"}]}' ;;
esac`;

const WILD = '[{"type":"AAAA","content":"100::","proxied":true}]';
const DONE: Record<string, string> = {
  [`wild-${APPZ}.json`]: WILD,
  [`wild-${PAGEZ}.json`]: WILD,
  [`routes-${APPZ}.json`]: JSON.stringify([
    { pattern: "auth.open-artifacts.app/*", script: "oa-p-auth-broker" },
    {
      pattern: "directory.open-artifacts.app/*",
      script: "oa-p-directory-broker",
    },
    { pattern: "*.open-artifacts.app/*", script: "oa-p-dispatch" },
    { pattern: "admin.open-artifacts.app/*", script: "oa-p-provisioning" },
    { pattern: "api.open-artifacts.app/*", script: "oa-p-provisioning" },
  ]),
  [`routes-${PAGEZ}.json`]: JSON.stringify([
    { pattern: "*.open-artifacts.page/*", script: "oa-p-dispatch" },
  ]),
};
for (const z of [APPZ, PAGEZ]) {
  DONE[`setting-${z}-ssl.json`] = '"strict"';
  DONE[`setting-${z}-always_use_https.json`] = '"on"';
  DONE[`setting-${z}-min_tls_version.json`] = '"1.2"';
}

const setup = (
  files: Record<string, string> = {},
  workers = [
    "oa-p-dispatch",
    "oa-p-auth-broker",
    "oa-p-directory-broker",
    "oa-p-provisioning",
  ],
) => {
  const sb = sandbox({ curl });
  const state = join(sb.dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "workers"), `${workers.join("\n")}\n`);
  for (const [f, v] of Object.entries(files)) writeFileSync(join(state, f), v);
  const summary = join(sb.dir, "summary.md");
  writeFileSync(summary, "");
  const run = (
    mode: string,
    env = "prod",
    extra: Record<string, string> = {},
  ) => {
    const r = sb.run(["bash", SCRIPT, env, mode], {
      env: {
        STATE: state,
        CLOUDFLARE_API_TOKEN: TOK,
        TOK_EXPECT: TOK,
        CLOUDFLARE_ACCOUNT_ID: "26ac346086d4405f7a976d48747a2a75",
        STUB_ACCT: "26ac346086d4405f7a976d48747a2a75",
        APPZ,
        PAGEZ,
        GITHUB_STEP_SUMMARY: summary,
        DROP: "",
        ...extra,
      },
    });
    const log = sb.log();
    return {
      ...r,
      log,
      calls: log.filter((l) => l.startsWith("CALL ")),
      writes: log.filter((l) => l.startsWith("WRITE")),
      summary: readFileSync(summary, "utf8"),
    };
  };
  return { run };
};
const clean = (r: {
  out: string;
  err: string;
  log: string[];
  summary: string;
}) => {
  expect([r.out, r.err, r.summary, ...r.log].join("\n")).not.toContain(TOK);
};

describe("hosted-zones.sh", () => {
  it("plan on fresh zones lists every change, writes nothing, and fills the summary", () => {
    const r = setup().run("plan");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    for (const line of [
      "open-artifacts.app: create AAAA * -> 100:: (proxied)",
      'open-artifacts.page: set ssl "off" -> "strict"',
      "route *.open-artifacts.page/* -> oa-p-dispatch: add",
      "route auth.open-artifacts.app/* -> oa-p-auth-broker: add",
      "route admin.open-artifacts.app/* -> oa-p-provisioning: add",
      "route api.open-artifacts.app/* -> oa-p-provisioning: add",
      "plan only: nothing changed",
    ]) {
      expect(r.out).toContain(line);
      expect(r.summary).toContain(line);
    }
    // Prod keeps signup.<app> on dispatch (#40: off unless signup_deploy is on).
    expect(r.out).not.toContain("signup.");
    clean(r);
  });
  it("prod: the signup route is planned and added only with PROD_SIGNUP_DEPLOY=on (#40)", () => {
    const line = "route signup.open-artifacts.app/* -> oa-p-provisioning: add";
    for (const extra of [
      {},
      { PROD_SIGNUP_DEPLOY: "" },
      { PROD_SIGNUP_DEPLOY: "off" },
      { PROD_SIGNUP_DEPLOY: "1" },
    ] as Record<string, string>[]) {
      const r = setup().run("apply", "prod", extra);
      expect(r.code, r.err).toBe(0);
      expect(r.out).not.toContain("signup.");
      expect(
        r.writes.filter((w) => w.includes("/workers/routes ")),
      ).toHaveLength(6);
    }
    const on = setup().run("apply", "prod", { PROD_SIGNUP_DEPLOY: "on" });
    expect(on.code, on.err).toBe(0);
    expect(on.out).toContain(line);
    expect(
      on.writes.filter((w) => w.includes("/workers/routes ")),
    ).toHaveLength(7);
  });
  it("prod with signup_deploy off and a leftover signup route: refused naming the switch, nothing written (#40)", () => {
    const files = {
      ...DONE,
      [`routes-${APPZ}.json`]: JSON.stringify([
        ...JSON.parse(DONE[`routes-${APPZ}.json`] as string),
        {
          pattern: "signup.open-artifacts.app/*",
          script: "oa-p-provisioning",
        },
      ]),
    };
    for (const mode of ["plan", "apply"]) {
      const r = setup(files).run(mode, "prod", { PROD_SIGNUP_DEPLOY: "off" });
      expect(r.code, mode).toBe(1);
      expect(r.err).toContain("signup_deploy is off");
      expect(r.err).toContain("remove the route by hand");
      expect(r.writes).toEqual([]);
    }
    const on = setup(files).run("plan", "prod", { PROD_SIGNUP_DEPLOY: "on" });
    expect(on.code, on.err).toBe(0);
  });
  it("apply makes exactly the planned writes: 2 records, 6 settings, 6 routes", () => {
    const r = setup().run("apply");
    expect(r.code).toBe(0);
    expect(r.writes.filter((w) => w.includes("/dns_records "))).toHaveLength(2);
    expect(
      r.writes.filter(
        (w) => w.startsWith("WRITE PATCH") && w.includes("/settings/"),
      ),
    ).toHaveLength(6);
    expect(r.writes.filter((w) => w.includes("/workers/routes "))).toHaveLength(
      6,
    );
    expect(r.writes.join("\n")).toContain(
      '{"type":"AAAA","name":"*","content":"100::","proxied":true}',
    );
    expect(r.out).toContain("applied and read back: matches the expected set");
    expect(r.summary).toContain("applied and read back");
    clean(r);
  });
  it("apply fails when the read-back differs from what the API said it did", () => {
    for (const drop of ["dns", "setting", "route"]) {
      const r = setup().run("apply", "prod", { DROP: drop });
      expect(r.code, drop).toBe(1);
      expect(r.err, drop).toContain("after apply, still not as expected");
      expect(r.out, drop).not.toContain("applied and read back");
    }
  });
  it("refuses a foreign route our patterns match, before any write, in both modes", () => {
    const routes = JSON.parse(DONE[`routes-${APPZ}.json`] as string);
    for (const mode of ["plan", "apply"]) {
      const r = setup({
        [`routes-${APPZ}.json`]: JSON.stringify([
          ...routes,
          { pattern: "x.open-artifacts.app/*", script: "someone-else" },
        ]),
      }).run(mode);
      expect(r.code, mode).toBe(1);
      expect(r.err).toContain(
        "route x.open-artifacts.app/* is not ours but matches *.open-artifacts.app/*",
      );
      expect(r.writes, mode).toEqual([]);
    }
  });
  it("leaves alone a foreign route our patterns don't match", () => {
    const r = setup({
      ...DONE,
      [`routes-${APPZ}.json`]: JSON.stringify([
        ...JSON.parse(DONE[`routes-${APPZ}.json`] as string),
        { pattern: "open-artifacts.app/robots.txt", script: "someone-else" },
      ]),
    }).run("apply");
    expect(r.code, r.err).toBe(0);
    expect(r.writes).toEqual([]);
  });
  it("on wired zones both modes report ok and write nothing", () => {
    for (const mode of ["plan", "apply"]) {
      const r = setup(DONE).run(mode);
      expect(r.code, mode).toBe(0);
      expect(r.writes, mode).toEqual([]);
      expect(r.out).not.toMatch(/: (create|set|add)\b/);
    }
  });
  it("refuses a different * record or a route on another Worker, before writing either", () => {
    for (const [f, v] of [
      [
        `wild-${APPZ}.json`,
        '[{"type":"A","content":"192.0.2.1","proxied":true}]',
      ],
      [
        `routes-${PAGEZ}.json`,
        JSON.stringify([
          { pattern: "*.open-artifacts.page/*", script: "someone-else" },
        ]),
      ],
    ] as const) {
      for (const base of [DONE, {}]) {
        const r = setup({ ...base, [f]: v }).run("apply");
        expect(r.code, f).toBe(1);
        expect(r.writes, f).toEqual([]);
      }
    }
  });
  it("refuses until the target Workers exist, and on a bad env or mode", () => {
    const r = setup({}, ["oa-p-dispatch"]).run("apply");
    expect(r.code).toBe(1);
    expect(r.err).toContain("oa-p-auth-broker does not exist");
    expect(r.writes).toEqual([]);
    // The provisioning Worker too: its two routes need it.
    const np = setup({}, [
      "oa-p-dispatch",
      "oa-p-auth-broker",
      "oa-p-directory-broker",
    ]).run("plan");
    expect(np.code).toBe(1);
    expect(np.err).toContain("oa-p-provisioning does not exist");
    expect(setup().run("plan", "dev").code).toBe(2);
    expect(setup().run("destroy").code).toBe(2);
  });
  it("finds each zone on the hosted account only, refusing a same-named zone elsewhere", () => {
    const r = setup().run("plan", "prod", { ZONE_OWNER: "f".repeat(32) });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not found \(or not unique\)/);
    expect(r.writes).toEqual([]);
    clean(r);
  });

  it("staging uses the staging zones and oa-s Workers", () => {
    const r = setup({}, [
      "oa-s-dispatch",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-provisioning",
    ]).run("plan", "staging");
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "route auth.open-artifacts-staging.app/* -> oa-s-auth-broker: add",
    );
    expect(r.out).toContain(
      "route *.open-artifacts-staging.page/* -> oa-s-dispatch: add",
    );
    expect(r.out).toContain(
      "route admin.open-artifacts-staging.app/* -> oa-s-provisioning: add",
    );
    expect(r.out).toContain(
      "route api.open-artifacts-staging.app/* -> oa-s-provisioning: add",
    );
    expect(r.out).toContain(
      "route signup.open-artifacts-staging.app/* -> oa-s-provisioning: add",
    );
  });

  describe("billing's webhook route (staging and prod, state-based, #1568)", () => {
    const BASE = [
      "oa-s-dispatch",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-provisioning",
    ];
    const STG = [...BASE, "oa-s-billing"];
    const ROUTE = "billing.open-artifacts-staging.app/stripe/webhook";
    const billingLookups = (log: string[]) =>
      log.filter((l) => l.includes("/workers/scripts/oa-s-billing/settings"));

    it("oa-s-billing exists: plan and apply carry exactly one more route, an exact path to it", () => {
      const plan = setup({}, STG).run("plan", "staging");
      expect(plan.code, plan.err).toBe(0);
      expect(plan.out).toContain(`route ${ROUTE} -> oa-s-billing: add`);
      expect(plan.writes).toEqual([]);
      const apply = setup({}, STG).run("apply", "staging");
      expect(apply.code, apply.err).toBe(0);
      const routes = apply.writes.filter((w) => w.includes("/workers/routes "));
      expect(routes).toHaveLength(8);
      expect(routes.filter((w) => w.includes("billing"))).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${ROUTE}","script":"oa-s-billing"}`,
      ]);
      expect(
        apply.writes.filter((w) => w.includes("/dns_records ")),
      ).toHaveLength(2);
      expect(apply.out).toContain(
        "applied and read back: matches the expected set",
      );
    });

    it("oa-s-billing does not exist: the route is left out, the plan and summary say so, and the run does not refuse", () => {
      for (const mode of ["plan", "apply"]) {
        const r = setup({}, BASE).run(mode, "staging");
        expect(r.code, `${mode} ${r.err}`).toBe(0);
        const line =
          "oa-s-billing does not exist yet: its webhook route (billing.open-artifacts-staging.app/stripe/webhook) is left out";
        expect(r.out, mode).toContain(line);
        expect(r.summary, mode).toContain(line);
        expect(r.out).not.toContain("-> oa-s-billing");
        expect(
          r.writes.filter((w) => w.includes("billing")),
          mode,
        ).toEqual([]);
        if (mode === "apply")
          expect(
            r.writes.filter((w) => w.includes("/workers/routes ")),
          ).toHaveLength(7);
      }
    });

    it("a later run keeps the route: with the Worker up and the route live both modes write nothing, and it is not seen as foreign", () => {
      const wired = {
        ...DONE,
        [`routes-${APPZ}.json`]: JSON.stringify([
          ...JSON.parse(DONE[`routes-${APPZ}.json`] as string).map(
            (r: { pattern: string; script: string }) => ({
              pattern: r.pattern.replace(
                "open-artifacts.app",
                "open-artifacts-staging.app",
              ),
              script: r.script.replace("oa-p-", "oa-s-"),
            }),
          ),
          {
            pattern: "signup.open-artifacts-staging.app/*",
            script: "oa-s-provisioning",
          },
          { pattern: ROUTE, script: "oa-s-billing" },
        ]),
        [`routes-${PAGEZ}.json`]: JSON.stringify([
          {
            pattern: "*.open-artifacts-staging.page/*",
            script: "oa-s-dispatch",
          },
        ]),
      };
      for (const mode of ["plan", "apply"]) {
        const r = setup(wired, STG).run(mode, "staging");
        expect(r.code, `${mode} ${r.err}`).toBe(0);
        expect(r.out).toContain(`route ${ROUTE} -> oa-s-billing ok`);
        expect(
          r.writes.filter((w) => w.includes("/workers/routes ")),
          mode,
        ).toEqual([]);
      }
      // The Worker gone but its route still live: that route is a foreign one
      // our wildcard matches, so the run refuses rather than hiding it.
      const gone = setup(wired, BASE).run("plan", "staging");
      expect(gone.code).toBe(1);
      expect(gone.err).toContain(
        `route ${ROUTE} is not ours but matches *.open-artifacts-staging.app/*`,
      );
    });

    it("a lookup that fails is not 'does not exist': another API error, a network error or an unparsable answer fails the run, writing nothing", () => {
      for (const mode of ["plan", "apply"]) {
        for (const [why, file] of [
          ["api error", "fail-oa-s-billing"],
          ["network error", "neterr-oa-s-billing"],
        ] as const) {
          const r = setup({ [file]: "" }, BASE).run(mode, "staging");
          expect(r.code, `${mode} ${why}`).toBe(1);
          expect(r.err, why).toContain("look up oa-s-billing failed");
          expect(r.writes, why).toEqual([]);
          expect(r.out, why).not.toContain("left out");
        }
      }
    });

    it("prod looks like staging: oa-p-billing up adds exactly the webhook route to it; down leaves it out and says so", () => {
      const PROD_BASE = [
        "oa-p-dispatch",
        "oa-p-auth-broker",
        "oa-p-directory-broker",
        "oa-p-provisioning",
      ];
      const PROD_ROUTE = "billing.open-artifacts.app/stripe/webhook";
      const up = setup({}, [...PROD_BASE, "oa-p-billing"]).run("apply", "prod");
      expect(up.code, up.err).toBe(0);
      expect(up.out).toContain(`route ${PROD_ROUTE} -> oa-p-billing`);
      const routes = up.writes.filter((w) => w.includes("/workers/routes "));
      expect(routes).toHaveLength(7);
      expect(routes.filter((w) => w.includes("billing"))).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${PROD_ROUTE}","script":"oa-p-billing"}`,
      ]);
      const down = setup({}, PROD_BASE).run("apply", "prod");
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain(
        `oa-p-billing does not exist yet: its webhook route (${PROD_ROUTE}) is left out`,
      );
      expect(
        down.writes.filter((w) => w.includes("/workers/routes ")),
      ).toHaveLength(6);
    });

    it("a billing route that already points at another Worker is refused, in plan and apply", () => {
      for (const mode of ["plan", "apply"]) {
        const r = setup(
          {
            [`routes-${APPZ}.json`]: JSON.stringify([
              { pattern: ROUTE, script: "someone-else" },
            ]),
          },
          STG,
        ).run(mode, "staging");
        expect(r.code, mode).toBe(1);
        expect(r.err).toContain(
          `route ${ROUTE} points at someone-else, not oa-s-billing`,
        );
        expect(r.writes, mode).toEqual([]);
      }
    });

    it("a foreign route on the billing host is refused like any our patterns match, before any write", () => {
      for (const mode of ["plan", "apply"]) {
        const r = setup(
          {
            [`routes-${APPZ}.json`]: JSON.stringify([
              {
                pattern: "billing.open-artifacts-staging.app/stripe/*",
                script: "x",
              },
            ]),
          },
          STG,
        ).run(mode, "staging");
        expect(r.code, mode).toBe(1);
        expect(r.err).toContain(
          "route billing.open-artifacts-staging.app/stripe/* is not ours but matches *.open-artifacts-staging.app/*",
        );
        expect(r.writes, mode).toEqual([]);
      }
    });
  });

  describe("mcp-gateway route (staging state-based, prod gated by PROD_MCP_GATEWAY_DEPLOY=on, #867)", () => {
    const STG_BASE = [
      "oa-s-dispatch",
      "oa-s-auth-broker",
      "oa-s-directory-broker",
      "oa-s-provisioning",
      "oa-s-billing",
    ];
    const PROD_BASE = [
      "oa-p-dispatch",
      "oa-p-auth-broker",
      "oa-p-directory-broker",
      "oa-p-provisioning",
      "oa-p-billing",
    ];
    const STG_ROUTE = "mcp.open-artifacts-staging.app/*";
    const PROD_ROUTE = "mcp.open-artifacts.app/*";

    it("staging: adds mcp.<app>/* when oa-s-mcp-gateway exists and leaves it out when absent", () => {
      const up = setup({}, [...STG_BASE, "oa-s-mcp-gateway"]).run(
        "apply",
        "staging",
      );
      expect(up.code, up.err).toBe(0);
      expect(up.out).toContain(`route ${STG_ROUTE} -> oa-s-mcp-gateway: add`);
      const routes = up.writes.filter((w) => w.includes("/workers/routes "));
      expect(routes).toHaveLength(9);
      expect(routes.filter((w) => w.includes("mcp-gateway"))).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${STG_ROUTE}","script":"oa-s-mcp-gateway"}`,
      ]);

      const down = setup({}, STG_BASE).run("apply", "staging");
      expect(down.code, down.err).toBe(0);
      expect(down.out).toContain(
        `oa-s-mcp-gateway does not exist yet: its route (${STG_ROUTE}) is left out`,
      );
      expect(down.writes.filter((w) => w.includes("mcp-gateway"))).toEqual([]);
    });

    it("staging: lookup error for oa-s-mcp-gateway fails closed without writes", () => {
      for (const file of ["fail-oa-s-mcp-gateway", "neterr-oa-s-mcp-gateway"]) {
        const r = setup({ [file]: "" }, STG_BASE).run("apply", "staging");
        expect(r.code, file).toBe(1);
        expect(r.err, file).toContain("look up oa-s-mcp-gateway failed");
        expect(r.writes, file).toEqual([]);
      }
    });

    it("prod: omits mcp.<app>/* while PROD_MCP_GATEWAY_DEPLOY is off even if oa-p-mcp-gateway exists, and adds it when on", () => {
      for (const extra of [
        {},
        { PROD_MCP_GATEWAY_DEPLOY: "off" },
        { PROD_MCP_GATEWAY_DEPLOY: "" },
      ] as Record<string, string>[]) {
        const off = setup({}, [...PROD_BASE, "oa-p-mcp-gateway"]).run(
          "apply",
          "prod",
          extra,
        );
        expect(off.code, off.err).toBe(0);
        expect(off.out).not.toContain("mcp-gateway");
        expect(off.writes.filter((w) => w.includes("mcp-gateway"))).toEqual([]);
      }

      const on = setup({}, [...PROD_BASE, "oa-p-mcp-gateway"]).run(
        "apply",
        "prod",
        { PROD_MCP_GATEWAY_DEPLOY: "on" },
      );
      expect(on.code, on.err).toBe(0);
      expect(on.out).toContain(`route ${PROD_ROUTE} -> oa-p-mcp-gateway: add`);
      expect(on.writes.filter((w) => w.includes("mcp-gateway"))).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${PROD_ROUTE}","script":"oa-p-mcp-gateway"}`,
      ]);

      const onMissing = setup({}, PROD_BASE).run("apply", "prod", {
        PROD_MCP_GATEWAY_DEPLOY: "on",
      });
      expect(onMissing.code, onMissing.err).toBe(0);
      expect(onMissing.out).toContain(
        `oa-p-mcp-gateway does not exist yet: its route (${PROD_ROUTE}) is left out`,
      );
    });

    it("prod with mcp_gateway_deploy off and a leftover mcp.<app>/* route: refused naming the switch, nothing written", () => {
      const files = {
        ...DONE,
        [`routes-${APPZ}.json`]: JSON.stringify([
          ...JSON.parse(DONE[`routes-${APPZ}.json`] as string),
          { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
        ]),
      };
      for (const mode of ["plan", "apply"]) {
        const r = setup(files).run(mode, "prod", {
          PROD_MCP_GATEWAY_DEPLOY: "off",
        });
        expect(r.code, mode).toBe(1);
        expect(r.err).toContain("mcp_gateway_deploy is off");
        expect(r.err).toContain("remove the route by hand");
        expect(r.writes).toEqual([]);
      }
    });
  });

  describe("Cloudflare for SaaS fallback origin and */* route (CUSTOM_DOMAINS_DEPLOY=on, cloud #1090)", () => {
    it("omits fallback DNS, fallback_origin, and */* when CUSTOM_DOMAINS_DEPLOY is unset or off", () => {
      for (const extra of [
        {},
        { CUSTOM_DOMAINS_DEPLOY: "off" },
        { CUSTOM_DOMAINS_DEPLOY: "" },
      ] as Record<string, string>[]) {
        const r = setup().run("apply", "prod", extra);
        expect(r.code, r.err).toBe(0);
        expect(r.out).not.toContain("fallback");
        expect(r.out).not.toContain("*/*");
        expect(r.writes.filter((w) => w.includes("fallback_origin"))).toEqual(
          [],
        );
      }
    });

    it("plans, applies, and reads back fallback AAAA, fallback_origin, and */* -> oa-p-dispatch when CUSTOM_DOMAINS_DEPLOY=on", () => {
      const plan = setup().run("plan", "prod", { CUSTOM_DOMAINS_DEPLOY: "on" });
      expect(plan.code, plan.err).toBe(0);
      expect(plan.writes).toEqual([]);
      expect(plan.out).toContain(
        "open-artifacts.app: create AAAA fallback -> 100:: (proxied)",
      );
      expect(plan.out).toContain(
        "open-artifacts.app: set fallback_origin -> fallback.open-artifacts.app",
      );
      expect(plan.out).toContain("route */* -> oa-p-dispatch: add");

      const apply = setup().run("apply", "prod", {
        CUSTOM_DOMAINS_DEPLOY: "on",
      });
      expect(apply.code, apply.err).toBe(0);
      expect(apply.writes).toContain(
        `WRITE POST /zones/${APPZ}/dns_records {"type":"AAAA","name":"fallback","content":"100::","proxied":true}`,
      );
      expect(apply.writes).toContain(
        `WRITE PUT /zones/${APPZ}/custom_hostnames/fallback_origin {"origin":"fallback.open-artifacts.app"}`,
      );
      expect(apply.writes).toContain(
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"*/*","script":"oa-p-dispatch"}`,
      );
      expect(apply.out).toContain(
        "applied and read back: matches the expected set",
      );
      clean(apply);
    });

    it("treats Cloudflare error 1551 (Resource not found.) as unset fallback_origin, while still refusing unrelated errors", () => {
      const notFound1551 = {
        [`fallback-origin-err-${APPZ}.json`]:
          '{"success":false,"errors":[{"code":1551,"message":"Resource not found."}]}',
      };
      const plan = setup(notFound1551).run("plan", "prod", {
        CUSTOM_DOMAINS_DEPLOY: "on",
      });
      expect(plan.code, plan.err).toBe(0);
      expect(plan.writes).toEqual([]);
      expect(plan.out).toContain(
        "open-artifacts.app: set fallback_origin -> fallback.open-artifacts.app",
      );

      const apply = setup(notFound1551).run("apply", "prod", {
        CUSTOM_DOMAINS_DEPLOY: "on",
      });
      expect(apply.code, apply.err).toBe(0);
      expect(apply.writes).toContain(
        `WRITE PUT /zones/${APPZ}/custom_hostnames/fallback_origin {"origin":"fallback.open-artifacts.app"}`,
      );
      expect(apply.out).toContain(
        "applied and read back: matches the expected set",
      );
      clean(apply);

      for (const [code, message] of [
        [9109, "Invalid access token"],
        [1406, "Custom Hostnames not enabled for this zone"],
        [10000, "Authentication error"],
      ] as const) {
        const refused = setup({
          ...DONE,
          [`fallback-${APPZ}.json`]: WILD,
          [`fallback-origin-err-${APPZ}.json`]: JSON.stringify({
            success: false,
            errors: [{ code, message }],
          }),
        }).run("apply", "prod", { CUSTOM_DOMAINS_DEPLOY: "on" });
        expect(refused.code, `code ${code}`).toBe(1);
        expect(refused.err).toContain("read fallback_origin");
        expect(refused.err).toContain(String(code));
        expect(refused.writes).toEqual([]);
      }
    });

    it("staging: allows single 1436/1551 fallback_origin errors and refuses mixed or malformed error arrays before any write", () => {
      const STG_WORKERS = [
        "oa-s-dispatch",
        "oa-s-auth-broker",
        "oa-s-directory-broker",
        "oa-s-provisioning",
      ];
      const STG_BASE: Record<string, string> = {
        ...DONE,
        [`routes-${APPZ}.json`]: JSON.stringify([
          ...JSON.parse(DONE[`routes-${APPZ}.json`] as string).map(
            (r: { pattern: string; script: string }) => ({
              pattern: r.pattern.replace(
                "open-artifacts.app",
                "open-artifacts-staging.app",
              ),
              script: r.script.replace("oa-p-", "oa-s-"),
            }),
          ),
          {
            pattern: "signup.open-artifacts-staging.app/*",
            script: "oa-s-provisioning",
          },
        ]),
        [`routes-${PAGEZ}.json`]: JSON.stringify([
          {
            pattern: "*.open-artifacts-staging.page/*",
            script: "oa-s-dispatch",
          },
        ]),
      };

      for (const [label, payload] of [
        [
          "single 1436",
          {
            success: false,
            errors: [
              {
                code: 1436,
                message: "Custom Hostname Fallback Origin not found",
              },
            ],
          },
        ],
        [
          "single 1551",
          {
            success: false,
            errors: [{ code: 1551, message: "Resource not found." }],
          },
        ],
      ] as const) {
        const files = {
          ...STG_BASE,
          [`fallback-origin-err-${APPZ}.json`]: JSON.stringify(payload),
        };
        const plan = setup(files, STG_WORKERS).run("plan", "staging", {
          CUSTOM_DOMAINS_DEPLOY: "on",
        });
        expect(plan.code, `plan ${label}: ${plan.err}`).toBe(0);
        expect(plan.writes, `plan ${label}`).toEqual([]);
        expect(plan.out, `plan ${label}`).toContain(
          "open-artifacts-staging.app: set fallback_origin -> fallback.open-artifacts-staging.app",
        );

        const apply = setup(files, STG_WORKERS).run("apply", "staging", {
          CUSTOM_DOMAINS_DEPLOY: "on",
        });
        expect(apply.code, `apply ${label}: ${apply.err}`).toBe(0);
        expect(apply.writes, `apply ${label}`).toContain(
          `WRITE POST /zones/${APPZ}/dns_records {"type":"AAAA","name":"fallback","content":"100::","proxied":true}`,
        );
        expect(apply.writes, `apply ${label}`).toContain(
          `WRITE PUT /zones/${APPZ}/custom_hostnames/fallback_origin {"origin":"fallback.open-artifacts-staging.app"}`,
        );
        expect(apply.writes, `apply ${label}`).toContain(
          `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"*/*","script":"oa-s-dispatch"}`,
        );
        expect(apply.out, `apply ${label}`).toContain(
          "applied and read back: matches the expected set",
        );
        clean(apply);
      }

      const refusalCases: Array<[string, Record<string, unknown>]> = [
        [
          "mixed [1551, 9109]",
          {
            success: false,
            errors: [
              { code: 1551, message: "Resource not found." },
              { code: 9109, message: "Invalid access token" },
            ],
          },
        ],
        [
          "mixed [1406, 1551]",
          {
            success: false,
            errors: [
              { code: 1406, message: "Custom Hostnames not enabled" },
              { code: 1551, message: "Resource not found." },
            ],
          },
        ],
        [
          "mixed [1436, 10000]",
          {
            success: false,
            errors: [
              { code: 1436, message: "Not found" },
              { code: 10000, message: "Authentication error" },
            ],
          },
        ],
        ["empty errors []", { success: false, errors: [] }],
        [
          "scalar + null [1551, null]",
          { success: false, errors: [1551, null] },
        ],
        [
          "object + null [{code:1551}, null]",
          { success: false, errors: [{ code: 1551 }, null] },
        ],
        [
          "object + string [{code:1551}, 'x']",
          { success: false, errors: [{ code: 1551 }, "x"] },
        ],
        [
          "missing code [{code:1551}, {message:'missing code'}]",
          {
            success: false,
            errors: [{ code: 1551 }, { message: "missing code" }],
          },
        ],
        ["non-array errors: null", { success: false, errors: null }],
      ];

      for (const [label, payload] of refusalCases) {
        for (const mode of ["plan", "apply"] as const) {
          const refused = setup(
            {
              ...STG_BASE,
              [`fallback-origin-err-${APPZ}.json`]: JSON.stringify(payload),
            },
            STG_WORKERS,
          ).run(mode, "staging", { CUSTOM_DOMAINS_DEPLOY: "on" });
          expect(refused.code, `${mode} ${label}`).toBe(1);
          expect(refused.err, `${mode} ${label}`).toContain(
            "read fallback_origin on open-artifacts-staging.app failed",
          );
          expect(refused.writes, `${mode} ${label}`).toEqual([]);
          clean(refused);
        }
      }
    });

    it("refuses a different fallback DNS record or different fallback_origin before any write", () => {
      const badDns = setup({
        ...DONE,
        [`fallback-${APPZ}.json`]:
          '[{"type":"A","content":"192.0.2.1","proxied":true}]',
      }).run("apply", "prod", { CUSTOM_DOMAINS_DEPLOY: "on" });
      expect(badDns.code).toBe(1);
      expect(badDns.err).toContain("has a different fallback record");
      expect(badDns.writes).toEqual([]);

      const badOrigin = setup({
        ...DONE,
        [`fallback-${APPZ}.json`]: WILD,
        [`fallback-origin-${APPZ}.json`]: '{"origin":"other.example.com"}',
      }).run("apply", "prod", { CUSTOM_DOMAINS_DEPLOY: "on" });
      expect(badOrigin.code).toBe(1);
      expect(badOrigin.err).toContain("has a different fallback_origin");
      expect(badOrigin.writes).toEqual([]);
    });

    it("refuses a leftover */* route when CUSTOM_DOMAINS_DEPLOY is off", () => {
      const files = {
        ...DONE,
        [`routes-${APPZ}.json`]: JSON.stringify([
          ...JSON.parse(DONE[`routes-${APPZ}.json`] as string),
          { pattern: "*/*", script: "oa-p-dispatch" },
        ]),
      };
      for (const mode of ["plan", "apply"]) {
        const r = setup(files).run(mode, "prod", {
          CUSTOM_DOMAINS_DEPLOY: "off",
        });
        expect(r.code, mode).toBe(1);
        expect(r.err).toContain("custom_domains_deploy is off");
        expect(r.writes).toEqual([]);
      }
    });
  });

  describe("apply-mcp-gateway (bootstrap gateway-only route mode)", () => {
    const STG_ROUTE = "mcp.open-artifacts-staging.app/*";
    const PROD_ROUTE = "mcp.open-artifacts.app/*";

    it("staging: adds only mcp.<app>/* -> oa-s-mcp-gateway, reads back positively, and touches nothing else", () => {
      const r = setup(
        {
          [`setting-${PAGEZ}-min_tls_version.json`]: '"1.0"',
          [`setting-${APPZ}-min_tls_version.json`]: '"1.0"',
          [`wild-${APPZ}.json`]:
            '[{"type":"A","content":"192.0.2.1","proxied":false}]',
          [`routes-${APPZ}.json`]: JSON.stringify([
            {
              pattern: "x.open-artifacts-staging.app/*",
              script: "someone-else",
            },
          ]),
        },
        ["oa-s-mcp-gateway"],
      ).run("apply-mcp-gateway", "staging");
      expect(r.code, r.err).toBe(0);
      expect(r.writes).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${STG_ROUTE}","script":"oa-s-mcp-gateway"}`,
      ]);
      expect(r.calls.some((c) => c.includes(PAGEZ))).toBe(false);
      expect(r.calls.some((c) => c.includes(".page"))).toBe(false);
      expect(r.calls.some((c) => c.includes("/settings/"))).toBe(false);
      expect(r.calls.some((c) => c.includes("/dns_records"))).toBe(false);
      expect(r.calls.some((c) => c.includes("/custom_hostnames"))).toBe(false);
      expect(r.out).toContain(
        `applied and read back: route ${STG_ROUTE} -> oa-s-mcp-gateway ok`,
      );
      clean(r);
    });

    it("prod: requires PROD_MCP_GATEWAY_DEPLOY=on and fails closed with zero calls when off", () => {
      for (const extra of [
        {},
        { PROD_MCP_GATEWAY_DEPLOY: "off" },
        { PROD_MCP_GATEWAY_DEPLOY: "" },
        { PROD_MCP_GATEWAY_DEPLOY: "ON" },
      ] as Record<string, string>[]) {
        const r = setup({}, ["oa-p-mcp-gateway"]).run(
          "apply-mcp-gateway",
          "prod",
          extra,
        );
        expect(r.code).toBe(1);
        expect(r.err).toContain("mcp_gateway_deploy is off");
        expect(r.calls).toEqual([]);
        expect(r.writes).toEqual([]);
      }

      const on = setup(
        {
          [`setting-${PAGEZ}-min_tls_version.json`]: '"1.0"',
          [`setting-${APPZ}-min_tls_version.json`]: '"1.0"',
        },
        ["oa-p-mcp-gateway"],
      ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
      expect(on.code, on.err).toBe(0);
      expect(on.writes).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${PROD_ROUTE}","script":"oa-p-mcp-gateway"}`,
      ]);
      expect(on.calls.some((c) => c.includes(PAGEZ))).toBe(false);
      expect(on.calls.some((c) => c.includes(".page"))).toBe(false);
      expect(on.calls.some((c) => c.includes("/settings/"))).toBe(false);
      expect(on.calls.some((c) => c.includes("/dns_records"))).toBe(false);
      expect(on.out).toContain(
        `applied and read back: route ${PROD_ROUTE} -> oa-p-mcp-gateway ok`,
      );
      clean(on);
    });

    it("refuses 10007 (absent gateway Worker) and lookup errors with zero writes", () => {
      const absentProd = setup({}, []).run("apply-mcp-gateway", "prod", {
        PROD_MCP_GATEWAY_DEPLOY: "on",
      });
      expect(absentProd.code).toBe(1);
      expect(absentProd.err).toContain("oa-p-mcp-gateway does not exist");
      expect(absentProd.writes).toEqual([]);

      const absentStg = setup({}, []).run("apply-mcp-gateway", "staging");
      expect(absentStg.code).toBe(1);
      expect(absentStg.err).toContain("oa-s-mcp-gateway does not exist");
      expect(absentStg.writes).toEqual([]);

      for (const file of ["fail-oa-p-mcp-gateway", "neterr-oa-p-mcp-gateway"]) {
        const r = setup({ [file]: "" }, ["oa-p-mcp-gateway"]).run(
          "apply-mcp-gateway",
          "prod",
          { PROD_MCP_GATEWAY_DEPLOY: "on" },
        );
        expect(r.code, file).toBe(1);
        expect(r.writes, file).toEqual([]);
      }
    });

    it("existing exact route: performs zero writes and exits 0", () => {
      const r = setup(
        {
          [`setting-${PAGEZ}-min_tls_version.json`]: '"1.0"',
          [`routes-${APPZ}.json`]: JSON.stringify([
            { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
            { pattern: "x.open-artifacts.app/*", script: "someone-else" },
          ]),
        },
        ["oa-p-mcp-gateway"],
      ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
      expect(r.code, r.err).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.calls.some((c) => c.includes(PAGEZ))).toBe(false);
      expect(r.calls.some((c) => c.includes("/settings/"))).toBe(false);
      expect(r.calls.some((c) => c.includes("/dns_records"))).toBe(false);
      expect(r.out).toContain(`route ${PROD_ROUTE} -> oa-p-mcp-gateway ok`);
      clean(r);
    });

    it("refuses wrong script, null script, duplicate entries, and shadowing sub-routes with zero writes", () => {
      const cases = [
        [
          "wrong script",
          [{ pattern: PROD_ROUTE, script: "other-worker" }],
          `${PROD_ROUTE} -> other-worker`,
        ],
        [
          "null script",
          [{ pattern: PROD_ROUTE, script: null }],
          `${PROD_ROUTE} -> <none>`,
        ],
        [
          "duplicate canonical entries",
          [
            { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
            { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
          ],
          `route ${PROD_ROUTE} has 2 duplicate entries`,
        ],
        [
          "duplicate mixed entries",
          [
            { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
            { pattern: PROD_ROUTE, script: "other-worker" },
          ],
          `${PROD_ROUTE} -> other-worker`,
        ],
        [
          "shadowing sub-route",
          [{ pattern: "mcp.open-artifacts.app/v1", script: "evil-worker" }],
          "mcp.open-artifacts.app/v1 -> evil-worker",
        ],
        [
          "bare gateway host",
          [{ pattern: "mcp.open-artifacts.app", script: "oa-p-mcp-gateway" }],
          "mcp.open-artifacts.app -> oa-p-mcp-gateway",
        ],
      ] as const;

      for (const [label, routes, errSub] of cases) {
        const r = setup({ [`routes-${APPZ}.json`]: JSON.stringify(routes) }, [
          "oa-p-mcp-gateway",
        ]).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
        expect(r.code, label).toBe(1);
        expect(r.err, label).toContain(errSub);
        expect(r.writes, label).toEqual([]);
      }
    });

    it("refuses scheme-qualified and mixed-case gateway host routes on initial, repeat, and readback runs while preserving wildcard and unrelated HTTPS controls", () => {
      const conflicts = [
        {
          label: "https sub-route with script",
          route: {
            pattern: "https://mcp.open-artifacts.app/mcp",
            script: "old-worker",
          },
          expectedErr: "https://mcp.open-artifacts.app/mcp -> old-worker",
        },
        {
          label: "https oauth sub-route with null script",
          route: {
            pattern: "https://mcp.open-artifacts.app/oauth/*",
            script: null,
          },
          expectedErr: "https://mcp.open-artifacts.app/oauth/* -> <none>",
        },
        {
          label: "mixed-case host oauth sub-route with null script",
          route: {
            pattern: "MCP.open-artifacts.app/oauth/*",
            script: null,
          },
          expectedErr: "MCP.open-artifacts.app/oauth/* -> <none>",
        },
        {
          label: "https scheme-qualified catch-all even on gateway worker",
          route: {
            pattern: "https://mcp.open-artifacts.app/*",
            script: "oa-p-mcp-gateway",
          },
          expectedErr: "https://mcp.open-artifacts.app/* -> oa-p-mcp-gateway",
        },
        {
          label: "http scheme-qualified catch-all even on gateway worker",
          route: {
            pattern: "http://mcp.open-artifacts.app/*",
            script: "oa-p-mcp-gateway",
          },
          expectedErr: "http://mcp.open-artifacts.app/* -> oa-p-mcp-gateway",
        },
        {
          label: "mixed-case catch-all even on gateway worker",
          route: {
            pattern: "MCP.open-artifacts.app/*",
            script: "oa-p-mcp-gateway",
          },
          expectedErr: "MCP.open-artifacts.app/* -> oa-p-mcp-gateway",
        },
      ] as const;

      const controls = [
        { pattern: "*.open-artifacts.app/*", script: "oa-p-dispatch" },
        {
          pattern: "https://other.open-artifacts.app/mcp",
          script: "other-worker",
        },
      ];

      // Controls pass cleanly on initial run (writes only canonical route)
      // and repeat run (writes nothing).
      const ctrlInitial = setup(
        { [`routes-${APPZ}.json`]: JSON.stringify(controls) },
        ["oa-p-mcp-gateway"],
      ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
      expect(ctrlInitial.code, ctrlInitial.err).toBe(0);
      expect(ctrlInitial.writes).toEqual([
        `WRITE POST /zones/${APPZ}/workers/routes {"pattern":"${PROD_ROUTE}","script":"oa-p-mcp-gateway"}`,
      ]);
      expect(ctrlInitial.out).toContain(
        `applied and read back: route ${PROD_ROUTE} -> oa-p-mcp-gateway ok`,
      );

      const ctrlRepeat = setup(
        {
          [`routes-${APPZ}.json`]: JSON.stringify([
            ...controls,
            { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
          ]),
        },
        ["oa-p-mcp-gateway"],
      ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
      expect(ctrlRepeat.code, ctrlRepeat.err).toBe(0);
      expect(ctrlRepeat.writes).toEqual([]);
      expect(ctrlRepeat.out).toContain(
        `route ${PROD_ROUTE} -> oa-p-mcp-gateway ok`,
      );

      for (const { label, route, expectedErr } of conflicts) {
        // (a) Initial run: refuses with zero route writes.
        const initial = setup(
          { [`routes-${APPZ}.json`]: JSON.stringify([...controls, route]) },
          ["oa-p-mcp-gateway"],
        ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
        expect(initial.code, `initial ${label}`).toBe(1);
        expect(initial.err, `initial ${label}`).toContain(expectedErr);
        expect(initial.writes, `initial ${label}`).toEqual([]);

        // (b) Repeat run: canonical route already present alongside conflict -> refuses with zero writes.
        const repeat = setup(
          {
            [`routes-${APPZ}.json`]: JSON.stringify([
              ...controls,
              { pattern: PROD_ROUTE, script: "oa-p-mcp-gateway" },
              route,
            ]),
          },
          ["oa-p-mcp-gateway"],
        ).run("apply-mcp-gateway", "prod", { PROD_MCP_GATEWAY_DEPLOY: "on" });
        expect(repeat.code, `repeat ${label}`).toBe(1);
        expect(repeat.err, `repeat ${label}`).toContain(expectedErr);
        expect(repeat.writes, `repeat ${label}`).toEqual([]);

        // (c) Readback-only conflict: clean before POST, conflict appears on readback -> fails closed.
        const readback = setup(
          { [`routes-${APPZ}.json`]: JSON.stringify(controls) },
          ["oa-p-mcp-gateway"],
        ).run("apply-mcp-gateway", "prod", {
          PROD_MCP_GATEWAY_DEPLOY: "on",
          READBACK_INJECT_ROUTE: JSON.stringify(route),
        });
        expect(readback.code, `readback ${label}`).toBe(1);
        expect(readback.err, `readback ${label}`).toContain(
          "after apply-mcp-gateway",
        );
        expect(readback.err, `readback ${label}`).toContain(expectedErr);
        expect(readback.out, `readback ${label}`).not.toContain(
          "applied and read back",
        );
      }
    });

    it("fails closed when post-write readback misses the route or shows a wrong script", () => {
      const dropped = setup({}, ["oa-p-mcp-gateway"]).run(
        "apply-mcp-gateway",
        "prod",
        { PROD_MCP_GATEWAY_DEPLOY: "on", DROP: "route" },
      );
      expect(dropped.code).toBe(1);
      expect(dropped.err).toContain("readback failed (count=0");
      expect(dropped.out).not.toContain("applied and read back");

      const wrongScript = setup({}, ["oa-p-mcp-gateway"]).run(
        "apply-mcp-gateway",
        "prod",
        { PROD_MCP_GATEWAY_DEPLOY: "on", READBACK_SCRIPT: "other-worker" },
      );
      expect(wrongScript.code).toBe(1);
      expect(wrongScript.err).toContain(`${PROD_ROUTE} -> other-worker`);
      expect(wrongScript.out).not.toContain("applied and read back");
    });
  });
});
