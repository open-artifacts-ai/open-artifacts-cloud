// Generated once from the v10 design of record (dq3Yp4PywsnN2wrB v5) and then
// owned here: the mock's own CSS, wordmark, marks and Layers picture, shared by
// the sign-up host, the gateway and dispatch's unavailable pages. Plain
// strings only: no inline style attributes, so it works under a strict CSP.

import { MARK_FRAME, WORDMARK } from "./auth-marks.js";

export { bigMark, MARK_FRAME, WORDMARK } from "./auth-marks.js";

/** Tokens, type, controls and the quiet shell. No url() in it. */
export const BASE_CSS = String.raw`/* Tokens: apps/landing/src/styles/landing.css, plus the app's muted and danger text colors */
:root{color-scheme:light;--page:#fff;--matte:#eef0f3;--matte-2:#e2e5ea;--surface:#fff;--t1:#15181c;--t2:#454c56;--t3:#5f6670;--line:#e0e3e8;--field:#7b838f;--accent:#2350d0;--accent-soft:#e7edfc;--accent-2:#9fb4f2;--mem:#6d28d9;--mem-soft:#f1eafe;--ok:#1f7a4d;--bad:#b32a18;--bad-soft:#fbe7e3;--warn:#7a5000;--warn-soft:#fbf0d9;--btn:#15181c;--btn-t:#fff;--mk-ink:#15181c;--mk-acc:#2350d0;--r:22px;--sans:Geist,ui-sans-serif,system-ui,sans-serif;--mono:"Geist Mono",ui-monospace,Menlo,monospace}
:root[data-theme=dark]{color-scheme:dark;--page:#0b0d0f;--matte:#181b1f;--matte-2:#2a2f35;--surface:#1c1f23;--t1:#e9ebee;--t2:#b7bdc6;--t3:#9097a1;--line:#2c3037;--field:#737b87;--accent:#7f9cff;--accent-soft:#1f2a4a;--accent-2:#3d4f8a;--mem:#b79dff;--mem-soft:#2a2145;--ok:#5fd39a;--bad:#ff8a77;--bad-soft:#3a1d19;--warn:#f0b955;--warn-soft:#352a12;--btn:#e9ebee;--btn-t:#15181c;--mk-ink:#e9ebee;--mk-acc:#7f9cff}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){color-scheme:dark;--page:#0b0d0f;--matte:#181b1f;--matte-2:#2a2f35;--surface:#1c1f23;--t1:#e9ebee;--t2:#b7bdc6;--t3:#9097a1;--line:#2c3037;--field:#737b87;--accent:#7f9cff;--accent-soft:#1f2a4a;--accent-2:#3d4f8a;--mem:#b79dff;--mem-soft:#2a2145;--ok:#5fd39a;--bad:#ff8a77;--bad-soft:#3a1d19;--warn:#f0b955;--warn-soft:#352a12;--btn:#e9ebee;--btn-t:#15181c;--mk-ink:#e9ebee;--mk-acc:#7f9cff}}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--t1);font:400 16px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
h1,h2,h3,p,ul,ol,dl,dd{margin:0;padding:0}ul,ol{list-style:none}
button,input,select,textarea{font:inherit;color:inherit}
button{background:none;border:0;padding:0;cursor:pointer}
a{color:var(--accent)}svg{display:block;flex:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}

/* ===== The auth screens ===== */
.screen{container:screen/inline-size;position:relative;min-height:100vh;background:var(--page);overflow:hidden;font-size:16px;text-align:left}
.screen>[hidden]{display:none}
.screen>#split-shell[hidden]{display:grid;visibility:hidden;position:absolute;inset:0;pointer-events:none}
.tiles{display:grid;gap:8px;padding:8px;min-height:100vh;grid-template-columns:40% minmax(0,1fr)}
.tile{position:relative;border-radius:var(--r);overflow:hidden;min-width:0}
.wm{height:30px;width:auto;align-self:flex-start}
.entry{background:var(--matte);display:flex;flex-direction:column;padding:25px 52px 24px}
.entry .body{padding:clamp(56px,13cqh,112px) 0 32px;flex:1;width:100%;max-width:400px}
.entry .body{padding-top:112px}
.entry.tall .body{padding-top:64px}
.screen h1{font-size:38px;line-height:1.04;font-weight:500;letter-spacing:-.042em;text-wrap:balance;overflow-wrap:anywhere}
.lead{margin-top:14px;font-size:16px;line-height:1.45;letter-spacing:-.008em;color:var(--t2);text-wrap:pretty}
.lead b,.who b{font-weight:500;color:var(--t1);overflow-wrap:anywhere}
.stack{display:grid;gap:8px;margin-top:28px}
.b{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:48px;padding:0 20px;border-radius:999px;font-weight:500;font-size:15px;letter-spacing:-.005em;text-decoration:none;transition:background-color .15s,transform .15s}
.b:active{transform:scale(.985)}
.b.pri{background:var(--btn);color:var(--btn-t)}
.b.sec{background:var(--surface);color:var(--t1);box-shadow:inset 0 0 0 1px var(--line)}
.b.pri:hover{background:color-mix(in srgb,var(--btn) 86%,var(--accent))}
.b.sec:hover{box-shadow:inset 0 0 0 1px var(--field)}
.b[disabled]{opacity:.5;cursor:not-allowed;transform:none}
.b.busy[disabled]{opacity:.8}
.b svg{width:18px;height:18px}
.lk{color:var(--accent);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;font-weight:500}
.or{display:flex;align-items:center;gap:12px;color:var(--t3);font-size:13px;margin:18px 0}
.or::before,.or::after{content:"";flex:1;border-top:1px solid color-mix(in srgb,var(--field) 40%,transparent)}
.f{display:block;margin-top:24px}
.f label{display:block;font-size:14px;font-weight:500;margin-bottom:8px}
.in{display:flex;align-items:center;min-height:48px;border-radius:14px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--field);padding:0 16px}
.in:focus-within{box-shadow:inset 0 0 0 2px var(--accent)}
.in.err{box-shadow:inset 0 0 0 2px var(--bad)}
.in input{flex:1;min-width:0;width:100%;background:none;border:0;outline:0;padding:0;height:46px;font-size:16px}
.in input::placeholder{color:var(--t3);opacity:1}
.in .suf{color:var(--t3);font-size:15px;white-space:nowrap}
.in.code{min-height:64px}
.in.code input{font:400 28px/1 var(--mono);letter-spacing:.14em;text-align:center;height:62px}
.in.code input::placeholder{opacity:.45}
.hp{margin-top:8px;font-size:14px;line-height:1.45;color:var(--t3);display:flex;gap:7px}
.hp svg{width:16px;height:16px;margin-top:2px}
.hp.ok{color:var(--ok)}.hp.bad{color:var(--bad)}
.fine{margin-top:20px;font-size:14px;line-height:1.5;color:var(--t3);text-wrap:pretty}
.nt{display:flex;gap:10px;margin-top:22px;padding:12px 14px;border-radius:14px;font-size:14.5px;line-height:1.45;background:var(--accent-soft);color:var(--t1)}
.nt svg{width:18px;height:18px;margin-top:1.5px;color:var(--accent)}
.nt.bad{background:var(--bad-soft)}.nt.bad svg{color:var(--bad)}
.nt.warn{background:var(--warn-soft)}.nt.warn svg{color:var(--warn)}
.nt+.stack{margin-top:16px}
.who{margin-top:20px;display:flex;flex-wrap:wrap;gap:2px 12px;font-size:14px;color:var(--t2)}
.foot{display:flex;gap:20px;font-size:13.5px;color:var(--t3)}
.foot a{color:inherit;text-decoration:none}.foot a:hover{color:var(--t1);text-decoration:underline}
.spin{width:16px;height:16px;border-radius:50%;border:2px solid currentColor;border-top-color:transparent;animation:sp .9s linear infinite;flex:none}
@keyframes sp{to{transform:rotate(1turn)}}
.steps{margin-top:26px;display:grid;gap:14px;font-size:15px}
.steps li{display:grid;grid-template-columns:22px 1fr;gap:12px;align-items:center;color:var(--t3)}
.steps li.on,.steps li.done{color:var(--t1)}
.steps .d{width:22px;height:22px;border-radius:7px;display:grid;place-items:center;box-shadow:inset 0 0 0 1.5px var(--field)}
.steps .done .d{background:var(--accent);box-shadow:none;color:var(--page)}
.steps .on .d{box-shadow:none;color:var(--accent)}
.steps svg{width:14px;height:14px}
.sk{border-radius:12px;background:var(--matte-2);animation:pu 1.6s ease-in-out infinite}
@keyframes pu{50%{opacity:.5}}
.perks{margin-top:24px;border-top:1px solid color-mix(in srgb,var(--field) 40%,transparent)}
.perks li{padding:12px 0;border-bottom:1px solid color-mix(in srgb,var(--field) 40%,transparent);font-size:14.5px;line-height:1.45;color:var(--t2)}
.perks b{font-weight:500;color:var(--t1)}

/* Quiet shell: choosing and stopping. No sky. */
.quiet{grid-template-columns:minmax(0,1fr)}
.quiet .q{background:var(--matte);display:flex;flex-direction:column;padding:25px 52px 24px}
.quiet .body{flex:1;width:100%;max-width:480px;margin:0 auto;padding:44px 0 28px}
.quiet .stop{max-width:440px;padding-top:150px}
.qh{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.big{width:64px;height:64px;margin-bottom:30px}
.big .fr,.pair .fr{fill:var(--mk-ink)}.big .ac,.pair .ac{fill:var(--mk-acc)}
.big .st{fill:none;stroke:var(--mk-acc);stroke-width:2}
.ws{margin-top:24px;display:grid;gap:8px}
.w{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:14px;width:100%;min-height:68px;padding:12px 18px 12px 14px;border-radius:16px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);text-align:left}
button.w:hover{box-shadow:inset 0 0 0 1px var(--accent)}
.w .n{font-weight:500;letter-spacing:-.01em;line-height:1.3;overflow-wrap:anywhere}
.w .h{font:400 12.5px/1.45 var(--mono);color:var(--t3);overflow-wrap:anywhere}
.w .ic{width:40px;height:40px;border-radius:11px;background:var(--matte);display:grid;place-items:center;font-weight:500;color:var(--t1)}
.w .go svg{width:18px;height:18px;color:var(--t3)}
.w.off .ic,.w.off .n{color:var(--t3)}
.w .pl{font-size:13px;color:var(--t2);white-space:nowrap}
.w input[type=checkbox]{width:20px;height:20px;margin:0 0 0 4px;accent-color:var(--accent)}
.df{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--t2);min-height:44px;cursor:pointer;white-space:nowrap}
.df input{width:16px;height:16px;margin:0;accent-color:var(--accent)}
.pm{margin-top:20px;font-size:14px;color:var(--t2);display:grid;gap:7px}
.pm li{display:grid;grid-template-columns:18px 1fr;gap:9px}
.pm svg{width:16px;height:16px;color:var(--accent);margin-top:2.5px}
.two{display:grid;grid-template-columns:1fr 2fr;gap:8px;margin-top:22px}
.pair{display:flex;align-items:center;gap:12px}
.pair .ic2{width:44px;height:44px;border-radius:13px;background:var(--surface);display:grid;place-items:center;box-shadow:inset 0 0 0 1px var(--line)}
.pair svg{width:24px;height:24px}.pair{margin-bottom:22px;color:var(--t3)}

@media (prefers-reduced-motion:reduce){.spin,.sk{animation-duration:0s;animation:none}.b{transition:none}}

@container screen (max-width:900px){
 .tiles{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 1fr;--r:18px}
 .quiet{grid-template-rows:1fr}
 .entry{padding:0 20px 20px}
 .entry>.wm{display:none}
 .entry .body,.entry.tall .body{padding-top:32px;max-width:480px;margin:0 auto}
 .screen h1{font-size:33px}
 .quiet .q{padding:20px 20px 20px}
 .quiet .wm{height:25px}
 .quiet .body{padding-top:36px}
 .quiet .stop{padding-top:120px}
 .foot a{padding:6px 0}
 .w{padding-right:14px;gap:12px}
 .w.pick{grid-template-columns:auto 1fr}
 .w.pick .df{grid-column:2;min-height:32px}
}
.f label .opt{font-weight:400;color:var(--t3)}
.in textarea{flex:1;min-width:0;width:100%;background:none;border:0;outline:0;padding:12px 0;font-size:16px;line-height:1.45;resize:vertical;min-height:72px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chips:empty,.sugg:empty{margin:0}
.sugg{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.chip,.sugg button{border-radius:999px;padding:5px 13px;font-size:13.5px;background:var(--surface);color:var(--t1);box-shadow:inset 0 0 0 1px var(--line)}
.chip.sel{box-shadow:inset 0 0 0 1px var(--accent);background:var(--accent-soft)}
`;

