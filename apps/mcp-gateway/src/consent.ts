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


  /* Workspace picker (the DoR's selector list, default pill, pills, who row, zero state) */
  .ws-list { display: flex; flex-direction: column; gap: 6px; }
  .ws-row {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 11px; border-radius: var(--oa-radius-lg);
    border: 1px solid var(--oa-divider); background: var(--oa-surface);
    min-width: 0;
  }
  .ws-row.checked { border-color: var(--oa-border); background: var(--oa-surface); }
  .ws-row.is-default,
  .ws-row:has(.def-radio:checked) {
    border-color: var(--oa-accent);
    background: color-mix(in srgb, var(--oa-accent-soft) 36%, var(--oa-surface));
  }
  .ws-check { width: 16px; height: 16px; accent-color: var(--oa-accent); margin: 0; flex: none; cursor: pointer; }
  .ws-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  .ws-name { font-size: 13px; font-weight: 600; color: var(--oa-text); display: flex; align-items: center; gap: 6px; min-width: 0; }
  .ws-name-t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ws-host {
    font: 400 11.5px/1.3 var(--oa-font-mono); color: var(--oa-text-muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .def-btn {
    border: 1px solid var(--oa-divider); background: var(--oa-surface-2);
    color: var(--oa-text-muted); border-radius: 999px;
    height: 24px; padding: 0 9px; font-size: 11px; font-weight: 600;
    display: inline-flex; align-items: center; gap: 5px;
    cursor: pointer; white-space: nowrap; flex: none; position: relative;
  }
  .def-btn:hover { border-color: var(--oa-border-strong); color: var(--oa-text); }
  .def-btn:has(.def-radio:checked) { background: var(--oa-accent-soft); border-color: var(--oa-accent); color: var(--oa-accent-fg); }
  .def-btn:has(.def-radio:focus-visible) { outline: 2px solid var(--oa-focus); outline-offset: 2px; }
  .def-btn:has(.def-radio:disabled) { display: none; }
  .def-radio { position: absolute; opacity: 0; width: 100%; height: 100%; inset: 0; margin: 0; cursor: pointer; }
  .radio-dot { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid currentColor; display: inline-block; flex: none; }
  .def-btn:has(.def-radio:checked) .radio-dot { background: currentColor; }
  .def-btn .lbl-is { display: none; }
  .def-btn:has(.def-radio:checked) .lbl-is { display: inline; }
  .def-btn:has(.def-radio:checked) .lbl-set { display: none; }
  .pill-ok {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 999px;
    background: var(--oa-success-soft); color: var(--oa-success);
    font-size: 11px; font-weight: 600; white-space: nowrap; flex: none;
  }
  details.custom-disclosure { display: block; }
  details[open].custom-disclosure > .custom-toggle { margin-bottom: 9px; }
  .custom-toggle {
    color: var(--oa-accent-fg); font-size: 12.5px; font-weight: 500; cursor: pointer;
    display: flex; align-items: center; gap: 5px; width: fit-content; list-style: none;
    line-height: 1.45;
  }
  .custom-toggle::-webkit-details-marker { display: none; }
  .custom-toggle::before { content: "\\25B8"; }
  details[open] > .custom-toggle::before { content: "\\25BE"; }
  .custom-toggle:hover { text-decoration: underline; }
  .who-row {
    display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px;
    font-size: 12px; color: var(--oa-text-muted);
  }
  .who-row b { color: var(--oa-text); font-weight: 500; overflow-wrap: anywhere; }
  .who-row .linklike { margin-left: auto; }
  .linklike {
    border: 0; background: transparent; padding: 0; cursor: pointer;
    color: var(--oa-text-2); font-size: 12px; text-decoration: none;
  }
  .linklike:hover { text-decoration: underline; }
  .zero-box {
    padding: 18px 14px; border-radius: var(--oa-radius-lg);
    background: var(--oa-surface-2); border: 1px solid var(--oa-divider);
    text-align: center; display: flex; flex-direction: column; align-items: center; gap: 10px;
  }
  .zero-tile {
    width: 42px; height: 42px; border-radius: 10px;
    background: var(--oa-surface); border: 1px solid var(--oa-divider);
    display: inline-grid; place-items: center;
  }
  .zero-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 4px; width: 100%; }
  .zero-actions .btn.primary { flex: 1 1 180px; }
  a.btn { text-decoration: none; }
  #restart-form { display: none; }
  a.btn.primary { color: var(--oa-accent-text); }

  /* Sign-in choice and code pages */
  .stack { display: flex; flex-direction: column; gap: 10px; margin: 0; }
  .btn.block { width: 100%; }
  .or-line {
    display: flex; align-items: center; gap: 10px; margin: 0;
    font-size: 11.5px; color: var(--oa-text-muted);
  }
  .or-line::before, .or-line::after { content: ""; flex: 1; height: 1px; background: var(--oa-divider); }
  .inp.txt { font: 400 13.5px/1 var(--oa-font-sans); }
  .inp.code { font-size: 18px; letter-spacing: 0.18em; height: 42px; text-align: center; }
  .field-label { font-size: 12px; font-weight: 600; color: var(--oa-text); }
  .row-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }

  @media (max-width: 720px) {
    .oauth-viewport { padding: 0 10px 24px; }
    .consent-card { padding: 20px 16px; }
    .oauth-header .host { display: none; }
    .actions button { flex: 1; }
    .actions .btn { flex: 1; }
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
  gatewayHost: string;
  body: string;
  /** The one inline script, allowed by its hash in the CSP. */
  script?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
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
${opts.script ? `<script>${opts.script}</script>\n` : ""}</body>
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
    '<div class="consent-card" role="main">' +
    `<h1 class="card-h1">${esc(v.title)}</h1>` +
    `<div class="ws-err" role="alert">${esc(v.message)}</div>` +
    '<p class="foot-line">Start connecting again from Claude.</p>' +
    "</div>";
  return page({ title: v.title, gatewayHost: v.gatewayHost, body });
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

const SEC_NOTE = (label: string) =>
  `<div class="sec-note" role="note"><svg width="14" height="14" aria-hidden="true"><use href="#ic-info"/></svg><span>Only approve if you just started this from ${esc(label)}.</span></div>`;

const FOOT =
  '<p class="foot-line">You can disconnect Claude anytime in Settings → Connections.</p>';

const cancelRow = (v: HostedView) =>
  postForm(
    v,
    '<button type="submit" name="decision" value="deny" class="btn" formnovalidate>Cancel</button>',
    "actions",
  );

/** The custom or self-hosted domain box: the disclosure the DoR puts under every state. */
function customBox(
  v: HostedView & { workspaceUrl?: string; problem?: UrlProblem },
  opts: { button: string; value: string; open: boolean; always?: boolean },
): string {
  const err = v.problem ? URL_PROBLEM_COPY[v.problem] : null;
  const box =
    '<div class="custom-box">' +
    '<label for="custom-domain-input" class="custom-label">Custom or self-hosted domain</label>' +
    '<div class="custom-input-row">' +
    `<input id="custom-domain-input" name="workspace_url" class="inp${err ? " err" : ""}" type="text" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false" maxlength="2048" placeholder="https://artifacts.leourbina.com" value="${esc(v.workspaceUrl ?? "")}" aria-invalid="${err ? "true" : "false"}" aria-describedby="custom-domain-msg"${err ? " autofocus" : ""}>` +
    `<button type="submit" name="${opts.value === "approve" ? "decision" : "action"}" value="${opts.value}" class="btn sm">${opts.button}</button>` +
    "</div>" +
    (err
      ? `<div id="custom-domain-msg" class="ws-err" role="alert">${esc(err)}</div>`
      : '<div id="custom-domain-msg" class="ws-hint">Must be a public HTTPS Open Artifacts instance (e.g. <code>artifacts.leourbina.com</code>).</div>') +
    "</div>";
  if (opts.always) return `<div class="custom-disclosure">${box}</div>`;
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
        '<button type="submit" name="action" value="google" class="btn primary block">Continue with Google</button>',
      )
    : "";
  const email = v.email
    ? postForm(
        v,
        '<label for="signin-email" class="field-label">Email</label>' +
          `<input id="signin-email" name="email" class="inp txt${v.emailProblem ? " err" : ""}" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" maxlength="320" placeholder="you@example.com" value="${esc(v.emailValue ?? "")}" aria-invalid="${v.emailProblem ? "true" : "false"}"${v.emailProblem ? ` aria-describedby="signin-email-msg" autofocus` : ""}>` +
          (v.emailProblem
            ? `<div id="signin-email-msg" class="ws-err" role="alert">${esc(v.emailProblem)}</div>`
            : "") +
          `<button type="submit" name="action" value="email_start" class="btn block">Email me a code</button>`,
      )
    : "";
  const body =
    '<div class="consent-card">' +
    clientRow(v.client) +
    `<h1 class="card-h1">Sign in to connect ${esc(label)}</h1>` +
    '<p class="card-lead">Sign in with the email you use for Open Artifacts. We will find your workspaces.</p>' +
    google +
    (v.google && v.email ? '<p class="or-line">or</p>' : "") +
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
    SEC_NOTE(label) +
    cancelRow(v) +
    '<p class="foot-line">You can disconnect Claude anytime in Settings → Connections.</p>' +
    "</div>";
  return page({
    title: `Sign in to connect ${label} to Open Artifacts`,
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
    clientRow(v.client) +
    '<h1 class="card-h1">Check your email</h1>' +
    `<p class="card-lead">We are sending an 8-digit code to <b>${esc(v.email)}</b>. It expires in 10 minutes.</p>` +
    postForm(
      v,
      '<label for="signin-code" class="field-label">Code</label>' +
        `<input id="signin-code" name="code" class="inp code${v.problem ? " err" : ""}" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="16" placeholder="00000000" aria-invalid="${v.problem ? "true" : "false"}"${v.problem ? ' aria-describedby="signin-code-msg"' : ""} autofocus>` +
        (v.problem
          ? `<div id="signin-code-msg" class="ws-err" role="alert">${esc(v.problem)}</div>`
          : "") +
        '<button type="submit" name="action" value="email_verify" class="btn primary block">Verify and continue</button>',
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
    `<div class="sec-note" role="note"><svg width="14" height="14" aria-hidden="true"><use href="#ic-info"/></svg><span>Only enter a code you just asked for from ${esc(label)}.</span></div>` +
    cancelRow(v) +
    "</div>";
  return page({
    title: "Check your email",
    gatewayHost: v.gatewayHost,
    body,
  });
}

// --- The workspace picker ---------------------------------------------------------

export interface PickerWorkspace {
  /** "hosted:" + install id. */
  id: string;
  name: string;
  host: string;
}

export interface PickerView extends HostedView {
  /** The verified address. */
  email: string;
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
  'ok.disabled=n===0;lbl.textContent=n>1?"Approve ("+n+" workspaces)":"Approve";' +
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
  `<div class="who-row">Logged in as <b>${esc(email)}</b><button type="submit" form="restart-form" name="action" value="restart" class="linklike" formnovalidate>Not you?</button></div>`;

export function renderPicker(v: PickerView): string {
  const label = clientLabel(v.client);
  const ws = v.workspaces.slice(0, PICKER_MAX);

  // Zero: nothing to allow. No grant is possible from here.
  if (ws.length === 0) {
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      '<div class="zero-box">' +
      '<div class="zero-tile"><svg width="22" height="22" aria-hidden="true"><use href="#oa-mark"/></svg></div>' +
      '<h1 class="card-h1" style="font-size:17.5px">No workspaces found</h1>' +
      `<div style="font-size:12.5px;color:var(--oa-text-2);max-width:340px">Create an Open Artifacts workspace for <strong>${esc(v.email)}</strong> to connect ${esc(label)}, or sign in with another email.</div>` +
      '<div class="zero-actions">' +
      `<a class="btn primary" href="${esc(v.signupUrl)}">Create a workspace →</a>` +
      '<button type="submit" form="restart-form" name="action" value="restart" class="btn" formnovalidate>Switch account</button>' +
      "</div>" +
      "</div>" +
      customBox(v, {
        button: "Continue",
        value: "hosted_custom",
        open: true,
        always: true,
      }) +
      '<div class="actions"><button type="submit" name="decision" value="deny" class="btn" formnovalidate>Cancel</button></div>' +
      "</form>" +
      restartForm(v);
    return page({
      title: "No workspaces found",
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  const custom = customBox(v, {
    button: "Continue",
    value: "hosted_custom",
    open: false,
  });

  // Single: auto-selected, no checkbox friction.
  if (ws.length === 1) {
    const w = ws[0] as PickerWorkspace;
    const body =
      postFormOpen(v, "picker-form") +
      clientRow(v.client) +
      `<h1 class="card-h1">Allow ${esc(label)} to access ${esc(w.name)}?</h1>` +
      '<div class="ws-row is-default">' +
      `<input type="hidden" name="ws" value="${esc(w.id)}"><input type="hidden" name="default" value="${esc(w.id)}">` +
      '<div class="ws-info">' +
      `<div class="ws-name"><span class="ws-name-t">${esc(w.name)}</span></div>` +
      `<div class="ws-host">${esc(w.host)}</div>` +
      "</div>" +
      '<span class="pill-ok"><svg width="12" height="12" aria-hidden="true"><use href="#ic-check"/></svg>Selected</span>' +
      "</div>" +
      PERMS_HTML +
      custom +
      whoRow(v.email) +
      `<div class="sec-note" role="note"><svg width="14" height="14" aria-hidden="true"><use href="#ic-info"/></svg><span>Only approve if you just started this from ${esc(label)}.</span></div>` +
      '<div class="actions">' +
      '<button type="submit" name="decision" value="deny" class="btn" formnovalidate>Cancel</button>' +
      '<button type="submit" name="action" value="hosted_approve" class="btn primary">Approve</button>' +
      "</div>" +
      FOOT +
      "</form>" +
      restartForm(v);
    return page({
      title: `Allow ${label} to access ${w.name}?`,
      gatewayHost: v.gatewayHost,
      body,
    });
  }

  // Multi: every row checked at first, the first slug the default.
  // Do NOT hard-code `is-default` on multi-workspace rows; `.ws-row:has(.def-radio:checked)`
  // drives the active default highlight in both JS-enabled and JS-disabled modes.
  const rows = ws
    .map(
      (w, i) =>
        '<div class="ws-row checked" data-ws>' +
        `<input type="checkbox" class="ws-check" name="ws" value="${esc(w.id)}" checked aria-label="Allow ${esc(w.name)}">` +
        '<div class="ws-info">' +
        `<div class="ws-name"><span class="ws-name-t">${esc(w.name)}</span></div>` +
        `<div class="ws-host">${esc(w.host)}</div>` +
        "</div>" +
        `<label class="def-btn"><input type="radio" class="def-radio" name="default" value="${esc(w.id)}"${i === 0 ? " checked" : ""} aria-label="Make ${esc(w.name)} the default"><span class="radio-dot"></span><span class="lbl-set">Set default</span><span class="lbl-is">Default</span></label>` +
        "</div>",
    )
    .join("");
  const n = ws.length;
  const body =
    postFormOpen(v, "picker-form") +
    clientRow(v.client) +
    `<h1 class="card-h1">Choose which workspaces ${esc(label)} can access</h1>` +
    `<p class="card-lead">One directory connection can switch between any checked workspaces.</p>` +
    `<div class="ws-list">${rows}</div>` +
    '<div class="ws-err" role="alert" data-none hidden>Select at least one workspace to continue.</div>' +
    `<div class="ws-hint" data-hint>${esc(label)} uses your <strong>Default</strong> workspace unless you ask for another by name.</div>` +
    custom +
    PERMS_HTML +
    whoRow(v.email) +
    `<div class="sec-note" role="note"><svg width="14" height="14" aria-hidden="true"><use href="#ic-info"/></svg><span>Only approve if you just started this from ${esc(label)}.</span></div>` +
    '<div class="actions">' +
    '<button type="submit" name="decision" value="deny" class="btn" formnovalidate>Cancel</button>' +
    `<button type="submit" name="action" value="hosted_approve" class="btn primary" data-approve><span data-approve-lbl>Approve (${n} workspaces)</span></button>` +
    "</div>" +
    FOOT +
    "</form>" +
    restartForm(v);
  return page({
    title: `Choose which workspaces ${label} can access`,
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

/** The picker's one form: every control posts here. */
function postFormOpen(v: HostedView, id: string): string {
  return `<form id="${id}" class="consent-card" method="post" action="/oauth/authorize" novalidate>${hiddenInputs(v)}`;
}
