// The /oauth/authorize consent screen (cloud #849 Slice 2), ported from
// Design's Studio UI Design of Record qx2JMwnNCHWDU9sC v1
// (https://artifacts.leourbina.com/a/qx2JMwnNCHWDU9sC), locked Ready to build
// by Leo on 2026-12-11T00:03:37Z. Tokens, light and dark themes, type scale,
// the consent card, client row, custom-domain box, permission list, security
// note, actions and inline error copy are the DoR's own; only the prototype
// chrome (state switcher, preview frame, spec cards) is left out.
//
// Server-rendered, no framework: every dynamic value goes through esc(). The
// one script is the Submitting state (a CSP-hashed, 0-dependency handler); the
// form works without it.

/** Escapes text for an HTML text node or a double- or single-quoted attribute. */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// --- The DoR's tokens and styles (light, dark, and the 720px breakpoint) -----

const STYLES = `
  :root,
  :root[data-theme="light"] {
    color-scheme: light;
    --oa-bg: #eef0f3;
    --oa-chrome: #f5f6f8;
    --oa-surface: #ffffff;
    --oa-surface-2: #f6f7f9;
    --oa-sunken: #eceef1;
    --oa-divider: #e0e3e8;
    --oa-border: #bec4cd;
    --oa-border-strong: #848b95;
    --oa-text: #15181c;
    --oa-text-2: #454c56;
    --oa-text-muted: #5f6670;
    --oa-accent: #2350d0;
    --oa-accent-fg: #1d45b8;
    --oa-accent-soft: #e7edfc;
    --oa-accent-text: #ffffff;
    --oa-focus: #2350d0;
    --oa-success: #157a3a;
    --oa-success-soft: #e3f3e8;
    --oa-warning: #8a5a00;
    --oa-warning-soft: #fbf0d9;
    --oa-danger: #be2f1c;
    --oa-danger-soft: #fbe7e3;
    --oa-shadow-card: 0 2px 10px rgba(20, 24, 30, 0.05), 0 0 0 1px var(--oa-border);
    --oa-claude-bg: #faf9f5;
    --oa-claude-border: #e3dfd4;
    --oa-font-sans: "Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    --oa-font-mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;
    --oa-radius-md: 6px;
    --oa-radius-lg: 8px;
    --oa-radius-xl: 10px;
  }

  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      color-scheme: dark;
      --oa-bg: #131518;
      --oa-chrome: #17191d;
      --oa-surface: #1c1f23;
      --oa-surface-2: #212429;
      --oa-sunken: #181a1e;
      --oa-divider: #2c3037;
      --oa-border: #3b414a;
      --oa-border-strong: #676e78;
      --oa-text: #e9ebee;
      --oa-text-2: #b7bdc6;
      --oa-text-muted: #9097a1;
      --oa-accent: #7f9cff;
      --oa-accent-fg: #a3b8ff;
      --oa-accent-soft: #1f2a4a;
      --oa-accent-text: #131518;
      --oa-focus: #7f9cff;
      --oa-success: #5bc77f;
      --oa-success-soft: #173022;
      --oa-warning: #e7b44f;
      --oa-warning-soft: #352914;
      --oa-danger: #ff7f6b;
      --oa-danger-soft: #3a1e1a;
      --oa-shadow-card: 0 8px 28px rgba(0, 0, 0, 0.45), 0 0 0 1px var(--oa-border);
      --oa-claude-bg: #262522;
      --oa-claude-border: #3d3b36;
    }
  }

  :root[data-theme="dark"] {
    color-scheme: dark;
    --oa-bg: #131518;
    --oa-chrome: #17191d;
    --oa-surface: #1c1f23;
    --oa-surface-2: #212429;
    --oa-sunken: #181a1e;
    --oa-divider: #2c3037;
    --oa-border: #3b414a;
    --oa-border-strong: #676e78;
    --oa-text: #e9ebee;
    --oa-text-2: #b7bdc6;
    --oa-text-muted: #9097a1;
    --oa-accent: #7f9cff;
    --oa-accent-fg: #a3b8ff;
    --oa-accent-soft: #1f2a4a;
    --oa-accent-text: #131518;
    --oa-focus: #7f9cff;
    --oa-success: #5bc77f;
    --oa-success-soft: #173022;
    --oa-warning: #e7b44f;
    --oa-warning-soft: #352914;
    --oa-danger: #ff7f6b;
    --oa-danger-soft: #3a1e1a;
    --oa-shadow-card: 0 8px 28px rgba(0, 0, 0, 0.45), 0 0 0 1px var(--oa-border);
    --oa-claude-bg: #262522;
    --oa-claude-border: #3d3b36;
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    background: var(--oa-bg); color: var(--oa-text);
    font: 13.5px/1.45 var(--oa-font-sans);
    -webkit-font-smoothing: antialiased;
    overflow-x: hidden;
  }
  a { color: var(--oa-accent-fg); text-decoration: none; }
  a:hover { text-decoration: underline; }
  button, input { font: inherit; color: inherit; }
  code, .mono { font-family: var(--oa-font-mono); }
  :focus-visible { outline: 2px solid var(--oa-focus); outline-offset: 2px; }

  /* The real full-page OAuth viewport (the DoR's preview frame, full screen) */
  .oauth-viewport {
    width: 100%; min-height: 100vh;
    background: var(--oa-bg);
    display: flex; flex-direction: column; align-items: center;
    padding: 0 16px 36px;
  }

  .oauth-header {
    width: 100%; max-width: 920px; height: 54px; flex: none;
    display: flex; align-items: center; gap: 8px;
    font-weight: 600; font-size: 14px; letter-spacing: -0.01em;
  }
  .oauth-header .host {
    margin-left: auto; font-weight: 400; font-size: 12px; color: var(--oa-text-muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }

  .oauth-center {
    flex: 1; width: 100%; display: flex; align-items: center; justify-content: center;
    padding: 8px 0 16px;
  }

  /* Consent Card (464px desktop, 100% mobile) */
  .consent-card {
    width: 100%; max-width: 464px; margin: 0;
    background: var(--oa-surface); border-radius: var(--oa-radius-xl);
    box-shadow: var(--oa-shadow-card); padding: 26px 28px;
    display: flex; flex-direction: column; gap: 16px;
  }

  /* Client Identity Banner */
  .client-row {
    display: flex; align-items: center; gap: 12px;
    padding: 11px 12px; border-radius: var(--oa-radius-lg);
    background: var(--oa-surface-2); border: 1px solid var(--oa-divider);
  }
  .client-ico {
    width: 38px; height: 38px; border-radius: 9px; flex: none;
    background: var(--oa-claude-bg); border: 1px solid var(--oa-claude-border);
    display: inline-grid; place-items: center;
    font-weight: 600; font-size: 15px; color: var(--oa-text-2);
  }
  .client-name { font-size: 14px; font-weight: 600; color: var(--oa-text); line-height: 1.25; overflow-wrap: anywhere; }
  .client-sub { font-size: 12px; color: var(--oa-text-muted); overflow-wrap: anywhere; }

  .card-h1 {
    margin: 0; font-size: 19.5px; line-height: 1.25; font-weight: 600;
    letter-spacing: -0.02em; color: var(--oa-text); overflow-wrap: anywhere;
  }
  .card-lead { margin: -8px 0 0; font-size: 13px; color: var(--oa-text-2); }

  .ws-hint { font-size: 11.5px; color: var(--oa-text-muted); margin-top: -2px; }
  .ws-err {
    font-size: 12px; color: var(--oa-danger); padding: 7px 10px; border-radius: 6px;
    background: var(--oa-danger-soft); line-height: 1.4; overflow-wrap: anywhere;
  }

  /* Custom / Self-Hosted Disclosure */
  .custom-disclosure {
    border-top: 1px solid var(--oa-divider); padding-top: 12px;
    display: flex; flex-direction: column; gap: 9px;
  }
  .custom-box {
    display: flex; flex-direction: column; gap: 8px;
    padding: 11px 12px; border-radius: var(--oa-radius-lg);
    background: var(--oa-surface-2); border: 1px solid var(--oa-divider);
  }
  .custom-label { font-size: 12px; font-weight: 600; color: var(--oa-text); }
  .custom-input-row { display: flex; gap: 6px; }
  .inp {
    flex: 1 1 auto; min-width: 0; height: 34px; padding: 0 10px;
    border-radius: var(--oa-radius-md); border: 1px solid var(--oa-border);
    background: var(--oa-surface); color: var(--oa-text);
    font: 400 12.5px/1 var(--oa-font-mono); outline: none;
  }
  .inp:focus { border-color: var(--oa-focus); box-shadow: 0 0 0 2px var(--oa-accent-soft); }
  .inp.err { border-color: var(--oa-danger); box-shadow: 0 0 0 2px var(--oa-danger-soft); }

  /* Permissions Summary (Matches consent-template.ts) */
  .perm-list {
    list-style: none; margin: 0; padding: 0;
    border-top: 1px solid var(--oa-divider);
  }
  .perm-list li {
    display: flex; align-items: flex-start; gap: 9px;
    padding: 9px 2px; border-bottom: 1px solid var(--oa-divider);
  }
  .perm-list svg { color: var(--oa-accent); margin-top: 2px; flex: none; }
  .perm-list b { display: block; font-size: 12.5px; font-weight: 600; color: var(--oa-text); }
  .perm-list small { display: block; font-size: 11.5px; color: var(--oa-text-muted); }

  .sec-note {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 8px 11px; border-radius: var(--oa-radius-md);
    background: var(--oa-warning-soft); color: var(--oa-text); font-size: 12px;
  }
  .sec-note svg { color: var(--oa-warning); flex: none; margin-top: 1px; }

  .actions { display: flex; gap: 8px; justify-content: flex-end; }

  .btn {
    height: 36px; padding: 0 15px; border-radius: var(--oa-radius-md);
    border: 1px solid var(--oa-border); background: var(--oa-surface); color: var(--oa-text);
    font: 500 13.5px/1 var(--oa-font-sans); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; white-space: nowrap;
  }
  .btn:hover:not(:disabled) { border-color: var(--oa-border-strong); background: var(--oa-surface-2); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn.primary { background: var(--oa-accent); border-color: var(--oa-accent); color: var(--oa-accent-text); font-weight: 600; }
  .btn.sm { height: 34px; padding: 0 11px; font-size: 12.5px; }

  .foot-line { margin: -4px 0 0; font-size: 11.5px; color: var(--oa-text-muted); text-align: center; }

  /* Submitting: the form is busy until the workspace's sign-in page loads */
  .busy-lbl { display: none; }
  .consent-card[aria-busy="true"] .btn,
  .consent-card[aria-busy="true"] .inp { opacity: 0.45; pointer-events: none; }
  .consent-card[data-busy="approve"] [data-idle-lbl] { display: none; }
  .consent-card[data-busy="approve"] .busy-lbl { display: inline; }

  @media (max-width: 720px) {
    .oauth-viewport { padding: 0 10px 24px; }
    .consent-card { padding: 20px 16px; }
    .oauth-header .host { display: none; }
    .actions button { flex: 1; }
  }
`;

