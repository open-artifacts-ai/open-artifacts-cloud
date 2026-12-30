// The gateway's /oauth/authorize screens (cloud #849), in the look of the v10
// design of record (hq dq3Yp4PywsnN2wrB v5, approved "restyle what exists
// first"): choosing and stopping use the quiet shell, signing in and the email
// code use the split shell. The tokens, shells, marks and picture are
// @oa/provision/auth-ui's; only the gateway's own parts are styled here. The
// custom-domain screen, the single-workspace screen, the client's redirect
// line and the gateway host are not drawn in the mock and are built from the
// same parts.
//
// Server-rendered, no framework: every dynamic value goes through esc(). Each
// page carries at most one script, allowed by its hash; the forms work without it.

import { FONT_CSS } from "@oa/provision/auth-fonts";
import {
  BASE_CSS,
  bigMark,
  CHECK_ICON,
  CLAUDE_ICON,
  GOOGLE_ICON,
  INFO_ICON,
  MARK_FRAME,
  quietScreen,
  SCENE_SCRIPT,
  SPLIT_CSS,
  splitScreen,
} from "@oa/provision/auth-ui";

/** Escapes text for an HTML text node or a double- or single-quoted attribute. */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// --- The gateway's own styles ------------------------------------------------

const GATEWAY_CSS = `
.gw{font:400 12.5px var(--mono);color:var(--t3);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.consent-card{display:block;margin:0}
.consent-card h1+.lead{margin-top:14px}
.mono,code{font-family:var(--mono)}
.client-sub{margin-top:10px;font-size:13px;color:var(--t3);overflow-wrap:anywhere}
.pair .ic2 b{font-weight:500;color:var(--t1)}
.pair .dash{width:18px}
.ws-list{margin-top:24px;display:grid;gap:8px}
.ws-row{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:14px;min-height:68px;padding:12px 18px 12px 14px;border-radius:16px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);min-width:0}
.ws-row.single{grid-template-columns:1fr auto;margin-top:24px}
.ws-row.is-unavailable{background:color-mix(in srgb,var(--surface) 58%,var(--matte));box-shadow:inset 0 0 0 1px var(--line);grid-template-columns:auto 1fr auto;align-items:start;padding-top:13px;padding-bottom:13px}
.ws-row.single.is-unavailable{grid-template-columns:1fr auto;margin-top:24px}
.ws-check{width:20px;height:20px;margin:0 0 0 4px;accent-color:var(--accent);cursor:pointer}
.ws-unavail-icon{width:22px;height:22px;margin:2px 0 0 3px;border-radius:6px;display:grid;place-items:center;background:var(--matte-2);color:var(--t3)}
.ws-unavail-icon svg{width:13px;height:13px}
.ws-info{min-width:0}
.ws-name{font-weight:500;line-height:1.3;overflow-wrap:anywhere}
.ws-row.is-unavailable .ws-name{color:var(--t2)}
.ws-host{font:400 12.5px/1.45 var(--mono);color:var(--t3);overflow-wrap:anywhere}
.def-btn{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--t2);min-height:44px;cursor:pointer;white-space:nowrap}
.def-btn:has(.def-radio:disabled){visibility:hidden}
.def-radio{width:16px;height:16px;margin:0;accent-color:var(--accent)}
.pill-ok{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--t2);white-space:nowrap}
.pill-ok svg{width:16px;height:16px;color:var(--ok)}
.pill-unavail{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;padding:2px 8px;border-radius:999px;white-space:nowrap;background:var(--warn-soft);color:var(--warn)}
.pill-unavail.bad{background:var(--bad-soft);color:var(--bad)}
.pill-unavail.neutral{background:var(--matte-2);color:var(--t2)}
.ws-reason{grid-column:2 / -1;min-width:0;margin-top:6px;padding-top:8px;border-top:1px dashed var(--line);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;font-size:13px;line-height:1.4;color:var(--t2)}
.ws-row.single.is-unavailable .ws-reason{grid-column:1 / -1}
.ws-reason-text{display:flex;align-items:flex-start;gap:6px;flex:1 1 200px;min-width:0;overflow-wrap:anywhere}
.ws-reason-text svg{width:14px;height:14px;margin-top:2.5px;color:var(--t3);flex:none}
.ws-cta-link{display:inline;max-width:100%;min-width:0;font-size:12.5px;font-weight:500;line-height:1.4;color:var(--accent);text-decoration:underline;text-underline-offset:3px;white-space:normal;overflow-wrap:anywhere;flex:0 1 auto;background:none;border:0;padding:0;cursor:pointer;text-align:left}
.ws-cta-link:hover{opacity:.82}
.ws-hint{margin-top:8px;font-size:14px;line-height:1.45;color:var(--t3)}
.ws-err{margin-top:8px;font-size:14px;line-height:1.45;color:var(--bad);overflow-wrap:anywhere}
.ws-err[hidden]{display:none}
.stop .ws-err{margin-top:14px;font-size:16px;color:var(--t2)}
.perm-list{margin-top:20px;font-size:14px;color:var(--t2);display:grid;gap:7px}
.perm-list li{display:grid;grid-template-columns:18px 1fr;gap:9px}
.perm-list svg{width:16px;height:16px;color:var(--accent);margin-top:2.5px}
.custom-disclosure{margin-top:20px}
.custom-toggle{font-size:14px;font-weight:500;color:var(--accent);cursor:pointer;min-height:32px;width:fit-content}
.custom-box{display:grid;gap:8px;margin-top:8px}
.custom-label,.field-label{font-size:14px;font-weight:500}
.custom-input-row{display:flex;gap:8px;flex-wrap:wrap}
.custom-input-row .inp{flex:1 1 200px;width:auto}
.custom-input-row .b{width:auto}
.custom-box .ws-hint,.custom-box .ws-err{margin-top:0}
.inp{width:100%;min-width:0;min-height:48px;border:0;border-radius:14px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--field);padding:0 16px;font-size:16px;color:var(--t1);outline:0}
.inp:focus{box-shadow:inset 0 0 0 2px var(--accent)}
.inp.err{box-shadow:inset 0 0 0 2px var(--bad)}
.inp.code{min-height:64px;font:400 28px/1 var(--mono);letter-spacing:.14em;text-align:center}
.inp::placeholder{color:var(--t3)}
.inp.code::placeholder{opacity:.45}
.field-form{display:grid;gap:8px;margin-top:24px}
.entry .stack+.field-form{margin-top:0}
.field-form>.stack{margin-top:20px}
.field-form>.hp{margin-top:0}
.actions{margin-top:22px;display:grid;gap:8px;grid-auto-flow:column;grid-auto-columns:1fr}
.actions.two{grid-template-columns:1fr 2fr;grid-auto-flow:row}
.stack-btns{display:grid;gap:8px;margin-top:22px}
.row-actions{margin-top:20px;display:flex;flex-wrap:wrap;gap:8px 20px;font-size:14px}
.row-actions .linklike,.who .linklike,.foot-note-row .linklike{font-size:14px;color:var(--accent);font-weight:500;text-decoration:underline;text-underline-offset:3px}
.foot-note-row{margin-top:14px;font-size:13.5px;color:var(--t3);line-height:1.45}
.foot-note-row a,.foot-note-row .linklike{font-size:inherit;color:var(--accent);font-weight:500;text-decoration:underline;text-underline-offset:3px}
.sec-note,.foot-line{margin-top:20px;font-size:14px;line-height:1.5;color:var(--t3);text-wrap:pretty}
.who{align-items:center;gap:2px 12px}
.busy-lbl{display:none}
.consent-card[aria-busy="true"] .b,.consent-card[aria-busy="true"] .inp{opacity:.5;pointer-events:none}
.consent-card[data-busy="approve"] [data-idle-lbl]{display:none}
.consent-card[data-busy="approve"] .busy-lbl{display:inline}
#restart-form,#email-code-form{display:none}
@media (max-width:900px){.ws-row{padding-right:14px;gap:12px}.ws-row:has(.def-btn){grid-template-columns:auto 1fr}.def-btn{grid-column:2;min-height:32px}}
@media (max-width:720px){.quiet .gw{display:none}}
@media (max-width:560px){.ws-row{padding:12px 13px;gap:10px}.ws-row.is-unavailable{grid-template-columns:auto 1fr}.ws-row.single.is-unavailable{grid-template-columns:1fr}.ws-row.is-unavailable .pill-unavail{grid-column:2;width:fit-content;margin-top:2px}.ws-row.single.is-unavailable .pill-unavail{grid-column:1}}
`;

