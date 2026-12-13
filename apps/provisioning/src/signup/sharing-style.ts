// Screen 3 of Ffht1xTUoNEUCTP3 v3. Served only on the sharing home page.
export const SHARING_CSS = `  :root {
    --oa-font-sans: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    --oa-font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

    --oa-bg: #f6f7f9;
    --oa-surface: #ffffff;
    --oa-surface-2: #f8f9fb;
    --oa-sunken: #eef0f4;
    --oa-text: #111317;
    --oa-text-2: #3d434d;
    --oa-text-muted: #5f6670;
    --oa-border: #bec4cd;
    --oa-border-strong: #9aa3b0;
    --oa-divider: #e3e6ec;

    --oa-accent: #2350d0;
    --oa-accent-hover: #1c41b0;
    --oa-accent-soft: #eaf0ff;
    --oa-accent-fg: #1d44b8;
    --oa-accent-text: #ffffff;

    --oa-success: #15803d;
    --oa-success-soft: #e7f7ed;
    --oa-warning: #9a5b00;
    --oa-warning-soft: #fef3dc;
    --oa-warning-border: #f0cf85;
    --oa-danger: #c62828;
    --oa-danger-soft: #fdecec;
    --oa-danger-border: #f2b8b5;
    --oa-purple: #7c3aed;

    --oa-btn-dark: #111317;
    --oa-btn-dark-text: #ffffff;

    --oa-shadow-1: 0 1px 2px rgba(17, 19, 23, 0.05);
    --oa-shadow-2: 0 8px 24px rgba(17, 19, 23, 0.09), 0 1px 3px rgba(17, 19, 23, 0.05);
  }

@media(prefers-color-scheme:dark){:root{
    --oa-bg: #111317;
    --oa-surface: #171a21;
    --oa-surface-2: #1c2029;
    --oa-sunken: #232834;
    --oa-text: #eef1f6;
    --oa-text-2: #c2c8d4;
    --oa-text-muted: #8f98a8;
    --oa-border: #384050;
    --oa-border-strong: #4e596e;
    --oa-divider: #262c38;

    --oa-accent: #7f9cff;
    --oa-accent-hover: #99b0ff;
    --oa-accent-soft: rgba(127, 156, 255, 0.16);
    --oa-accent-fg: #9db4ff;
    --oa-accent-text: #0b1020;

    --oa-success: #4ade80;
    --oa-success-soft: rgba(74, 222, 128, 0.14);
    --oa-warning: #fbbf24;
    --oa-warning-soft: rgba(251, 191, 36, 0.14);
    --oa-warning-border: rgba(251, 191, 36, 0.34);
    --oa-danger: #f87171;
    --oa-danger-soft: rgba(248, 113, 113, 0.15);
    --oa-danger-border: rgba(248, 113, 113, 0.34);
    --oa-purple: #a78bfa;

    --oa-btn-dark: #eef1f6;
    --oa-btn-dark-text: #111317;

    --oa-shadow-1: 0 1px 2px rgba(0, 0, 0, 0.35);
    --oa-shadow-2: 0 12px 30px rgba(0, 0, 0, 0.45);
  }}
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    background: var(--oa-bg); color: var(--oa-text);
    font: 14px/1.5 var(--oa-font-sans);
    -webkit-font-smoothing: antialiased;
  }
  .btn {
    height: 30px; padding: 0 11px; border-radius: 7px;
    border: 1px solid var(--oa-border); background: var(--oa-surface); color: var(--oa-text);
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    font: 500 12.5px/1 var(--oa-font-sans); cursor: pointer; white-space: nowrap;
    box-shadow: var(--oa-shadow-1);
  }
  .btn:hover { background: var(--oa-surface-2); border-color: var(--oa-border-strong); }
  .btn.accent { background: var(--oa-accent); border-color: var(--oa-accent); color: var(--oa-accent-text); font-weight: 600; }
  .btn.accent:hover { background: var(--oa-accent-hover); border-color: var(--oa-accent-hover); }
  .btn.dark { background: var(--oa-btn-dark); border-color: var(--oa-btn-dark); color: var(--oa-btn-dark-text); font-weight: 600; }
  .btn.danger { color: var(--oa-danger); border-color: var(--oa-danger-border); background: var(--oa-surface); }
  .btn.danger:hover { background: var(--oa-danger-soft); }
  .btn.ghost { background: transparent; border-color: transparent; box-shadow: none; color: var(--oa-text-2); }
  .btn.ghost:hover { background: var(--oa-sunken); color: var(--oa-text); }
  .btn.sm { height: 27px; padding: 0 9px; font-size: 12px; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
    font: 600 11px/1.3 var(--oa-font-sans); white-space: nowrap;
    background: var(--oa-surface-2); color: var(--oa-text-2); border: 1px solid var(--oa-divider);
  }
  .pill.acc { background: var(--oa-accent-soft); color: var(--oa-accent-fg); border-color: transparent; }
  .pill.ok { background: var(--oa-success-soft); color: var(--oa-success); border-color: transparent; }
  .pill.warn { background: var(--oa-warning-soft); color: var(--oa-warning); border-color: var(--oa-warning-border); }
  .pill.err { background: var(--oa-danger-soft); color: var(--oa-danger); border-color: var(--oa-danger-border); }
  .pill.mono { font-family: var(--oa-font-mono); font-size: 10.5px; font-weight: 500; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .s-card {
    border: 1px solid var(--oa-divider); border-radius: 11px;
    background: var(--oa-surface); overflow: hidden; box-shadow: var(--oa-shadow-1);
  }
  .s-card-bd { padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
  .s-card-ft {
    padding: 11px 18px; border-top: 1px solid var(--oa-divider); background: var(--oa-surface-2);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  }
  .s-title { margin: 0; font-size: 15px; font-weight: 650; }
  .s-sub { margin: 2px 0 0; font-size: 12.5px; color: var(--oa-text-muted); line-height: 1.5; }
  .x-wait{display:inline-flex;align-items:center;gap:7px}
  .x-wait::before{content:"";display:inline-block;width:11px;height:11px;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;animation:xshare-spin .8s linear infinite;flex:none}
  @keyframes xshare-spin{to{transform:rotate(1turn)}}
  @media(prefers-reduced-motion:reduce){.x-wait::before{animation:none}}
  button:disabled{opacity:.55;cursor:default}
  button[aria-busy=true]{opacity:1}
  .x-feedback,.x-more{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
  .x-feedback{padding:10px 12px;border-radius:8px;color:var(--oa-danger);background:var(--oa-danger-soft);border:1px solid var(--oa-danger-border)}
  .hm .s-sub{font-size:13px;line-height:1.55;color:var(--oa-text-2);margin:4px 0 0}
  .hm .s-card-ft{justify-content:flex-end;gap:10px}
  .hm .btn{min-height:34px;height:auto;white-space:normal;padding:7px 12px}
  .hm .inst-option{align-items:center;gap:10px;font-size:13px;line-height:1.45}
  .hm input{flex:none;margin:0;width:16px;height:16px;accent-color:var(--oa-accent)}
  .hm .inst-option b{min-width:0;flex:1}
  .hm .inst-option:has(:checked){background:var(--oa-accent-soft);border-color:var(--oa-accent)}
  .hm .inst-option:has(:focus-visible){outline:2px solid var(--oa-accent);outline-offset:2px}
  .hm-list{display:grid;gap:8px;grid-template-columns:minmax(0,1fr)}
  .hm-path{margin:0;border:1px solid var(--oa-divider);border-radius:9px;background:var(--oa-surface-2);font-size:13px}
  .hm-path div{padding:11px 14px}
  .hm-path div+div{border-top:1px solid var(--oa-divider)}
  .hm-path dt{font-size:12px;color:var(--oa-text-muted)}
  .hm-path dd{margin:2px 0 0;font-weight:600;user-select:text}
  .hm-note{font-size:12px;color:var(--oa-text-muted);display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  .hm .x-feedback{display:block}
.hm .s-title:focus{outline:none}
  .inst-option {
    display: flex; align-items: flex-start; gap: 10px; padding: 11px 12px;
    border-radius: 9px; border: 1px solid var(--oa-divider); background: var(--oa-surface);
    cursor: pointer;
  }
  .hm-wrap{padding:42px 18px 80px;min-height:640px;display:grid;align-content:start;justify-items:center;gap:22px}
  .hm-brand{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:650}
  .hm-brand small{color:var(--oa-text-muted);font-size:12px;font-weight:450}
  .hm{max-width:100%;width:100%;min-width:0;overflow-wrap:anywhere}
  .hm-wrap .hm{max-width:496px}
  .hm-wrap .s-card-bd{padding:24px;gap:16px}
  .hm-wrap .s-title{font-size:21px;letter-spacing:-.025em}
  @media(max-width:600px){.hm-wrap{grid-template-columns:minmax(0,1fr);padding:24px 12px;min-height:530px}.hm-wrap .s-card-bd{padding:17px}.hm-brand{flex-wrap:wrap;justify-content:center}.hm .btn{min-height:42px}.hm .s-card-ft{padding:12px}.hm .inst-option{flex-wrap:wrap}.hm .inst-option b{flex-basis:160px}.hm .inst-option .pill{margin-left:26px}}
`;
