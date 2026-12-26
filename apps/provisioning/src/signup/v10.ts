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
`;