const check = CHECK_ICON;
const LOCK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const REASON_INFO_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
const WARN_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>';

// The three permissions, one line each. Public links are still named.
const PERMS_HTML =
  '<ul class="perm-list">' +
  `<li>${check}<span>Publish and read artifacts as you</span></li>` +
  `<li>${check}<span>Read and change live data in your pages</span></li>` +
  `<li>${check}<span>Delete and share artifacts as you, including public links</span></li>` +
  "</ul>";

// --- The Submitting state's script --------------------------------------------

/**
 * Marks the form busy on submit (and refuses a second submit), so the
 * Connecting state shows while the gateway verifies the workspace. Resets on
 * a back-forward cache restore. Allowed by its hash only.
 */
export const BUSY_SCRIPT =
  '(function(){var f=document.getElementById("consent-form");if(!f)return;' +
  'f.addEventListener("submit",function(e){if(f.getAttribute("aria-busy")==="true"){e.preventDefault();return}' +
  'f.setAttribute("aria-busy","true");var s=e.submitter;if(s&&s.value)f.setAttribute("data-busy",s.value)});' +
  'addEventListener("pageshow",function(){f.removeAttribute("aria-busy");f.removeAttribute("data-busy")})})();';

/** The CSP source for an inline script: 'sha256-<base64>'. */
export async function scriptHash(script: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(script),
  );
  let bin = "";
  for (const b of new Uint8Array(d)) bin += String.fromCharCode(b);
  return `'sha256-${btoa(bin)}'`;
}

let busyHash: Promise<string> | null = null;
/** The CSP source for BUSY_SCRIPT. */
export function busyScriptHash(): Promise<string> {
  busyHash ??= scriptHash(BUSY_SCRIPT);
  return busyHash;
}

let sceneHash: Promise<string> | null = null;
/** The CSP source for SCENE_SCRIPT (the split pages). */
export function sceneScriptHash(): Promise<string> {
  sceneHash ??= scriptHash(SCENE_SCRIPT);
  return sceneHash;
}

// --- Headers -----------------------------------------------------------------

/**
 * Security headers for every page here. No source is allowed but inline
 * styles, the gateway's own fonts and the page's one hashed script.
 * form-action must admit the redirect a POST answers with (Chrome checks it
 * across redirects): the caller's redirect_uri on deny, and the workspace's
 * own sign-in page (any public https origin) on approve.
 */
