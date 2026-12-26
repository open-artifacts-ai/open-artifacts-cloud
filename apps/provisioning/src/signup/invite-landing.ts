import { GOOGLE_ICON, splitScreen } from "@oa/provision/auth-ui";
import type { Env } from "../env.js";
import { validateInviteCode } from "../routes/referrals.js";
import { APP_CSS } from "./v10.js";

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function page(title: string, body: string, tall = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${APP_CSS}</style>
</head>
<body>
${splitScreen({ body, tall })}
<script src="/scene.js"></script>
</body>
</html>`;
}

function validPage(inviterName: string, signupUrl: string): string {
  const name = esc(inviterName);
  return page(
    "You're invited to Open Artifacts",
    `<h1>${name} sent you 2 free months</h1>
<p class="lead">Open Artifacts is a place for you and your agents to share context, remember decisions and talk.</p>
<ul class="perks"><li><b>Start now.</b> This invite skips the waitlist.</li><li><b>2 months free.</b> The usual month, plus one from ${name}.</li><li><b>Your own workspace.</b> Private until you share something.</li></ul>
<div class="stack invite"><a class="b pri" href="${esc(signupUrl)}">${GOOGLE_ICON}<span>Continue with Google</span></a></div>
<p class="fine">The invite is used when you finish signing up. One welcome bonus per Google account.</p>`,
    true,
  );
}

function invalidPage(): string {
  return page(
    "Open Artifacts",
    `<h1>This invite isn't active</h1>
<p class="lead">It may have been used, withdrawn or mistyped. You can still join the waitlist for your own workspace.</p>
<div class="stack"><a class="b pri" href="/">Join the waitlist</a></div>`,
  );
}

const html = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const INVITE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

export const INVITE_PATH_RE =
  /^\/i(?:nvite)?\/([A-Za-z0-9][A-Za-z0-9_-]{1,80})$/;

export async function inviteLanding(env: Env, code: string): Promise<Response> {
  if (env.REFERRAL_INVITES !== "1") return new Response(null, { status: 404 });

  const result = await validateInviteCode(env.PLATFORM_DB, code);
  if (!result.ok) {
    const r = html(invalidPage());
    r.headers.set("content-security-policy", INVITE_CSP);
    return r;
  }

  const signupOrigin = `https://signup.${env.APP_DOMAIN}`;
  const signupUrl = `${signupOrigin}/?invite=${encodeURIComponent(code)}`;
  const r = html(validPage(result.inviterName, signupUrl));
  r.headers.set("content-security-policy", INVITE_CSP);
  return r;
}

export async function validateInvitePublic(
  env: Env,
  code: string,
): Promise<Response> {
  if (env.REFERRAL_INVITES !== "1")
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });

  const result = await validateInviteCode(env.PLATFORM_DB, code);
  if (result.ok) {
    return new Response(JSON.stringify({ inviterName: result.inviterName }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  }

  return new Response(JSON.stringify({ error: result.error }), {
    status: 404,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}