/** The sky tile and the animated Layers picture (split layout only). */
export const SPLIT_CSS = String.raw`/* The sky tile, straight from the landing hero */
.sky{background:radial-gradient(ellipse 75% 69% at 112% 86%,#ff6237 4%,#ff927a 32%,#ffaac8 50%,transparent 84%),radial-gradient(ellipse 70% 75% at 23% 0%,#82bedf 0%,#385cff 63%,transparent),#1834d7;color:#fff}
.sky::before,.sky::after{content:"";position:absolute;inset:0}
.sky::before{background:linear-gradient(165deg,#88ceff00 0%,#7ba7fd44 45%,#1024cf 92%);clip-path:polygon(0 100%,0 0,27% 0,100% 78%,100% 100%)}
.sky::after{background:linear-gradient(18deg,#040b6d,#1239ff 38%,#6645ff00 70%);clip-path:polygon(0 20%,81% 100%,0 100%)}
.bend{position:absolute;inset:-15%;background:repeating-radial-gradient(ellipse 130% 113% at 0% 112%,transparent 0 7px,#fff3 7.6px,transparent 8px);-webkit-mask-image:linear-gradient(137deg,#0000 22%,#000 55%,#0000 75%);mask-image:linear-gradient(137deg,#0000 22%,#000 55%,#0000 75%)}
.sky .wm{display:none;--mk-ink:#fff;--mk-acc:#a9bcff}
.tag{position:absolute;z-index:3;left:44px;bottom:38px;max-width:15.5em;font-size:29px;line-height:1.12;font-weight:500;letter-spacing:-.036em;text-wrap:balance}
.scene{position:absolute;z-index:2;left:0;right:0;top:0;height:640px}
.scene>svg{display:block;position:absolute;left:50%;top:0;width:min(752px,100%);height:auto;transform:translateX(-50%);overflow:visible}
.scene text{font-family:var(--sans);font-weight:500;font-size:15.5px;fill:#fff;letter-spacing:-.01em}
.scene text.ini{font-weight:600;fill:#14205c}
.dot,.rg{opacity:0}
.hold0[hidden],.hold0.txt[hidden]{display:none}
.hold0{border:0;cursor:pointer;position:absolute;z-index:4;right:28px;bottom:32px;width:44px;height:44px;border-radius:50%;background:#14205c;color:#fff;display:grid;place-items:center}
.hold0:hover{background:#0b1340}.hold0:focus-visible{outline-color:#fff}.hold0 svg{width:18px;height:18px}
.hold0.txt{display:flex;align-items:center;gap:8px;width:auto;padding:0 18px 0 14px;border-radius:999px;font-size:14px;font-weight:500}
.hold0 .ig,.hold0 span{display:none}.hold0.txt .ip{display:none}.hold0.txt .ig,.hold0.txt span{display:block}
/* Layers in motion. Without .an everything rests in its final place. */
.an .mv,.an .pf,.an .pop,.an .lbl{animation:1s cubic-bezier(.22,.9,.3,1) both;animation-delay:var(--w)}
.an .mv{--w:.7s}.an .m1{animation-name:l-part1}.an .m2{animation-name:l-part2}.an .m3{animation-name:l-part3}
.an .pf{--w:.8s;animation-name:l-fade}
.an .pop{animation-name:l-pop;animation-duration:.55s}
.an .p1{transform-origin:170px 178px}.an .p2{transform-origin:462px 178px}.an .p3{transform-origin:316px 284px}.an .p4{transform-origin:316px 82px}
.an .p1{--w:1.7s}.an .p4{--w:1.8s}.an .p2{--w:1.9s}.an .p3{--w:2s}
.an .lbl{animation-name:l-lab;animation-duration:.5s}.an .b1{--w:1.5s}.an .b2{--w:1.62s}.an .b3{--w:1.74s}
.an .dot,.an .rg,.an .up,.an .hop,.an .lt rect,.an .lt text{animation:9s ease-in-out infinite;animation-delay:calc(3s + var(--w,0s))}
.an .dot{animation-name:l-dot}
.an .rg{animation-name:l-ring;transform-origin:16px 16px}
.an .up{animation-name:l-lift}.an .u3{animation-name:l-lift3}.an .hop{animation-name:l-hop}
.an .lt rect{animation-name:l-pill}.an .lt text{animation-name:l-word}
.an .q3,.an .u3,.an .b3 .lt *{--w:.9s}.an .q2,.an .u2,.an .b2 .lt *{--w:2.7s}.an .q1,.an .u1,.an .b1 .lt *{--w:4.05s}
.an .h1{--w:0s}.an .h2{--w:7.1s}
.an .h3,.an .h4{animation:none}
.an.held *{animation-play-state:paused!important}
@keyframes l-part1{from{transform:translateY(-117px)}}
@keyframes l-part2{from{transform:translateY(18px)}}
@keyframes l-part3{from{transform:translateY(163px)}}
@keyframes l-fade{from{opacity:0}}
@keyframes l-pop{from{opacity:0;transform:scale(.4)}60%{opacity:1;transform:scale(1.1)}}
@keyframes l-lab{from{opacity:0;transform:translateX(-14px)}}
@keyframes l-dot{0%,2%{opacity:0;transform:translate(170px,178px)}4%{opacity:1;transform:translate(196px,178px)}11%,20%{opacity:1;transform:translate(316px,178px)}30%,36%{opacity:1;transform:translate(316px,325px)}45%,53%{opacity:1;transform:translate(316px,460px)}67%,70%{opacity:1;transform:translate(316px,178px)}78%{opacity:1;transform:translate(436px,178px)}80%,100%{opacity:0;transform:translate(462px,178px)}}
@keyframes l-ring{0%{opacity:0;transform:scale(.1)}3%{opacity:.95}17%,100%{opacity:0;transform:scale(1)}}
@keyframes l-lift{0%,18%,100%{transform:translateY(0)}6%{transform:translateY(-11px)}}
@keyframes l-lift3{0%,18%,100%{transform:translateY(0)}6%{transform:translateY(-5px)}}
@keyframes l-hop{0%,9%,100%{transform:none}4%{transform:translateY(-10px)}}
@keyframes l-pill{0%,20%,100%{fill:#14205c}3%,14%{fill:#fff}}
@keyframes l-word{0%,20%,100%{fill:#fff}3%,14%{fill:#14205c}}

@container screen (max-width:1000px){.hold0.txt{width:44px;padding:0;display:grid}.hold0.txt span{display:none}}
@container screen (max-width:900px){
 .sky{order:-1;height:148px;background:radial-gradient(ellipse 60% 130% at 108% 128%,#ff7340,#ffaca4 46%,transparent 78%),linear-gradient(145deg,#10278f,#2350d0 58%,#4068f0)}
 .sky::before,.sky::after,.bend,.scene .lbl,.scene .pop,.hold0 span,.hold0.txt span{display:none}
 .scene{left:auto;right:0;width:150px;height:148px}
 .scene>svg{left:-6px;top:3px;margin:0;width:167px;height:142px;transform:none}
 .scene .dot circle:first-child{r:40px}.scene .dot circle:last-child{r:20px}
 .hold0,.hold0.txt{right:0;bottom:0;width:44px;padding:0;background:none}.hold0:hover{background:none}
 .hold0 svg{width:24px;height:24px;padding:6px;border-radius:50%;background:#14205c}
 .sky .wm{display:block;position:absolute;left:20px;top:20px;height:25px}
 .tag{left:20px;bottom:17px;font-size:18px;line-height:1.18;letter-spacing:-.024em;max-width:15em}
 .sky .wm{display:block}
}
@media (max-width:389px){.tag{font-size:15px;max-width:176px}}
@media (max-width:359px){.scene,.hold0,.hold0.txt{display:none}.tag{font-size:18px;max-width:15em}}
`;