export function pageHeaders(opts: {
  scriptHash?: string;
  formAction?: string[];
  status?: number;
  setCookie?: string[];
}): Headers {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    opts.scriptHash ? `script-src ${opts.scriptHash}` : "script-src 'none'",
    "img-src 'none'",
    "font-src 'self'",
    "base-uri 'none'",
    `form-action ${opts.formAction?.length ? opts.formAction.join(" ") : "'none'"}`,
    "frame-ancestors 'none'",
  ].join("; ");
  const h = new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    // same-origin (not no-referrer): browsers send `Origin: null` on POST forms
    // from a `no-referrer` page, tripping `crossSite()`, while `same-origin`
    // sends the real `Origin` on same-origin POSTs and suppresses `Referer` on
    // all cross-origin navigations and redirects.
    "referrer-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "no-store",
    pragma: "no-cache",
  });
  for (const c of opts.setCookie ?? []) h.append("set-cookie", c);
  return h;
}

// --- Page shell --------------------------------------------------------------

function page(opts: {
  title: string;
  body: string;
  /** "quiet" to choose or stop, "split" to sign in. */
  shell: "quiet" | "split";
  /** Shown beside the wordmark on the quiet shell. */
  gatewayHost?: string;
  stop?: boolean;
  /** The quiet page's one inline script, allowed by its hash in the CSP. */
  script?: string;
}): string {
  const split = opts.shell === "split";
  const screen = split
    ? splitScreen({ body: opts.body, tall: true })
    : quietScreen({
        body: opts.body,
        stop: opts.stop,
        aside: `<span class="gw">${esc(opts.gatewayHost ?? "")}</span>`,
      });
  const script = split ? SCENE_SCRIPT : opts.script;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#eef0f3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#181b1f" media="(prefers-color-scheme: dark)">
<title>${esc(opts.title)}</title>
<style>${FONT_CSS}
${BASE_CSS}${split ? SPLIT_CSS : ""}${GATEWAY_CSS}</style>
</head>
<body>
${screen}
${script ? `<script>${script}</script>\n` : ""}</body>
</html>
`;
}

// --- The consent screen ------------------------------------------------------

/** Who is asking: the registered client's name and where it sends the user. */
export interface ClientView {
  /** DCR client_name (untrusted, shown escaped), or null. */
  name: string | null;
  /** The host of the redirect_uri: the part a user can trust. */
  redirectHost: string;
}

const CLAUDE_HOSTS = /(^|\.)claude\.(ai|com)$/i;

/** The client's display name: its registered name, else its redirect host. */
export function clientLabel(c: ClientView): string {
  const n = c.name?.trim();
  return n ? n.slice(0, 80) : c.redirectHost;
}

const OA_MARK = `<svg viewBox="0 0 32 32" aria-hidden="true">${MARK_FRAME}<rect class="ac" x="10" y="10" width="12" height="12" rx="2"/></svg>`;

/** Who is asking, beside Open Artifacts, and where approving sends the user. */
function clientRow(c: ClientView): string {
  // Claude's mark only for a client that really returns to Claude.
  const ico = CLAUDE_HOSTS.test(c.redirectHost)
    ? CLAUDE_ICON
    : `<b>${esc(clientLabel(c).charAt(0).toUpperCase())}</b>`;
  return (
    '<div class="client-row">' +
    '<div class="pair" aria-hidden="true">' +
    `<span class="ic2">${ico}</span>` +
    '<svg class="dash" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 12h16"/></svg>' +
    `<span class="ic2">${OA_MARK}</span>` +
    "</div>" +
    "</div>"
  );
}

/** The part of the request a user can trust, under the heading. */
const redirectLine = (c: ClientView) =>
  `<p class="client-sub">Redirects to <span class="mono">${esc(c.redirectHost)}</span></p>`;

/** Why the entered workspace URL was refused (the DoR's inline error copy). */
export type UrlProblem =
  | "empty"
  | "invalid"
  | "insecure"
  | "private"
  | "not_open_artifacts"
  | "unreachable";

export const URL_PROBLEM_COPY: Record<UrlProblem, string> = {
  empty:
    "Enter your Open Artifacts domain (for example, https://artifacts.leourbina.com).",
  invalid:
    "Enter a valid HTTPS URL (for example, https://artifacts.leourbina.com).",
  insecure:
    "Only public HTTPS domains are supported. HTTP and local IP addresses are blocked.",
  private:
    "Private or local network addresses are not allowed. Use a public HTTPS domain.",
  not_open_artifacts:
    "That address isn't an Open Artifacts workspace Claude can connect to. Check the domain and try again.",
  unreachable:
    "We couldn't reach that workspace. Check the domain and try again in a moment.",
};

export interface ConsentView {
  gatewayHost: string;
  client: ClientView;
  /** The validated authorize request, carried through the form unchanged. */
  hidden: Record<string, string>;
  csrf: string;
  /** What the user typed, shown back on an error (escaped). */
  workspaceUrl?: string;
  problem?: UrlProblem;
}

/** The consent card: Default, and the invalid / blocked / not-OA URL states. */
export function renderConsent(v: ConsentView): string {
  const label = clientLabel(v.client);
  const hidden = Object.entries(v.hidden)
    .map(
      ([k, val]) =>
        `<input type="hidden" name="${esc(k)}" value="${esc(val)}">`,
    )
    .join("");
  const err = v.problem ? URL_PROBLEM_COPY[v.problem] : null;
  const box =
    '<div class="custom-disclosure">' +
    '<div class="custom-box">' +
    '<label for="custom-domain-input" class="custom-label">Custom or self-hosted domain</label>' +
    '<div class="custom-input-row">' +
    `<input id="custom-domain-input" name="workspace_url" class="inp${err ? " err" : ""}" type="text" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false" maxlength="2048" placeholder="https://artifacts.leourbina.com" value="${esc(v.workspaceUrl ?? "")}" aria-invalid="${err ? "true" : "false"}" aria-describedby="custom-domain-msg"${err ? " autofocus" : ""}>` +
    '<button type="submit" name="decision" value="approve" class="b sec btn"><span data-idle-lbl>Continue</span><span class="busy-lbl">Connecting…</span></button>' +
    "</div>" +
    (err
      ? `<div id="custom-domain-msg" class="ws-err" role="alert">${esc(err)}</div>`
      : '<div id="custom-domain-msg" class="ws-hint">Must be a public HTTPS Open Artifacts workspace (e.g. <code>artifacts.leourbina.com</code>).</div>') +
    "</div>" +
    "</div>";
  const body =
    `<form id="consent-form" class="consent-card" method="post" action="/oauth/authorize" novalidate>` +
    `<input type="hidden" name="csrf" value="${esc(v.csrf)}">` +
    hidden +
    clientRow(v.client) +
    `<h1 class="card-h1">Connect ${esc(label)} to Open Artifacts</h1>` +
    redirectLine(v.client) +
    `<p class="lead">Enter your workspace's domain. You'll sign in there to approve access.</p>` +
    box +
    PERMS_HTML +
    '<div class="actions">' +
    '<button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>' +
    "</div>" +
    SEC_NOTE(label) +
    "</form>";
  return page({
    title: `Connect ${label} to Open Artifacts`,
    shell: "quiet",
    gatewayHost: v.gatewayHost,
    body,
    script: BUSY_SCRIPT,
  });
}

