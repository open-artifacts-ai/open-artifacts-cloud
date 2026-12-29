import { FONT_CSS } from "@oa/provision/auth-fonts";
import { BASE_CSS, SPLIT_CSS } from "@oa/provision/auth-ui";

// The sign-up host's stylesheet (served as /app.css, and inline on the invite
// page): the v10 design of record (dq3Yp4PywsnN2wrB v5), then the states the
// product has that the mock does not draw, built from the same tokens.
export const APP_CSS = `${FONT_CSS}
${BASE_CSS}${SPLIT_CSS}
.entry .lead+.nt{margin-top:22px}
.stack.invite{margin-top:22px}
.panel>.b.cta{margin-top:28px}
.field.flush{margin-top:-6px}
.stack.close{margin-top:8px}
.hp.help{min-height:21px}
.hp.help.tight{min-height:0}
.hp.help.tight:empty{margin:0}
.help.count{justify-content:flex-end}
.hp.help.count:empty{min-height:0;margin:0}
.help.count.near{color:var(--warn)}
.ts{margin-top:12px}
.ts:empty{margin:0}
.lk.back{margin-top:12px;font-size:14px}
.lk.aside{display:block;margin-top:16px;font-size:14px}
.panel h1{overflow-wrap:anywhere}
.nw{white-space:nowrap}
.lab{margin-top:22px;font-size:14px;color:var(--t2)}
.lab+.steps{margin-top:12px;border:0}
.steps .fail .d{box-shadow:inset 0 0 0 1.5px var(--bad);color:var(--bad);font-weight:600}
.steps .fail{color:var(--t1)}
.muted{color:var(--t3)}
.webcase .panel{overflow-wrap:anywhere}
.webcase .who b{margin-right:4px}
/* Phase 2 paid multi-workspace signup (open-artifacts-cloud#1175, DoR HT1D41UweK1f8uqv v4).
   Strictly scoped under .pmw so flag-OFF screens remain byte-for-byte unchanged. */
.pmw{--ok-soft:#e6f4ec}
:root[data-theme=dark] .pmw{--ok-soft:#152f23}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .pmw{--ok-soft:#152f23}}
.tiles.quiet.pmw .q{padding:24px 48px 24px}
.pmw .wm{height:28px}
.pmw-aside{display:flex;align-items:center;gap:12px;font-size:13.5px;color:var(--t2);min-width:0}
.pmw-email{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
.pmw-signout{color:var(--t2);font-size:13.5px;font-weight:500;padding:6px 12px;border-radius:999px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);white-space:nowrap;transition:box-shadow 120ms,color 120ms}
.pmw-signout:hover{color:var(--t1);box-shadow:inset 0 0 0 1px var(--field)}
.tiles.quiet.pmw .body{flex:1;width:100%;max-width:480px;margin:0 auto;padding:48px 0 36px}
.tiles.quiet.pmw .body.pmw-wide{max-width:560px;padding-top:18px;padding-bottom:18px}
.pmw h1{font-size:36px;line-height:1.06;font-weight:500;letter-spacing:-.04em;text-wrap:balance;overflow-wrap:anywhere}
.pmw .lead{margin-top:12px;font-size:15.5px;line-height:1.48;letter-spacing:-.008em;color:var(--t2);text-wrap:pretty}
.pmw .lead b{font-weight:500;color:var(--t1);overflow-wrap:anywhere}
.pmw-back{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:500;color:var(--t2);text-decoration:none;margin-bottom:12px;transition:color 120ms}
.pmw-back:hover{color:var(--t1)}
.pmw-back svg{width:15px;height:15px}
.pmw .stack{display:grid;gap:8px;margin-top:16px}
.pmw .b{gap:8px;transition:background-color 150ms,box-shadow 150ms,transform 150ms}
.pmw .b[disabled]{opacity:.48;cursor:not-allowed;transform:none}
.pmw .b svg{width:17px;height:17px}
.pmw-sec-row{margin-top:14px;display:flex;justify-content:center}
.pmw-lk-btn{display:inline-flex;align-items:center;gap:6px;font-size:14px;font-weight:500;color:var(--accent);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;padding:8px 10px;border-radius:8px}
.pmw-lk-btn:hover{background:var(--accent-soft);text-decoration:none}
.pmw-lk-btn svg{width:15px;height:15px}
.pmw .ws{margin-top:24px;display:grid;gap:8px}
.pmw .w{grid-template-columns:auto minmax(0,1fr) auto;padding:12px 16px 12px 14px;transition:box-shadow 120ms,background-color 120ms}
.pmw button.w:hover{box-shadow:inset 0 0 0 1.5px var(--accent)}
.pmw .w .ic{font-weight:600;font-size:15px;letter-spacing:-.02em}
.pmw .w .ic.pmw-accent{background:var(--accent-soft);color:var(--accent)}
.pmw .w .ic.pmw-mem{background:var(--mem-soft);color:var(--mem)}
.pmw .w .pmw-meta{min-width:0}
.pmw .w .n{font-size:15px}
.pmw .w .pmw-right{display:flex;align-items:center;gap:10px;flex:none}
.pmw .w .pmw-badge{font-size:12px;font-weight:500;color:var(--t2);background:var(--matte);padding:3px 9px;border-radius:999px;white-space:nowrap}
.pmw .w.off .pmw-badge{color:var(--t3)}
.pmw .w .go svg{width:17px;height:17px;color:var(--t3)}
.pmw-divider{margin:18px 0 12px;border-top:1px solid color-mix(in srgb,var(--field) 28%,transparent)}
.pmw-create{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:48px;padding:0 18px;border-radius:16px;background:transparent;color:var(--t1);font-size:14.5px;font-weight:500;box-shadow:inset 0 0 0 1px var(--field);border-style:none;transition:background-color 120ms,box-shadow 120ms}
.pmw-create:hover{background:var(--surface);box-shadow:inset 0 0 0 1.5px var(--accent);color:var(--accent)}
.pmw-create svg{width:17px;height:17px}
.pmw .nt{margin-top:14px;padding:10px 14px;font-size:13.5px;line-height:1.4}
.pmw .nt svg{width:17px;height:17px;margin-top:1.5px}
.pmw .f{margin-top:16px}
.pmw .f label{font-size:13.5px;margin-bottom:7px;color:var(--t1)}
.pmw .in{padding:0 14px;transition:box-shadow 120ms}
.pmw .in input{font-size:15.5px;font-family:var(--mono)}
.pmw .in input::placeholder{color:var(--t3);opacity:.7}
.pmw .in .suf{font-family:var(--mono);font-size:13.5px;padding-left:4px}
.pmw .hp{margin-top:7px;font-size:13px;line-height:1.4;align-items:flex-start;gap:6px;min-height:0}
.pmw .hp svg{width:15px;height:15px;margin-top:1.5px}
.pmw-plan-section{margin-top:16px}
.pmw-plan-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.pmw-plan-head-lbl{font-size:13.5px;font-weight:500;color:var(--t1)}
.pmw-seg{display:inline-flex;align-items:center;background:var(--matte-2);border-radius:999px;padding:3px;gap:2px}
.pmw-seg button{display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border-radius:999px;font-size:12.5px;font-weight:500;color:var(--t2);white-space:nowrap;transition:background 140ms,color 140ms,box-shadow 140ms}
.pmw-seg button[aria-pressed="true"]{background:var(--surface);color:var(--t1);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.pmw-seg-save{font-size:11px;font-weight:600;color:var(--ok);background:var(--ok-soft);padding:1px 6px;border-radius:999px}
.pmw-plan-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.pmw-plan-card{position:relative;display:flex;flex-direction:column;gap:6px;padding:13px 15px;border-radius:16px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);text-align:left;cursor:pointer;transition:box-shadow 140ms,background-color 140ms}
.pmw-plan-card:hover{box-shadow:inset 0 0 0 1.5px var(--field)}
.pmw-plan-card.selected{box-shadow:inset 0 0 0 2px var(--accent);background:linear-gradient(to bottom,color-mix(in srgb,var(--accent-soft) 50%,var(--surface)) 0%,var(--surface) 60%)}
.pmw-plan-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.pmw-plan-name{font-size:15.5px;font-weight:600;letter-spacing:-.015em;color:var(--t1)}
.pmw-plan-radio{width:18px;height:18px;border-radius:50%;box-shadow:inset 0 0 0 1.5px var(--field);display:grid;place-items:center;flex:none;background:var(--surface)}
.pmw-plan-card.selected .pmw-plan-radio{box-shadow:inset 0 0 0 2px var(--accent)}
.pmw-plan-card.selected .pmw-plan-radio::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent)}
.pmw-plan-price-row{display:flex;align-items:baseline;gap:4px;flex-wrap:wrap}
.pmw-plan-price{font-size:24px;font-weight:600;letter-spacing:-.03em;line-height:1.1;color:var(--t1);font-variant-numeric:tabular-nums}
.pmw-plan-unit{font-size:12.5px;color:var(--t2)}
.pmw-plan-bill{font-size:12px;color:var(--t3);line-height:1.35}
.pmw-plan-meta{font-size:12.5px;line-height:1.4;color:var(--t2);padding-top:8px;border-top:1px solid color-mix(in srgb,var(--line) 80%,transparent)}
.pmw-seat-row{margin-top:10px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;border-radius:14px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line)}
.pmw-seat-row[hidden]{display:none}
.pmw-seat-label{font-size:13.5px;font-weight:500;color:var(--t1)}
.pmw-seat-sub{font-size:12px;color:var(--t3)}
.pmw-stepper{display:inline-flex;align-items:center;gap:2px;background:var(--matte);border-radius:10px;padding:3px}
.pmw-stepper button{width:30px;height:30px;border-radius:7px;display:grid;place-items:center;font-size:16px;font-weight:500;color:var(--t1);background:var(--surface);box-shadow:inset 0 0 0 1px var(--line)}
.pmw-stepper button:hover:not([disabled]){box-shadow:inset 0 0 0 1px var(--accent);color:var(--accent)}
.pmw-stepper button[disabled]{opacity:.4;cursor:not-allowed}
.pmw-stepper span{min-width:28px;text-align:center;font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}
.pmw-summary{margin-top:14px;display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:11px 14px;border-radius:12px;background:color-mix(in srgb,var(--surface) 70%,var(--matte));font-size:13.5px;color:var(--t2)}
.pmw-summary strong{font-size:15px;font-weight:600;color:var(--t1);font-variant-numeric:tabular-nums}
.pmw .fine{margin-top:12px;font-size:13px;line-height:1.48;color:var(--t3);text-align:center;text-wrap:pretty}
.pmw .foot{font-size:13px;margin-top:auto;padding-top:12px}
@media (prefers-reduced-motion:reduce){.pmw .pmw-signout,.pmw .pmw-back,.pmw .w,.pmw .pmw-create,.pmw .in,.pmw .pmw-seg button,.pmw .pmw-plan-card{transition:none}}
@container screen (max-width:900px){
 .tiles.quiet.pmw{--r:18px;padding:6px}
 .tiles.quiet.pmw .q{padding:18px 18px 20px}
 .pmw .wm{height:24px}
 .pmw-email{display:none}
 .tiles.quiet.pmw .body{padding-top:32px}
 .tiles.quiet.pmw .body.pmw-wide{padding-top:22px}
 .pmw h1{font-size:30px}
 .pmw-plan-grid{grid-template-columns:1fr}
 .pmw-plan-head{flex-direction:column;align-items:flex-start}
 .pmw .w{padding-right:12px;gap:11px}
 .pmw .w .pmw-badge:not(.pmw-paused){display:none}
 .pmw .foot a{padding:4px 0}
}
`;
