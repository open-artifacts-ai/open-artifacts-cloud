import type { Env } from "../env.js";
import { validateInviteCode } from "../routes/referrals.js";
import { CSS } from "./style.js";

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function validPage(
  inviterName: string,
  code: string,
  signupUrl: string,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>You're invited to Open Artifacts</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${CSS}
.invite-stage{flex:1;display:flex;align-items:center;justify-content:center;padding:24px 16px;min-height:100vh}
.invite-card{width:100%;max-width:460px;border-radius:12px;border:1px solid var(--border);background:var(--surface);padding:24px;box-shadow:var(--shadow);display:grid;gap:14px}
.invite-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:999px;font:600 11.5px/1.2 Geist,ui-sans-serif,system-ui,sans-serif;border:1px solid color-mix(in srgb,var(--accent) 45%,var(--border));background:var(--accent-soft);color:var(--accent-fg);white-space:nowrap}
.invite-heading{margin:0 0 6px;font-size:20px;font-weight:700;letter-spacing:-.02em;line-height:1.25}
.invite-desc{margin:0;font-size:13px;color:var(--text2)}
.perk-list{display:grid;gap:8px;padding:11px 12px;border-radius:8px;background:var(--sunken);border:1px solid var(--divider);font-size:12.5px;color:var(--text2)}
.perk-list strong{color:var(--text)}
.perk-list code{white-space:nowrap}
.google-btn{width:100%;height:38px;border-radius:8px;border:1px solid var(--border);background:var(--btn);color:var(--btn-text);font:600 13px/1 Geist,ui-sans-serif,system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;text-decoration:none}
.invite-fine{font-size:11.5px;color:var(--muted);text-align:center}
.invite-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.invite-brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:13.5px}
.invite-mark{width:18px;height:18px;border-radius:5px;background:var(--accent);color:var(--accent-text);font:700 10px/18px Geist,ui-monospace,monospace;text-align:center;display:grid;place-items:center}
@media(max-width:520px){.invite-card{padding:18px}.invite-heading{font-size:17px}}
</style>
</head>
<body>
<div class="invite-stage">
<div class="invite-card">
  <div class="invite-top">
    <span class="invite-brand"><span class="invite-mark">OA</span> Open Artifacts</span>
    <span class="invite-pill">Invited by ${esc(inviterName)}</span>
  </div>
  <div>
    <h1 class="invite-heading">Skip the waitlist and start with 2 free months</h1>
    <p class="invite-desc">${esc(inviterName)} shared an invite to create your own Open Artifacts workspace. Publish pages, docs, slides, and designs directly from your AI agents.</p>
  </div>
  <div class="perk-list">
    <div><strong>1. Instant access:</strong> Bypass the beta waitlist with code <code>${esc(code)}</code>.</div>
    <div><strong>2. 2 months free to start:</strong> Your standard free month plus 1 extra month from ${esc(inviterName)}.</div>
    <div><strong>3. Your own instance:</strong> Private by default at your own workspace URL.</div>
  </div>
  <a href="${esc(signupUrl)}" class="google-btn">Continue with Google</a>
  <div class="invite-fine">Invite code is claimed when you finish sign-up &middot; One welcome bonus per Google account</div>
</div>
</div>
</body>
</html>`;
}

function invalidPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Open Artifacts</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${CSS}
.invite-stage{flex:1;display:flex;align-items:center;justify-content:center;padding:24px 16px;min-height:100vh}
.invite-card{width:100%;max-width:460px;border-radius:12px;border:1px solid var(--border);background:var(--surface);padding:24px;box-shadow:var(--shadow);display:grid;gap:14px}
.invite-heading{margin:0 0 6px;font-size:20px;font-weight:700;letter-spacing:-.02em;line-height:1.25}
.invite-desc{margin:0;font-size:13px;color:var(--text2);line-height:1.55}
.invite-brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:13.5px}
.invite-mark{width:18px;height:18px;border-radius:5px;background:var(--accent);color:var(--accent-text);font:700 10px/18px Geist,ui-monospace,monospace;text-align:center;display:grid;place-items:center}
@media(max-width:520px){.invite-card{padding:18px}.invite-heading{font-size:17px}}
</style>
</head>
<body>
<div class="invite-stage">
<div class="invite-card">
  <span class="invite-brand"><span class="invite-mark">OA</span> Open Artifacts</span>
  <div>
    <h1 class="invite-heading">This invite link isn't active</h1>
    <p class="invite-desc">The invite code may have already been used, revoked, or isn't valid. You can still join the regular waitlist to get your own Open Artifacts workspace.</p>
  </div>
  <a href="/" class="btn pri" style="width:100%;min-height:38px;text-decoration:none;display:flex;align-items:center;justify-content:center">Join the waitlist</a>
</div>
</div>
</body>
</html>`;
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
  const r = html(validPage(result.inviterName, code, signupUrl));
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