/** The Invalid OAuth request state (and every other dead end): no form, no redirect. */
export function renderError(v: {
  gatewayHost: string;
  title: string;
  message: string;
}): string {
  const body =
    '<div class="consent-card">' +
    bigMark("out") +
    `<h1 class="card-h1">${esc(v.title)}</h1>` +
    `<div class="ws-err" role="alert">${esc(v.message)}</div>` +
    '<p class="foot-line">Start connecting again from Claude.</p>' +
    "</div>";
  return page({
    title: v.title,
    shell: "quiet",
    stop: true,
    gatewayHost: v.gatewayHost,
    body,
  });
}

// --- Hosted sign-in and the workspace picker (cloud #849 Slice 3) -----------------
//
// The picker's single, multi and zero states are the DoR's own (workspace rows,
// default pill, permission list, who row, zero block, custom-domain disclosure).
// The DoR draws no sign-in choice or code page; those two are built from the
// same tokens and parts (client row, card, buttons, inputs, security note).

export interface HostedView {
  gatewayHost: string;
  client: ClientView;
  /** The validated authorize request, carried through every form unchanged. */
  hidden: Record<string, string>;
  csrf: string;
}

const hiddenInputs = (v: HostedView) =>
  `<input type="hidden" name="csrf" value="${esc(v.csrf)}">` +
  Object.entries(v.hidden)
    .map(
      ([k, val]) =>
        `<input type="hidden" name="${esc(k)}" value="${esc(val)}">`,
    )
    .join("");

const postForm = (v: HostedView, inner: string, cls = "stack") =>
  `<form method="post" action="/oauth/authorize" class="${cls}" novalidate>${hiddenInputs(v)}${inner}</form>`;

/** A field's error, as the design draws a wrong code. */
const fieldError = (id: string, message: string) =>
  `<div id="${id}" class="hp bad" role="alert">${INFO_ICON}<span>${esc(message)}</span></div>`;

const SEC_NOTE = (label: string) =>
  `<p class="sec-note" role="note">Only approve if you just started this from ${esc(label)}. You can disconnect it in Settings.</p>`;

const cancelRow = (v: HostedView) =>
  postForm(
    v,
    '<button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>',
    "actions",
  );

/** The custom or self-hosted domain box: the disclosure the DoR puts under every state. */
function customBox(
  v: HostedView & { workspaceUrl?: string; problem?: UrlProblem },
  opts: { button: string; value: string; open: boolean },
): string {
  const err = v.problem ? URL_PROBLEM_COPY[v.problem] : null;
  const box =
    '<div class="custom-box">' +
    '<label for="custom-domain-input" class="custom-label">Custom or self-hosted domain</label>' +
    '<div class="custom-input-row">' +
    `<input id="custom-domain-input" name="workspace_url" class="inp${err ? " err" : ""}" type="text" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false" maxlength="2048" placeholder="https://artifacts.leourbina.com" value="${esc(v.workspaceUrl ?? "")}" aria-invalid="${err ? "true" : "false"}" aria-describedby="custom-domain-msg"${err ? " autofocus" : ""}>` +
    `<button type="submit" name="${opts.value === "approve" ? "decision" : "action"}" value="${opts.value}" class="b sec btn">${opts.button}</button>` +
    "</div>" +
    (err
      ? `<div id="custom-domain-msg" class="ws-err" role="alert">${esc(err)}</div>`
      : '<div id="custom-domain-msg" class="ws-hint">Must be a public HTTPS Open Artifacts workspace (e.g. <code>artifacts.leourbina.com</code>).</div>') +
    "</div>";
  return (
    `<details class="custom-disclosure"${opts.open || err ? " open" : ""}>` +
    '<summary class="custom-toggle">Connect a custom or self-hosted domain</summary>' +
    box +
    "</details>"
  );
}