export const F1 = String.raw`M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z`;

export const F2 = String.raw`M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5z`;

export const F3 = String.raw`M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z`;

export const BIRD = String.raw`<path d="M16 7h.01"/><path d="M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20"/><path d="m20 7 2 .5-2 .5"/><path d="M10 18v3"/><path d="M14 17.75V21"/><path d="M7 18a6 6 0 0 0 3.84-10.61"/>`;

export const RABBIT = String.raw`<path d="M13 16a3 3 0 0 1 2.24 5"/><path d="M18 12h.01"/><path d="M18 21h-8a4 4 0 0 1-4-4 7 7 0 0 1 7-7h.2L9.6 6.4a1 1 0 1 1 2.8-2.8L15.8 7h.2c3.3 0 6 2.7 6 6v1a2 2 0 0 1-2 2h-1a3 3 0 0 0-3 3"/><path d="M20 8.54V4a2 2 0 1 0-4 0v3"/><path d="M7.612 12.524a3 3 0 1 0-1.6 4.3"/>`;

export const GOOGLE_ICON = String.raw`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18A10.96 10.96 0 0 0 1 12c0 1.77.42 3.45 1.18 4.93l3.66-2.84Z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"/></svg>`;

export const MICROSOFT_ICON = String.raw`<svg viewBox="0 0 21 21" aria-hidden="true"><path fill="#F25022" d="M1 1h9v9H1z"/><path fill="#7FBA00" d="M11 1h9v9h-9z"/><path fill="#00A4EF" d="M1 11h9v9H1z"/><path fill="#FFB900" d="M11 11h9v9h-9z"/></svg>`;

