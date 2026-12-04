// cf_ok retries one transient failure (a network error, an HTTP 5xx or 429)
// and nothing else. curl is a stub that plays one line of $STATE/seq per call
// and, like curl with a write-out in its config, ends the body with "\n<code>".
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sandbox, script } from "./stubs.ts";

const TOK = "cfut_TOKEN_never_printed_0123456789";
const OKBODY = '{"success":true,"errors":[],"result":{"id":"x"}}';
const curl = `cat > /dev/null
n=$(( $(cat "$STATE/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/n"
step="$(sed -n "\${n}p" "$STATE/seq")"
case "$step" in
  NETERR) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
  5xx) printf '%s\\n%s' 'upstream down' 502 ;;
  429) printf '%s\\n%s' '{"success":false,"errors":[{"code":971}]}' 429 ;;
  4xx) printf '%s\\n%s' '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}' 403 ;;
  OK) printf '%s\\n%s' '${OKBODY}' 200 ;;
esac`;

const run = (seq: string[], env: Record<string, string> = {}) => {
  const sb = sandbox({ curl });
  writeFileSync(join(sb.dir, "seq"), `${seq.join("\n")}\n`);
  const r = sb.run(
    [
      "bash",
      "-c",
      `source ${script("hosted-cf.sh")}; v="$(cf_ok /x "the thing")" || exit 1; printf '%s' "$v"`,
    ],
    {
      env: {
        STATE: sb.dir,
        CLOUDFLARE_API_TOKEN: TOK,
        CF_RETRY_SLEEP: "0",
        ...env,
      },
    },
  );
  const calls = sb.log().filter((l) => l.startsWith("curl ")).length;
  expect([r.out, r.err, ...sb.log()].join("\n")).not.toContain(TOK);
  return { ...r, calls };
};

describe("hosted-cf.sh cf_ok retry", () => {
  it("a network error once, then an answer: passes after 2 calls", () => {
    const r = run(["NETERR", "OK"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(OKBODY);
    expect(r.calls).toBe(2);
    expect(r.err).toContain("the thing");
    expect(r.err).toContain("retry");
  });

  it("a 5xx once, then success: passes after 2 calls", () => {
    const r = run(["5xx", "OK"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(OKBODY);
    expect(r.calls).toBe(2);
  });

  it("a 429 once, then success: passes after 2 calls", () => {
    const r = run(["429", "OK"]);
    expect(r.code, r.err).toBe(0);
    expect(r.calls).toBe(2);
  });

  it("a real error answer (success false, 4xx) fails after 1 call", () => {
    const r = run(["4xx", "OK"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the thing failed");
    expect(r.err).toContain("Authentication error");
    expect(r.calls).toBe(1);
  });

  it("two network errors fail after 2 calls", () => {
    const r = run(["NETERR", "NETERR", "OK"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the thing failed: network error");
    expect(r.calls).toBe(2);
  });

  it("two 5xx answers fail after 2 calls", () => {
    const r = run(["5xx", "5xx", "OK"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the thing failed");
    expect(r.calls).toBe(2);
  });

  it("an opt-in lag code still exits 3 at once", () => {
    const sb = sandbox({
      curl: `cat > /dev/null; printf '%s\\n%s' '{"success":false,"errors":[{"code":7003}]}' 404`,
    });
    const r = sb.run(
      [
        "bash",
        "-c",
        `source ${script("hosted-cf.sh")}; cf_ok /x "the thing" 7003; echo "rc=$?"`,
      ],
      { env: { CLOUDFLARE_API_TOKEN: TOK, CF_RETRY_SLEEP: "0" } },
    );
    expect(r.code).toBe(3);
    expect(sb.log().filter((l) => l.startsWith("curl "))).toHaveLength(1);
  });

  it("a bad CF_RETRY_SLEEP is refused", () => {
    const r = run(["OK"], { CF_RETRY_SLEEP: "abc" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("CF_RETRY_SLEEP");
  });
});