// --- Sign-in choice -------------------------------------------------------------

export interface SigninView extends HostedView {
  /** Which sign-in methods this gateway offers. */
  google: boolean;
  email: boolean;
  /** What was typed in the email field, shown back on an error. */
  emailValue?: string;
  emailProblem?: string;
  workspaceUrl?: string;
  problem?: UrlProblem;
}

export function renderSignin(v: SigninView): string {
  const label = clientLabel(v.client);
  const google = v.google
    ? postForm(
        v,
        `<button type="submit" name="action" value="google" class="b pri btn primary">${GOOGLE_ICON}<span>Continue with Google</span></button>`,
      )
    : "";
  const email = v.email
    ? postForm(
        v,
        '<label for="signin-email" class="field-label">Email</label>' +
          `<input id="signin-email" name="email" class="inp${v.emailProblem ? " err" : ""}" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" maxlength="320" placeholder="you@example.com" value="${esc(v.emailValue ?? "")}" aria-invalid="${v.emailProblem ? "true" : "false"}"${v.emailProblem ? ` aria-describedby="signin-email-msg" autofocus` : ""}>` +
          (v.emailProblem
            ? fieldError("signin-email-msg", v.emailProblem)
            : "") +
          `<div class="stack"><button type="submit" name="action" value="email_start" class="b sec btn">Email me a code</button></div>`,
        "field-form",
      )
    : "";
  const body =
    '<div class="consent-card">' +
    `<h1 class="card-h1">Sign in to connect ${esc(label)}</h1>` +
    redirectLine(v.client) +
    '<p class="lead">Sign in with the email you use for Open Artifacts. We will find your workspaces.</p>' +
    google +
    (v.google && v.email ? '<p class="or">or</p>' : "") +
    email +
    postForm(
      v,
      customBox(v, {
        button: "Continue",
        value: "approve",
        open: false,
      }),
      "",
    ) +
    cancelRow(v) +
    SEC_NOTE(label) +
    "</div>";
  return page({
    title: `Sign in to connect ${label} to Open Artifacts`,
    shell: "split",
    gatewayHost: v.gatewayHost,
    body,
  });
}

// --- Email code --------------------------------------------------------------------

export interface EmailCodeView extends HostedView {
  email: string;
  problem?: string;
}

export function renderEmailCode(v: EmailCodeView): string {
  const label = clientLabel(v.client);
  const body =
    '<div class="consent-card">' +
    '<h1 class="card-h1">Check your email</h1>' +
    `<p class="lead">We are sending an 8-digit code to <b>${esc(v.email)}</b>. It expires in 10 minutes.</p>` +
    postForm(
      v,
      '<label for="signin-code" class="field-label">Code</label>' +
        `<input id="signin-code" name="code" class="inp code${v.problem ? " err" : ""}" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="16" placeholder="0000 0000" aria-invalid="${v.problem ? "true" : "false"}"${v.problem ? ' aria-describedby="signin-code-msg"' : ""} autofocus>` +
        (v.problem ? fieldError("signin-code-msg", v.problem) : "") +
        '<div class="stack"><button type="submit" name="action" value="email_verify" class="b pri btn primary">Log in</button></div>',
      "field-form",
    ) +
    '<div class="row-actions">' +
    postForm(
      v,
      `<input type="hidden" name="email" value="${esc(v.email)}"><button type="submit" name="action" value="email_start" class="linklike">Send a new code</button>`,
      "",
    ) +
    postForm(
      v,
      '<button type="submit" name="action" value="restart" class="linklike">Use another account</button>',
      "",
    ) +
    "</div>" +
    cancelRow(v) +
    `<p class="sec-note" role="note">Only enter a code you just asked for from ${esc(label)}.</p>` +
    "</div>";
  return page({
    title: "Check your email",
    shell: "split",
    gatewayHost: v.gatewayHost,
    body,
  });
}

// --- The workspace picker ---------------------------------------------------------

export type PickerRefusal =
  | { kind: "tenant"; domains: string[] }
  | { kind: "identity_conflict" }
  | { kind: "needs_code" }
  | { kind: "google_required" }
  | { kind: "unavailable" }
  | { kind: "cannot_connect" }
  | { kind: "invite_expired" }
  | { kind: "outsider_off" }
  | { kind: "no_access" };

export interface PickerWorkspace {
  /** "hosted:" + install id. */
  id: string;
  name: string;
  host: string;
  /** HTTPS origin of the workspace; defaults to `https://${host}` when omitted. */
  origin?: string;
  /** Present when preflight refused this workspace; omit when eligible. */
  refusal?: PickerRefusal;
}

export interface PickerView extends HostedView {
  /** The verified address. */
  email: string;
  /** How the user signed in ("google" | "email"). Defaults to "google" when omitted. */
  method?: "google" | "email";
  /** Whether email-code sign-in is offered on this gateway (for needs_code CTA). */
  emailOffered?: boolean;
  workspaces: PickerWorkspace[];
  /** Where "Create a workspace" goes (the sign-up page). */
  signupUrl: string;
  workspaceUrl?: string;
  problem?: UrlProblem;
}

/** The most rows one picker lists (the lookup's own cap). */
export const PICKER_MAX = 50;

