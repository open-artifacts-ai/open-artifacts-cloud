import { fontResponse } from "@oa/provision/auth-fonts";
import {
  APPLE_ICON,
  CHECK_ICON,
  FOOT,
  GITHUB_ICON,
  GO_ICON,
  GOOGLE_ICON,
  INFO_ICON,
  MICROSOFT_ICON,
  SCENE_SCRIPT,
  splitScreen,
  WORDMARK,
} from "@oa/provision/auth-ui";
import { INSTALL_ID_RE } from "@oa/provisioning-contract";
import { configuredSignupProviders } from "../auth/signup-providers.js";
import type { Env } from "../env.js";
import {
  paidMultiWorkspaceEnabled,
  stagingMultiWorkspaceEnabled,
} from "../facts.js";
import type { Principal } from "../principal.js";
import { CLIENT_JS } from "./client.js";
import { CONTACT_HTML, CONTACT_JS } from "./contact-page.js";
import {
  EMAIL_MARK_DARK_PATH,
  EMAIL_MARK_DARK_PNG,
  EMAIL_MARK_LIGHT_PATH,
  EMAIL_MARK_LIGHT_PNG,
} from "./email-header.js";
import { gateOf } from "./gate.js";
import { CSS as CONTACT_CSS } from "./style.js";
import { APP_CSS } from "./v10.js";

export {
  newPaidIntentId,
  PAID_CHECKOUT_PATH,
  PAID_INTENT_PATH_RE,
  paidCheckoutRoute,
  paidIntentStatusRoute,
} from "./paid-routes.js";

// The sign-up page's own responses on signup.<app>: the static document, its
// two assets, the public config and the signed-in user's sign-up status. The
// contract routes it also calls (R1 me, R18 slug check, R4 create) go through
// the normal route table (SIGNUP_ROUTES). Everything is served from this
// Worker's code: the admin SPA bundle is never read on this host.