// --- The DoR's icon sprite ---------------------------------------------------

const SPRITE = `<svg style="display:none" aria-hidden="true">
  <defs>
    <symbol id="oa-mark" viewBox="0 0 32 32">
      <path fill="currentColor" d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"/>
      <path style="fill:var(--oa-accent)" d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/>
    </symbol>
    <symbol id="logo-claude" viewBox="0 0 24 24">
      <path fill="#D97757" d="M12 2.5 13.7 9l5.8-3.3-3.3 5.8L22.5 13l-6.3 1.7 3.3 5.8-5.8-3.3L12 23.5l-1.7-6.3-5.8 3.3 3.3-5.8L1.5 13l6.3-1.7-3.3-5.8 5.8 3.3z"/>
    </symbol>
    <symbol id="ic-check" viewBox="0 0 16 16">
      <path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
    </symbol>
    <symbol id="ic-info" viewBox="0 0 16 16">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5"/>
      <path d="M8 5v3.5M8 11h.01" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    </symbol>
  </defs>
</svg>`;

// The DoR's exact 3-item permission disclosure (from consent-template.ts).
const PERMS_HTML =
  '<ul class="perm-list">' +
  '<li><svg width="15" height="15" aria-hidden="true"><use href="#ic-check"/></svg><div><b>Publish and read artifacts as you</b><small>Create new versions and open anything you can open.</small></div></li>' +
  '<li><svg width="15" height="15" aria-hidden="true"><use href="#ic-check"/></svg><div><b>Manage live data</b><small>Read and change the data stored by your live pages.</small></div></li>' +
  '<li><svg width="15" height="15" aria-hidden="true"><use href="#ic-check"/></svg><div><b>Delete and share as you</b><small>Delete artifacts and share them, including with anyone with the link.</small></div></li>' +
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

