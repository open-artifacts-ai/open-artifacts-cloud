// The sign-in code email (cloud #849 Slice 3): a text-only message that names
// the app that asked and where the browser returns to, so a code nobody asked
// for reads as what it is. Sent through the WELCOME_EMAIL send_email binding.

/** Printable ASCII address, one @, a dotted domain: provisioning's ADDRESS_RE. */
export const ADDRESS_RE = /^[!#-+\-.-:=?A-~]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const SENDER_NAME = "Open Artifacts";
export const REPLY_TO = "hello@open-artifacts.com";
export const CODE_TTL_MINUTES = 10;
const EMAIL_TIMEOUT_MS = 10_000;

/**
 * Eight digits, uniform: random 32-bit words are rejected past the largest
 * multiple of 10^8 below 2^32, so no digit pattern is likelier than another.
 */
export function randomCode(): string {
  const limit = Math.floor(2 ** 32 / 1e8) * 1e8;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const n = buf[0] as number;
    if (n < limit) return String(n % 1e8).padStart(8, "0");
  }
}

/** A client-supplied name as one safe line: no controls, bidi marks or runs of spaces. */
export function oneLine(s: string | null, max: number): string {
  const t = (s ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...t].slice(0, max).join("");
}

export interface CodeEmail {
  from: { email: string; name: string };
  replyTo: string;
  to: string;
  subject: string;
  text: string;
}

export function signinCodeEmail(o: {
  from: string;
  to: string;
  code: string;
  clientName: string | null;
  redirectHost: string | null;
}): CodeEmail {
  const client = oneLine(o.clientName, 60) || "An app";
  const host = oneLine(o.redirectHost, 100);
  const text = [
    `Your Open Artifacts sign-in code is ${o.code}`,
    "",
    `${client} asked to connect to your Open Artifacts workspaces${host ? ` and will return you to ${host}` : ""}.`,
    `This code expires in ${CODE_TTL_MINUTES} minutes.`,
    "",
    "Never share this code; Open Artifacts will never ask for it.",
    "If you did not ask for this, you can ignore this email.",
  ].join("\n");
  return {
    from: { email: o.from, name: SENDER_NAME },
    replyTo: REPLY_TO,
    to: o.to,
    subject: "Your Open Artifacts sign-in code",
    text,
  };
}

/** Sends the code; never throws. True when the binding accepted it. */
export async function sendSigninCode(
  env: { WELCOME_EMAIL?: SendEmail; WELCOME_FROM?: string },
  msg: Omit<Parameters<typeof signinCodeEmail>[0], "from">,
): Promise<boolean> {
  if (!env.WELCOME_EMAIL || !env.WELCOME_FROM) return false;
  if (!ADDRESS_RE.test(msg.to)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      env.WELCOME_EMAIL.send(
        signinCodeEmail({ ...msg, from: env.WELCOME_FROM }),
      ),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("timeout")), EMAIL_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    // A fixed category only: the address and the code never reach a log.
    console.warn("sign-in email: send failed");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