export const GITHUB_ICON = String.raw`<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>`;

export const APPLE_ICON = String.raw`<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43Zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45Z"/></svg>`;

export const CLAUDE_ICON = String.raw`<svg viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>`;

const line = (d: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const INFO_ICON = line(
  '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
);
export const CHECK_ICON = line('<path d="m5 12.5 4.5 4.5L19 7.5"/>');
export const GO_ICON = line('<path d="M5 12h14M13 6l6 6-6 6"/>');

export const FOOT =
  '<nav class="foot" aria-label="Open Artifacts"><a href="https://docs.open-artifacts.com" target="_blank" rel="noopener noreferrer">Docs</a><a href="https://open-artifacts.com/privacy/" target="_blank" rel="noopener noreferrer">Privacy</a><a href="https://open-artifacts.com/terms/" target="_blank" rel="noopener noreferrer">Terms</a></nav>';

/** The one line the sky tile says, on every split screen. */
export const PITCH =
  "The context, memory and communication layer for humans and agents.";

// Layers: the mark pulled apart into the three things the pitch names.
function layers(): string {
  const X = 316;
  const K = 9.4;
  const iso = (y: number) =>
    `matrix(${0.866 * K} ${0.5 * K} ${-0.866 * K} ${0.5 * K} ${X} ${y - 16 * K})`;
  const solid = (
    d: string,
    y: number,
    h: number,
    side: string,
    top: string,
  ) => {
    let o = "";
    for (let i = 0; i < h; i++)
      o += `<path d="${d}" transform="${iso(y - i)}" fill="${side}"/>`;
    return `${o}<path d="${d}" transform="${iso(y - h)}" fill="${top}"/>`;
  };
  const plate = (y: number) =>
    `<rect width="32" height="32" rx="4.5" transform="${iso(y)}" fill="#0d1f9e" fill-opacity=".34" stroke="#fff" stroke-opacity=".5" stroke-width=".13"/>`;
  const label = (y: number, width: number, t: string) =>
    `<path d="M${X + 236} ${y}h32" stroke="#fff" stroke-opacity=".7" stroke-width="1.5"/><rect x="${X + 268}" y="${y - 18}" width="${width}" height="36" rx="18" fill="#14205c"/><text x="${X + 282}" y="${y + 5.5}">${t}</text>`;
  const posts = [-236, 236]
    .map(
      (d) =>
        `<path d="M${X + d} 190V460" stroke="#fff" stroke-opacity=".45" stroke-width="1.5" stroke-dasharray="2 6" stroke-linecap="round"/>`,
    )
    .join("");
  const g = (c: string, x: string) => `<g class="${c}">${x}</g>`;
  const ring = (c: string, y: number) =>
    `<g transform="${iso(y)}"><rect class="rg ${c}" width="32" height="32" rx="4.5" fill="none" stroke="#fff" stroke-width=".3"/></g>`;
  const part = (n: number, x: string) => g(`mv m${n}`, g(`up u${n}`, x));
  const floor = (n: number, y: number) =>
    g(`mv m${n}`, g("pf", plate(y)) + ring(`q${n}`, y));
  const token = (n: number, x: string) => g(`pop p${n}`, g(`hop h${n}`, x));
  const tag = (n: number, y: number, w: number, t: string) =>
    g(`lbl b${n}`, g("lt", label(y, w, t)));
  const person = (x: number, y: number, t: string) =>
    `<g transform="translate(${x} ${y})"><circle r="25" fill="#fff"/><text class="ini" y="5.25" text-anchor="middle">${t}</text></g>`;
  const agent = (x: number, y: number, icon: string, c: [string, string]) =>
    `<g transform="translate(${x} ${y})"><rect x="-25" y="-25" width="50" height="50" rx="14" fill="${c[0]}"/><g transform="scale(${(25 * 1.15) / 24}) translate(-12 -12)" fill="none" stroke="${c[1]}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</g></g>`;
  return [
    '<svg viewBox="0 0 752 640">',
    g("pf", posts),
    floor(1, 460),
    part(1, solid(F1, 458, 16, "#9fb0ee", "#fff")),
    floor(2, 325),
    part(2, solid(F2, 323, 16, "#5c78e6", "#a9bcff")),
    floor(3, 190),
    '<g class="dot"><circle r="15" fill="#fff" fill-opacity=".28"/><circle r="7" fill="#fff"/></g>',
    part(3, solid(F3, 188, 26, "#5c78e6", "#a9bcff")),
    token(1, person(X - 146, 178, "MC")),
    token(2, agent(X + 146, 178, BIRD, ["#fbe1ee", "#a3205f"])),
    token(3, person(X, 284, "TO")),
    token(4, agent(X, 82, RABBIT, ["#dcf3e6", "#14683f"])),
    tag(3, 190, 140, "Communication"),
    tag(2, 325, 90, "Memory"),
    tag(1, 460, 88, "Context"),
    "</svg>",
  ].join("");
}

let scene: string | undefined;

const HOLD =
  '<button type="button" class="hold0" hidden><svg class="ip" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg><svg class="ig" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg><span>Play animation</span></button>';

/**
 * Runs the Layers button. Without it the picture rests still. The opening plays
 * once per visit (the start time survives a sign-in round trip); with reduced
 * motion the picture starts still and the button plays it. It only toggles
 * classes and animation clocks, so it sets no style attribute.
 */
export const SCENE_SCRIPT =
  '(function(){var s=document.querySelector(".scene"),b=document.querySelector(".hold0");if(!s||!b)return;' +
  'function label(held){b.classList.toggle("txt",held);b.setAttribute("aria-label",held?"Play animation":"Pause animation")}' +
  "function seek(ms){if(s.getAnimations)s.getAnimations({subtree:true}).forEach(function(a){a.currentTime=ms})}" +
  'var still=matchMedia("(prefers-reduced-motion: reduce)").matches;' +
  'if(!still){s.classList.add("an");try{var t=Number(sessionStorage.getItem("oa-scene")),n=Date.now();' +
  'if(t>0&&n>t)seek(n-t);else sessionStorage.setItem("oa-scene",String(n))}catch(e){}}' +
  "label(still);b.hidden=false;" +
  'b.addEventListener("click",function(){if(!s.classList.contains("an")){s.classList.add("an");seek(2950);label(false)}' +
  'else label(s.classList.toggle("held"))})})();';

/** The split layout: the entry tile beside the sky tile. `body` is trusted HTML. */
export function splitScreen(opts: {
  body: string;
  tall?: boolean;
  bodyId?: string;
}): string {
  scene ??= layers();
  const id = opts.bodyId ? ` id="${opts.bodyId}"` : "";
  return `<div class="screen"><div class="tiles"><main class="tile entry${opts.tall ? " tall" : ""}">${WORDMARK}<div class="body"${id}>${opts.body}</div>${FOOT}</main><div class="tile sky"><div class="bend"></div>${WORDMARK}<div class="scene" aria-hidden="true">${scene}</div><p class="tag">${PITCH}</p>${HOLD}</div></div></div>`;
}

/**
 * The quiet shell: one matte tile, no sky, for choosing and stopping. `aside`
 * sits at the right of the wordmark. `body` is trusted HTML.
 */
export function quietScreen(opts: {
  body: string;
  stop?: boolean;
  aside?: string;
  foot?: boolean;
}): string {
  return `<div class="screen"><div class="tiles quiet"><div class="tile q"><header class="qh">${WORDMARK}${opts.aside ?? ""}</header><main class="body${opts.stop ? " stop" : ""}">${opts.body}</main>${opts.foot === false ? "" : FOOT}</div></div></div>`;
}