/** The sign-up host's CSP (4.5 adds Turnstile; nothing else leaves 'self'). */
export const SIGNUP_CSP = [
  "default-src 'none'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

// The split shell is in the document, so only the form in the entry tile
// changes between steps and the picture does not restart. A template holds the
// quiet shell for the multi-workspace chooser (#5958) so only one <main> and
// one footer exist in the live DOM at a time without disturbing the split
// shell's animation clock. The templates are the icons the page script clones
// (it never writes markup).
const SPLIT_HTML = splitScreen({
  bodyId: "app",
  body: '<noscript><div class="ns"><h1>Sign up or log in</h1><p class="lead">This page needs JavaScript to log you in and create your workspace.</p></div></noscript>',
});
const QUIET_HTML = `<div class="tiles quiet" id="quiet-shell"><div class="tile q"><header class="qh">${WORDMARK}</header><main class="body" id="quiet-app"></main>${FOOT}</div></div>`;
const PLUS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
const CHEV_R_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
const CHEV_L_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
const ARROW_R_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sign up or log in</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/app.css">
</head>
<body>
${SPLIT_HTML.replace('<div class="tiles">', '<div class="tiles" id="split-shell">')}
<template id="t-quiet">${QUIET_HTML}</template>
<template id="i-google">${GOOGLE_ICON}</template>
<template id="i-microsoft">${MICROSOFT_ICON}</template>
<template id="i-github">${GITHUB_ICON}</template>
<template id="i-apple">${APPLE_ICON}</template>
<template id="i-go">${GO_ICON}</template>
<template id="i-info">${INFO_ICON}</template>
<template id="i-check">${CHECK_ICON}</template>
<template id="i-plus">${PLUS_ICON}</template>
<template id="i-chev-r">${CHEV_R_ICON}</template>
<template id="i-chev-l">${CHEV_L_ICON}</template>
<template id="i-arrow-r">${ARROW_R_ICON}</template>
<script src="/scene.js"></script>
<script src="/app.js"></script>
</body>
</html>
`;

// The product favicon (same file as apps/admin/public/favicon.svg), light and dark.
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" role="img" aria-label="Open Artifacts">
  <title>Open Artifacts</title>
  <style>.f{fill:#15181C}.a{fill:#2350D0}@media (prefers-color-scheme: dark){.f{fill:#E9EBEE}.a{fill:#7F9CFF}}</style>
  <path class="f" d="M10 0H2.5A2.5 2.5 0 0 0 0 2.5V10l3 3V3h10zM6 16h7.5a2.5 2.5 0 0 0 2.5-2.5V6l-3-3v10H3z"/>
  <path class="a" d="M10 0h3.5A2.5 2.5 0 0 1 16 2.5V6zM0 10v3.5A2.5 2.5 0 0 0 2.5 16H6zM6 5h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>
</svg>
`;

const json = (body: unknown, status: number, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const asset = (body: string, type: string, cache: string) =>
  new Response(body, {
    headers: {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": cache,
    },
  });

const binaryAsset = (
  body: Uint8Array<ArrayBuffer>,
  type: string,
  cache: string,
) =>
  new Response(body, {
    headers: {
      "content-type": type,
      "cache-control": cache,
    },
  });

/** The static document and assets, or null for any other path. */
export function signupStatic(req: Request, path: string): Response | null {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  if (path === "/app.css")
    return asset(APP_CSS, "text/css", "public, max-age=300");
  // The contact page keeps its own sheet: it is not part of the v10 auth design.
  if (path === "/contact.css")
    return asset(CONTACT_CSS, "text/css", "public, max-age=300");
  if (path === "/scene.js")
    return asset(SCENE_SCRIPT, "text/javascript", "public, max-age=300");
  const font = fontResponse(path);
  if (font) return font;
  if (path === "/app.js")
    return asset(CLIENT_JS, "text/javascript", "public, max-age=300");
  if (path === "/favicon.svg")
    return asset(FAVICON, "image/svg+xml", "public, max-age=86400");
  if (path === EMAIL_MARK_LIGHT_PATH)
    return binaryAsset(
      EMAIL_MARK_LIGHT_PNG,
      "image/png",
      "public, max-age=86400",
    );
  if (path === EMAIL_MARK_DARK_PATH)
    return binaryAsset(
      EMAIL_MARK_DARK_PNG,
      "image/png",
      "public, max-age=86400",
    );
  if (path === "/contact") return asset(CONTACT_HTML, "text/html", "no-store");
  if (path === "/contact.js")
    return asset(CONTACT_JS, "text/javascript", "public, max-age=300");
  if (path === "/") return asset(HTML, "text/html", "no-store");
  return null;
}

function isPinnedSignupEnabled(env: Env): boolean {
  return (
    stagingMultiWorkspaceEnabled(env) && env.SIGNUP_WORKSPACE_CHOOSER === "1"
  );
}

async function isPaidMultiWorkspaceConfigEnabled(env: Env): Promise<boolean> {
  return (
    env.SIGNUP_WORKSPACE_CHOOSER === "1" &&
    (await paidMultiWorkspaceEnabled(env))
  );
}

/** `open` is false while SIGNUPS_ENABLED is "false"; "test-users" and "invite" show the form. */
export async function signupConfig(env: Env): Promise<Response> {
  const paidMultiWorkspace = await isPaidMultiWorkspaceConfigEnabled(env);
  return json(
    {
      open: env.SIGNUPS_ENABLED !== "false",
      appDomain: env.APP_DOMAIN,
      turnstileSiteKey: env.TURNSTILE_SITEKEY ?? null,
      // Billing is configured only where the BILLING binding exists (staging).
      billing: !!env.BILLING,
      docsUrl: "https://docs.open-artifacts.com",
      githubUrl: "https://github.com/open-artifacts-ai/open-artifacts",
      referralInvites: env.REFERRAL_INVITES === "1",
      providers: configuredSignupProviders(env),
      workspaceChooser: env.SIGNUP_WORKSPACE_CHOOSER === "1",
      ...(isPinnedSignupEnabled(env) ? { pinnedSignup: true } : {}),
      ...(paidMultiWorkspace ? { paidMultiWorkspace: true } : {}),
    },
    200,
    { "cache-control": "no-store" },
  );
}

type Row = { status: string; slug: string; install_id?: string | null };
const STAGES = new Set([
  "pending",
  "queued",
  "waiting_cap",
  "creating",
  "ready",
  "failed",
]);

/**
 * The caller's self-serve sign-up status: newest by default, or scoped to
 * `requestedInstallId` when staging multi-workspace + chooser are both enabled
 * so polling an accepted create never substitutes another workspace. Outside
 * enabled staging (including all of production), `requestedInstallId` is
 * ignored and `installId` is omitted to preserve existing latest-signup
 * behavior verbatim. `stage` is the signups.status (`pending` shows as queued).
 * A failed one frees the address; the page shows it so the person is told, and
 * a new sign-up replaces it. A sign-up whose claim is freed, or whose
 * ready/creating install is deleting or deleted (a purge leaves the row as it
 * was), is not live: the page gets `none` and shows the form.
 */
export async function signupStatus(
  env: Env,
  p: Principal,
  requestedInstallId?: string | null,
): Promise<Response> {
  const h = { "cache-control": "no-store" };
  const pinnedSignupEnabled = isPinnedSignupEnabled(env);
  let row: Row | null;
  if (!pinnedSignupEnabled) {
    row = await env.PLATFORM_DB.prepare(
      `SELECT s.status AS status, s.slug AS slug FROM signups s
       LEFT JOIN signup_accounts a ON a.signup_id = s.signup_id
       LEFT JOIN installs i ON i.id = s.install_id
       WHERE s.signup_id = (SELECT signup_id FROM signups
         WHERE source = 'self-serve' AND owner_sub = ?1
         ORDER BY created_at DESC, signup_id DESC LIMIT 1)
       AND (s.status = 'failed' OR (
         (a.signup_id IS NULL OR a.freed_at IS NULL)
         AND (s.status NOT IN ('ready', 'creating')
           OR i.id IS NULL OR i.state NOT IN ('deleting', 'deleted'))))`,
    )
      .bind(p.sub ?? "")
      .first<Row>();
  } else {
    if (
      requestedInstallId !== undefined &&
      requestedInstallId !== null &&
      !INSTALL_ID_RE.test(requestedInstallId)
    ) {
      return json({ error: "bad_request" }, 400, h);
    }
    row = requestedInstallId
      ? await env.PLATFORM_DB.prepare(
          `SELECT s.status AS status, s.slug AS slug,
                  COALESCE(s.install_id, j.install_id) AS install_id
           FROM signups s
           LEFT JOIN jobs j ON j.id = s.job_id
           LEFT JOIN signup_accounts a ON a.signup_id = s.signup_id
           LEFT JOIN installs i ON i.id = COALESCE(s.install_id, j.install_id)
           WHERE s.signup_id = (
             SELECT s2.signup_id FROM signups s2
             LEFT JOIN jobs j2 ON j2.id = s2.job_id
             WHERE s2.source = 'self-serve'
               AND s2.owner_sub = ?1
               AND COALESCE(s2.install_id, j2.install_id) = ?2
             ORDER BY s2.created_at DESC, s2.signup_id DESC
             LIMIT 1
           )
           AND (s.status = 'failed' OR (
             (a.signup_id IS NULL OR a.freed_at IS NULL)
             AND (s.status NOT IN ('ready', 'creating')
               OR i.id IS NULL OR i.state NOT IN ('deleting', 'deleted'))))`,
        )
          .bind(p.sub ?? "", requestedInstallId)
          .first<Row>()
      : await env.PLATFORM_DB.prepare(
          `SELECT s.status AS status, s.slug AS slug,
                  COALESCE(s.install_id, j.install_id) AS install_id
           FROM signups s
           LEFT JOIN jobs j ON j.id = s.job_id
           LEFT JOIN signup_accounts a ON a.signup_id = s.signup_id
           LEFT JOIN installs i ON i.id = COALESCE(s.install_id, j.install_id)
           WHERE s.signup_id = (
             SELECT signup_id FROM signups
             WHERE source = 'self-serve' AND owner_sub = ?1
             ORDER BY created_at DESC, signup_id DESC
             LIMIT 1
           )
           AND (s.status = 'failed' OR (
             (a.signup_id IS NULL OR a.freed_at IS NULL)
             AND (s.status NOT IN ('ready', 'creating')
               OR i.id IS NULL OR i.state NOT IN ('deleting', 'deleted'))))`,
        )
          .bind(p.sub ?? "")
          .first<Row>();
  }
  // `gate` (#2096): allowed | waitlist | waitlisted, absent while closed.
  const gate = await gateOf(env, p);
  const g = gate === undefined ? {} : { gate };
  if (!row || !STAGES.has(row.status))
    return json({ stage: "none", ...g }, 200, h);
  return json(
    {
      ...g,
      stage: row.status === "pending" ? "queued" : row.status,
      slug: row.slug,
      host: `${row.slug}.${env.APP_DOMAIN}`,
      ...(pinnedSignupEnabled && row.install_id
        ? { installId: row.install_id }
        : {}),
    },
    200,
    h,
  );
}