/**
 * Multi picker: unchecking the default promotes the next checked row; with
 * nothing checked Approve is disabled. Pointer clicks on the Default pill blur
 * the hidden radio after activation so a lingering focus ring never appears
 * after mouse/touch selection while keyboard Tab/Arrow focus stays intact. The
 * server checks the same selection rules, so the form works without the script.
 */
export const PICKER_SCRIPT =
  '(function(){var f=document.getElementById("picker-form");if(!f)return;' +
  'var rows=f.querySelectorAll(".ws-row[data-ws]");var ok=f.querySelector("[data-approve]");' +
  'var lbl=f.querySelector("[data-approve-lbl]");var none=f.querySelector("[data-none]");var hint=f.querySelector("[data-hint]");' +
  "var ptr=false;" +
  "function sync(){var n=0,first=null,def=null;" +
  'rows.forEach(function(r){var c=r.querySelector(".ws-check"),d=r.querySelector(".def-radio");' +
  'r.classList.toggle("checked",c.checked);d.disabled=!c.checked;' +
  "if(c.checked){n++;if(!first)first=d;if(d.checked)def=d}else{d.checked=false}});" +
  "if(!def&&first){first.checked=true}" +
  'ok.disabled=n===0;lbl.textContent=n===1?"Approve 1 workspace":"Approve "+n+" workspaces";' +
  "if(none)none.hidden=n!==0;if(hint)hint.hidden=n===0}" +
  'f.addEventListener("pointerdown",function(e){var t=e.target;if(t&&t.nodeType!==1)t=t.parentElement;if(t&&t.closest&&t.closest(".def-btn"))ptr=true});' +
  'document.addEventListener("keydown",function(){ptr=false});' +
  'f.addEventListener("click",function(e){if(ptr&&e.target&&e.target.classList&&e.target.classList.contains("def-radio")){ptr=false;e.target.blur()}});' +
  'f.addEventListener("change",sync);sync();' +
  'f.addEventListener("submit",function(e){if(f.getAttribute("aria-busy")==="true"){e.preventDefault();return}f.setAttribute("aria-busy","true")});' +
  'addEventListener("pageshow",function(){f.removeAttribute("aria-busy")})})();';

let pickerHash: string | null = null;
/** The CSP source for PICKER_SCRIPT (the resolved value is cached, never a promise). */
export async function pickerScriptHash(): Promise<string> {
  pickerHash ??= await scriptHash(PICKER_SCRIPT);
  return pickerHash;
}

const whoRow = (email: string) =>
  `<div class="who"><span>Logged in as <b>${esc(email)}</b></span><button type="submit" form="restart-form" name="action" value="restart" class="linklike" formnovalidate>Not you?</button></div>`;

interface RefusalSpec {
  pill: string;
  pillCls: "" | "neutral" | "bad";
  icon: string;
  text: string;
  ctaHtml: string;
  usesEmailCodeForm: boolean;
}

function safeWorkspaceOrigin(w: PickerWorkspace): string {
  if (w.origin && /^https:\/\/[^/\s]+$/i.test(w.origin)) return w.origin;
  return `https://${w.host}`;
}

function refusalSpec(
  w: PickerWorkspace,
  refusal: PickerRefusal,
  method: "google" | "email",
  emailOffered: boolean,
): RefusalSpec {
  const methodWord = method === "google" ? "Google" : "email";
  const switchBtn =
    '<button type="submit" form="restart-form" name="action" value="restart" class="ws-cta-link" formnovalidate>Switch account</button>';
  const signInHostLink = `<a class="ws-cta-link" href="${esc(safeWorkspaceOrigin(w))}" target="_blank" rel="noopener noreferrer">Sign in on ${esc(w.host)} first</a>`;
  const emailCodeBtn =
    '<button type="submit" form="email-code-form" name="action" value="email_start" class="ws-cta-link" formnovalidate>Use email code</button>';

  switch (refusal.kind) {
    case "tenant": {
      let text: string;
      if (refusal.domains.length === 1) {
        text = `Only @${refusal.domains[0]} emails can access this workspace with ${methodWord}.`;
      } else if (refusal.domains.length === 2) {
        text = `Only @${refusal.domains[0]} or @${refusal.domains[1]} emails can access this workspace with ${methodWord}.`;
      } else {
        text = `Only approved domain emails can access this workspace with ${methodWord}.`;
      }
      return {
        pill: "Domain restricted",
        pillCls: "neutral",
        icon: LOCK_ICON,
        text,
        ctaHtml: switchBtn,
        usesEmailCodeForm: false,
      };
    }
    case "identity_conflict":
      return {
        pill: "Different sign-in",
        pillCls: "",
        icon: REASON_INFO_ICON,
        text: "This email is linked to a different sign-in method on this workspace.",
        ctaHtml: signInHostLink,
        usesEmailCodeForm: false,
      };
    case "needs_code":
      return {
        pill: "Code required",
        pillCls: "",
        icon: REASON_INFO_ICON,
        text: "This workspace requires an email code instead of Google.",
        ctaHtml: emailOffered ? emailCodeBtn : switchBtn,
        usesEmailCodeForm: emailOffered,
      };
    case "google_required":
      return {
        pill: "Google required",
        pillCls: "",
        icon: REASON_INFO_ICON,
        text: "This workspace requires Google sign-in.",
        ctaHtml: switchBtn,
        usesEmailCodeForm: false,
      };
    case "unavailable":
      return {
        pill: "Can't reach",
        pillCls: "bad",
        icon: WARN_ICON,
        text: "We couldn't check access to this workspace right now.",
        ctaHtml: signInHostLink,
        usesEmailCodeForm: false,
      };
    case "cannot_connect":
      return {
        pill: "Access restricted",
        pillCls: "neutral",
        icon: LOCK_ICON,
        text: "Your role or workspace plan doesn't allow connecting apps.",
        ctaHtml: "",
        usesEmailCodeForm: false,
      };
    case "invite_expired":
      return {
        pill: "Invite expired",
        pillCls: "",
        icon: REASON_INFO_ICON,
        text: "Your invite to this workspace has expired.",
        ctaHtml: "",
        usesEmailCodeForm: false,
      };
    case "outsider_off":
      return {
        pill: "Access restricted",
        pillCls: "neutral",
        icon: LOCK_ICON,
        text: "External access is turned off for this workspace.",
        ctaHtml: "",
        usesEmailCodeForm: false,
      };
    case "no_access":
      return {
        pill: "Access restricted",
        pillCls: "neutral",
        icon: LOCK_ICON,
        text: "You don't have access to this workspace.",
        ctaHtml: "",
        usesEmailCodeForm: false,
      };
  }
}

