import { bigMark, WORDMARK } from "@oa/provision/auth-marks";

/**
 * The 503 a paused or closing install answers from dispatch itself (design
 * v7 5.5); the install's script is never called. Design's W11 copy, one
 * constant per mode. Plain text only: no <, >, &,
 * quotes or em dashes (pinned by a test).
 */
export interface UnavailableCopy {
  readonly title: string;
  readonly body: string;
}

export const PAUSED_COPY: UnavailableCopy = Object.freeze({
  title: "This workspace is paused",
  body: "Nothing in it has been deleted. If you use this workspace, ask its admin when it will be back.",
});

export const CLOSED_COPY: UnavailableCopy = Object.freeze({
  title: "This workspace is closed",
  body: "If you use this workspace, ask its admin about it.",
});

// The v10 design of record (dq3Yp4PywsnN2wrB v5), "Dead ends": the quiet shell
// with the big mark, whose square shows the state. Inline styles and SVG only,
// nothing fetched (so the system font), light and dark. It never names the
// workspace and offers no links. The rules are the mock's, only those this page
// uses: dispatch's bundle has a size budget.
const DARK =
  "color-scheme:dark;--page:#0b0d0f;--matte:#181b1f;--t1:#e9ebee;--t2:#b7bdc6;--mk-ink:#e9ebee;--mk-acc:#7f9cff";
const STYLE =
  ":root{color-scheme:light dark;--page:#fff;--matte:#eef0f3;--t1:#15181c;--t2:#454c56;--mk-ink:#15181c;--mk-acc:#2350d0}" +
  `@media (prefers-color-scheme:dark){:root{${DARK}}}` +
  "*{box-sizing:border-box}h1,p{margin:0}svg{display:block;flex:none}" +
  "body{margin:0;background:var(--page);color:var(--t1);font:400 16px/1.5 ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}" +
  ".q{display:flex;flex-direction:column;min-height:calc(100vh - 16px);margin:8px;padding:25px 52px 24px;border-radius:22px;background:var(--matte)}" +
  ".wm{height:30px;width:auto;align-self:flex-start}" +
  "main{width:100%;max-width:440px;margin:0 auto;padding:150px 0 28px}" +
  ".big{width:64px;height:64px;margin-bottom:30px}.big .fr{fill:var(--mk-ink)}.big .ac{fill:var(--mk-acc)}.big .st{fill:none;stroke:var(--mk-acc);stroke-width:2}" +
  "h1{font-size:38px;line-height:1.04;font-weight:500;letter-spacing:-.042em;text-wrap:balance}" +
  "p{margin-top:14px;line-height:1.45;letter-spacing:-.008em;color:var(--t2);text-wrap:pretty}" +
  "@media (max-width:720px){.q{padding:20px;border-radius:18px}.wm{height:25px}main{padding-top:120px}h1{font-size:33px}}";

const page = (c: UnavailableCopy, mode: "paused" | "closed") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="color-scheme" content="light dark">` +
  `<meta name="robots" content="noindex"><title>${c.title}</title>` +
  `<style>${STYLE}</style></head><body><div class="q">${WORDMARK}` +
  `<main>${bigMark(mode)}<h1>${c.title}</h1><p>${c.body}</p></main></div></body></html>`;

const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
};

/**
 * The same 503 for every method and path: the page when the client accepts
 * HTML, else one line of text; HEAD gets the headers only. Nothing in it
 * names the install, its script or the env, and no Retry-After is sent.
 */
export function unavailable(req: Request, mode: "paused" | "closed") {
  const copy = mode === "paused" ? PAUSED_COPY : CLOSED_COPY;
  const html = (req.headers.get("accept") ?? "")
    .toLowerCase()
    .includes("text/html");
  const body = html ? page(copy, mode) : `${copy.title}. ${copy.body}\n`;
  return new Response(req.method === "HEAD" ? null : body, {
    status: 503,
    headers: {
      ...HEADERS,
      "content-type": html
        ? "text/html; charset=utf-8"
        : "text/plain; charset=utf-8",
    },
  });
}