let busyHash: Promise<string> | null = null;
/** The CSP source for BUSY_SCRIPT: 'sha256-<base64>'. */
export function busyScriptHash(): Promise<string> {
  busyHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(BUSY_SCRIPT))
    .then((d) => {
      let bin = "";
      for (const b of new Uint8Array(d)) bin += String.fromCharCode(b);
      return `'sha256-${btoa(bin)}'`;
    });
  return busyHash;
}

// --- Headers -----------------------------------------------------------------

/**
 * Security headers for every page here. No source is allowed but inline
 * styles (the DoR's) and, on the consent form, the one hashed script.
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
    "base-uri 'none'",
    `form-action ${opts.formAction?.length ? opts.formAction.join(" ") : "'none'"}`,
    "frame-ancestors 'none'",
  ].join("; ");
  const h = new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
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
  gatewayHost: string;
  body: string;
  script?: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#eef0f3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131518" media="(prefers-color-scheme: dark)">
<title>${esc(opts.title)}</title>
<style>${STYLES}</style>
</head>
<body>
${SPRITE}
<div class="oauth-viewport">
  <header class="oauth-header">
    <svg width="18" height="18" aria-hidden="true"><use href="#oa-mark"/></svg>
    <span>Open Artifacts</span>
    <span class="host mono">${esc(opts.gatewayHost)}</span>
  </header>
  <main class="oauth-center">
${opts.body}
  </main>
</div>
${opts.script ? `<script>${BUSY_SCRIPT}</script>\n` : ""}</body>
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

function clientRow(c: ClientView): string {
  const label = clientLabel(c);
  // Claude's mark only for a client that really returns to Claude.
  const ico = CLAUDE_HOSTS.test(c.redirectHost)
    ? '<svg width="20" height="20" aria-hidden="true"><use href="#logo-claude"/></svg>'
    : esc(label.charAt(0).toUpperCase());
  return (
    '<div class="client-row">' +
    `<span class="client-ico" aria-hidden="true">${ico}</span>` +
    '<div style="min-width:0">' +
    `<div class="client-name">${esc(label)}</div>` +
    `<div class="client-sub">Redirects to <span class="mono">${esc(c.redirectHost)}</span></div>` +
    "</div>" +
    "</div>"
  );
}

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
    '<button type="submit" name="decision" value="approve" class="btn sm"><span data-idle-lbl>Continue</span><span class="busy-lbl">Connecting…</span></button>' +
    "</div>" +
    (err
      ? `<div id="custom-domain-msg" class="ws-err" role="alert">${esc(err)}</div>`
      : '<div id="custom-domain-msg" class="ws-hint">Must be a public HTTPS Open Artifacts instance (e.g. <code>artifacts.leourbina.com</code>).</div>') +
    "</div>" +
    "</div>";
  const body =
    `<form id="consent-form" class="consent-card" method="post" action="/oauth/authorize" novalidate>` +
    `<input type="hidden" name="csrf" value="${esc(v.csrf)}">` +
    hidden +
    clientRow(v.client) +
    `<h1 class="card-h1">Connect ${esc(label)} to Open Artifacts</h1>` +
    `<p class="card-lead">Enter your workspace's domain. You'll sign in there to approve access.</p>` +
    box +
    PERMS_HTML +
    `<div class="sec-note" role="note"><svg width="14" height="14" aria-hidden="true"><use href="#ic-info"/></svg><span>Only approve if you just started this from ${esc(label)}.</span></div>` +
    '<div class="actions">' +
    '<button type="submit" name="decision" value="deny" class="btn" formnovalidate>Cancel</button>' +
    "</div>" +
    '<p class="foot-line">You can disconnect Claude anytime in Settings → Connections.</p>' +
    "</form>";
  return page({
    title: `Connect ${label} to Open Artifacts`,
    gatewayHost: v.gatewayHost,
    body,
    script: true,
  });
}

/** The Invalid OAuth request state (and every other dead end): no form, no redirect. */
export function renderError(v: {
  gatewayHost: string;
  title: string;
  message: string;
}): string {
  const body =
    '<div class="consent-card" role="main">' +
    `<h1 class="card-h1">${esc(v.title)}</h1>` +
    `<div class="ws-err" role="alert">${esc(v.message)}</div>` +
    '<p class="foot-line">Start connecting again from Claude.</p>' +
    "</div>";
  return page({ title: v.title, gatewayHost: v.gatewayHost, body });
}