function unavailableRow(
  w: PickerWorkspace,
  single: boolean,
  method: "google" | "email",
  emailOffered: boolean,
): { html: string; usesEmailCodeForm: boolean } {
  const spec = refusalSpec(w, w.refusal as PickerRefusal, method, emailOffered);
  const pillCls = spec.pillCls
    ? `pill-unavail ${spec.pillCls}`
    : "pill-unavail";
  const html =
    `<div class="ws-row is-unavailable${single ? " single" : ""}" aria-disabled="true">` +
    (single
      ? ""
      : `<span class="ws-unavail-icon" aria-hidden="true">${spec.icon}</span>`) +
    '<div class="ws-info">' +
    `<div class="ws-name"><span class="ws-name-t">${esc(w.name)}</span></div>` +
    `<div class="ws-host">${esc(w.host)}</div>` +
    "</div>" +
    `<span class="${pillCls}">${esc(spec.pill)}</span>` +
    '<div class="ws-reason">' +
    `<span class="ws-reason-text">${spec.icon}<span>${esc(spec.text)}</span></span>` +
    spec.ctaHtml +
    "</div>" +
    "</div>";
  return { html, usesEmailCodeForm: spec.usesEmailCodeForm };
}

export function renderPicker(v: PickerView): string {
  const label = clientLabel(v.client);
  const method = v.method ?? "google";
  const emailOffered = v.emailOffered ?? true;
  const signInPhrase = method === "google" ? "Google sign-in" : "email sign-in";
  const all = v.workspaces.slice(0, PICKER_MAX);
  const eligible = all.filter((w) => !w.refusal);
  const ineligible = all.filter((w) => !!w.refusal);

  // Zero: nothing to allow. No grant is possible from here.
  if (eligible.length === 0 && ineligible.length === 0) {
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      '<h1 class="card-h1">No workspaces found</h1>' +
      `<p class="lead">Create one for <b>${esc(v.email)}</b> to connect ${esc(label)}, or log in with another email.</p>` +
      redirectLine(v.client) +
      '<div class="stack">' +
      `<a class="b pri btn primary" href="${esc(v.signupUrl)}">Create a workspace</a>` +
      '<button type="submit" form="restart-form" name="action" value="restart" class="b sec btn" formnovalidate>Switch account</button>' +
      "</div>" +
      customBox(v, {
        button: "Continue",
        value: "hosted_custom",
        open: false,
      }) +
      '<div class="actions"><button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button></div>' +
      "</form>" +
      restartForm(v);
    return page({
      title: "No workspaces found",
      shell: "quiet",
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  const custom = customBox(v, {
    button: "Continue",
    value: "hosted_custom",
    open: false,
  });

  // Single eligible: auto-selected, no checkbox friction.
  if (eligible.length === 1 && ineligible.length === 0) {
    const w = eligible[0] as PickerWorkspace;
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      `<h1 class="card-h1">Allow ${esc(label)} to access ${esc(w.name)}?</h1>` +
      redirectLine(v.client) +
      '<div class="ws-row is-default single">' +
      `<input type="hidden" name="ws" value="${esc(w.id)}"><input type="hidden" name="default" value="${esc(w.id)}">` +
      '<div class="ws-info">' +
      `<div class="ws-name"><span class="ws-name-t">${esc(w.name)}</span></div>` +
      `<div class="ws-host">${esc(w.host)}</div>` +
      "</div>" +
      `<span class="pill-ok">${check}Selected</span>` +
      "</div>" +
      PERMS_HTML +
      custom +
      '<div class="actions two">' +
      '<button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>' +
      '<button type="submit" name="action" value="hosted_approve" class="b pri btn primary">Approve</button>' +
      "</div>" +
      SEC_NOTE(label) +
      whoRow(v.email) +
      "</form>" +
      restartForm(v);
    return page({
      title: `Allow ${label} to access ${w.name}?`,
      shell: "quiet",
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  // Single ineligible: Approve is disabled, row explains why with recovery CTA.
  if (eligible.length === 0 && ineligible.length === 1) {
    const w = ineligible[0] as PickerWorkspace;
    const row = unavailableRow(w, true, method, emailOffered);
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      `<h1 class="card-h1">Can't connect ${esc(label)} to ${esc(w.name)}</h1>` +
      redirectLine(v.client) +
      `<p class="lead">Your current ${esc(signInPhrase)} (<b>${esc(v.email)}</b>) can't access this workspace.</p>` +
      row.html +
      custom +
      '<div class="actions two">' +
      '<button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>' +
      '<button type="button" class="b pri btn primary" disabled>Approve</button>' +
      "</div>" +
      SEC_NOTE(label) +
      whoRow(v.email) +
      "</form>" +
      restartForm(v) +
      (row.usesEmailCodeForm ? emailCodeForm(v) : "");
    return page({
      title: `Can't connect ${label} to ${w.name}`,
      shell: "quiet",
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  // All ineligible (>= 2 blocked): distinct from zero workspaces, leads with Switch account.
  if (eligible.length === 0) {
    const rendered = ineligible.map((w) =>
      unavailableRow(w, false, method, emailOffered),
    );
    const needsEmailForm = rendered.some((r) => r.usesEmailCodeForm);
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      '<h1 class="card-h1">Your account can\'t connect to these workspaces</h1>' +
      redirectLine(v.client) +
      `<p class="lead">We found ${ineligible.length} workspaces for <b>${esc(v.email)}</b>, but none accept your current ${esc(signInPhrase)}.</p>` +
      `<div class="ws-list">${rendered.map((r) => r.html).join("")}</div>` +
      '<div class="stack-btns">' +
      '<button type="submit" form="restart-form" name="action" value="restart" class="b pri btn primary" formnovalidate>Switch account</button>' +
      '<button type="submit" form="restart-form" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>' +
      "</div>" +
      custom +
      '<p class="foot-note-row">Need to sign in with a different email? <button type="submit" form="restart-form" name="action" value="restart" class="linklike" formnovalidate>Switch account</button> instead of creating a new workspace.</p>' +
      "</form>" +
      restartForm(v) +
      (needsEmailForm ? emailCodeForm(v) : "");
    return page({
      title: "Your account can't connect to these workspaces",
      shell: "quiet",
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  // Multi: >= 2 eligible, or 1 eligible + >= 1 ineligible.
  // Every eligible row checked at first, the first slug the default; unavailable rows follow.
  const eligibleRows = eligible
    .map(
      (w, i) =>
        '<div class="ws-row checked" data-ws>' +
        `<input type="checkbox" class="ws-check" name="ws" value="${esc(w.id)}" checked aria-label="Allow ${esc(w.name)}">` +
        '<div class="ws-info">' +
        `<div class="ws-name"><span class="ws-name-t">${esc(w.name)}</span></div>` +
        `<div class="ws-host">${esc(w.host)}</div>` +
        "</div>" +
        `<label class="def-btn"><input type="radio" class="def-radio" name="default" value="${esc(w.id)}"${i === 0 ? " checked" : ""} aria-label="Make ${esc(w.name)} the default"><span>Default</span></label>` +
        "</div>",
    )
    .join("");
  const renderedIneligible = ineligible.map((w) =>
    unavailableRow(w, false, method, emailOffered),
  );
  const needsEmailForm = renderedIneligible.some((r) => r.usesEmailCodeForm);
  const n = eligible.length;
  const approveLabel =
    n === 1 ? "Approve 1 workspace" : `Approve ${n} workspaces`;
  const hintText =
    ineligible.length === 0
      ? `${label} uses the default unless you ask for another by name.`
      : `${label} uses the default unless you ask for another by name. ${ineligible.length === 1 ? "1 workspace" : `${ineligible.length} workspaces`} can't use this ${signInPhrase}.`;
  const body =
    postFormOpen(v, "picker-form") +
    clientRow(v.client) +
    `<h1 class="card-h1">Choose which workspaces ${esc(label)} can use</h1>` +
    redirectLine(v.client) +
    `<div class="ws-list">${eligibleRows}${renderedIneligible.map((r) => r.html).join("")}</div>` +
    '<div class="ws-err" role="alert" data-none hidden>Select at least one workspace to continue.</div>' +
    `<div class="ws-hint" data-hint>${esc(hintText)}</div>` +
    custom +
    PERMS_HTML +
    '<div class="actions two">' +
    '<button type="submit" name="decision" value="deny" class="b sec btn" formnovalidate>Cancel</button>' +
    `<button type="submit" name="action" value="hosted_approve" class="b pri btn primary" data-approve><span data-approve-lbl>${approveLabel}</span></button>` +
    "</div>" +
    SEC_NOTE(label) +
    whoRow(v.email) +
    "</form>" +
    restartForm(v) +
    (needsEmailForm ? emailCodeForm(v) : "");
  return page({
    title: `Choose which workspaces ${label} can use`,
    shell: "quiet",
    gatewayHost: v.gatewayHost,
    body,
    script: PICKER_SCRIPT,
  });
}

/**
 * "Not you?" and "Switch account" post from a form of their own (their
 * buttons point at it with form=), so Enter in the custom-domain field can
 * only ever reach the custom-domain button, the picker form's first.
 */
function restartForm(v: HostedView): string {
  return `<form id="restart-form" method="post" action="/oauth/authorize" novalidate>${hiddenInputs(v)}</form>`;
}

/** "Use email code" posts directly to email_start for the verified address. */
function emailCodeForm(v: PickerView): string {
  return `<form id="email-code-form" method="post" action="/oauth/authorize" novalidate>${hiddenInputs(v)}<input type="hidden" name="email" value="${esc(v.email)}"></form>`;
}

/** The picker's one form: every control posts here. */
function postFormOpen(v: HostedView, id: string): string {
  return `<form id="${id}" class="consent-card" method="post" action="/oauth/authorize" novalidate>${hiddenInputs(v)}`;
}
