// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const controlConsoleCss = `:root{
  --ui-font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
  --ui-font-size-h2:1.25rem;--ui-font-size-body:14px;--ui-font-size-note:13px;--ui-font-size-caption:12px;--ui-font-size-eyebrow:11px;
  --ui-color-primary:#7855ae;--ui-color-primary-hover:#68459e;--ui-color-primary-deep:#68459e;
  --ui-color-primary-soft:#f1ebf9;--ui-color-primary-faint:#f4f2fa;--ui-color-primary-ghost:#fbfaff;--ui-color-ring:#c0abe4;
  --ui-color-text:#282a35;--ui-color-text-secondary:#535563;--ui-color-nav:#737580;--ui-color-muted:#737580;--ui-color-faint:#8b8d98;
  --ui-color-success:#08783e;--ui-color-success-soft:#e2f5e9;--ui-color-online:#16a34a;
  --ui-color-danger:#a12622;--ui-color-danger-soft:#fde9e7;
  --ui-color-warning:#a54c08;--ui-color-warning-soft:#f9efdb;
  --ui-color-bg:#f7f7fa;--ui-color-surface:#ffffff;--ui-color-surface-sunken:#f3f3f7;--ui-color-fill:#f7f7fa;
  --ui-color-border:#e5e5ed;--ui-color-border-block:#e5e5ed;--ui-color-divider:#e5e5ed;
  --ui-shadow-block:0 1px 2px #18181b08;
  --ui-space-1:8px;--ui-space-2:12px;--ui-space-3:16px;--ui-space-block:16px;
  --ui-block-padding-y:24px;--ui-block-padding-x:24px;--ui-card-padding:18px;
  --ui-border-block:1px solid var(--ui-color-border-block);
  --ui-radius:9px;--ui-radius-card:12px;--ui-radius-block:16px;
  font-family:var(--ui-font-family);color:var(--ui-color-text);background:var(--ui-color-bg);
  --green:var(--ui-color-primary);--green2:var(--ui-color-primary-soft);
  --ink:var(--ui-color-text);--muted:var(--ui-color-muted);
  --line:var(--ui-color-divider);--panel:var(--ui-color-surface);
  --danger:var(--ui-color-danger);--blue:var(--ui-color-primary-deep);
}
body{font-size:var(--ui-font-size-note);line-height:1.45}
.eyebrow{color:var(--ui-color-primary);font-size:var(--ui-font-size-eyebrow);font-weight:800;letter-spacing:.12em}
.brand{font-size:15px;font-weight:700;letter-spacing:0;color:var(--ui-color-primary)}
.muted{color:var(--ui-color-text-secondary)}
.danger{color:var(--ui-color-danger)}
.login{background:var(--ui-color-bg)}
.login-card{padding:var(--ui-block-padding-y) var(--ui-block-padding-x);background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-block);box-shadow:var(--ui-shadow-block)}
.login h1{font-size:var(--ui-font-size-h2);line-height:1.3;margin:var(--ui-space-3) 0 var(--ui-space-1)}
.login p{line-height:1.55}
.login label{font-size:var(--ui-font-size-caption);font-weight:700}
.login input{width:100%;height:var(--ui-control-height);padding:0 11px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text);font-size:var(--ui-font-size-note)}
.login input::placeholder{color:var(--ui-color-muted)}
.login input:focus{outline:2px solid color-mix(in srgb,var(--ui-color-ring) 55%,transparent);border-color:var(--ui-color-primary)}
input[type=checkbox]{min-height:0;accent-color:var(--ui-color-primary)}
button:focus-visible{outline:3px solid var(--ui-color-primary);outline-offset:2px}
.primary{min-height:var(--ui-control-height);border-radius:var(--ui-radius);padding:6px 14px;font-size:var(--ui-font-size-note);font-weight:700;background:var(--ui-color-primary);border:1px solid var(--ui-color-primary);color:var(--ui-color-surface)}
.primary:hover{background:var(--ui-color-primary-hover);border-color:var(--ui-color-primary-hover)}
.login button:disabled{cursor:not-allowed;opacity:.5}
.topbar{height:54px;padding:0 28px;background:var(--ui-color-surface);border-bottom:1px solid var(--ui-color-divider);color:var(--ui-color-text)}
.topbar .brand{display:inline-flex;align-items:center;gap:10px;font-size:16px;font-weight:750;letter-spacing:-.02em;color:var(--ui-color-text)}
.topbar .brand span{color:var(--ui-color-primary)}
.brand-mark{position:relative;width:24px;height:24px;flex:none;border-radius:8px;background:var(--ui-color-primary);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-color-primary) 70%,transparent)}
.brand-mark::before,.brand-mark::after{content:"";position:absolute;width:6px;height:6px;border:2px solid var(--ui-color-surface);border-radius:2px;transform:rotate(45deg)}
.brand-mark::before{left:5px;top:7px}
.brand-mark::after{right:4px;top:4px;opacity:.75}
.top-actions{gap:10px}
.top-actions button{color:var(--ui-color-nav);padding:6px 10px;border-radius:var(--ui-radius);font-size:12px;font-weight:600}
.top-actions button{display:inline-flex;align-items:center;gap:6px}
.top-actions button svg{width:1em;height:1em;vertical-align:-.125em;fill:currentColor}
.top-actions button:hover{background:var(--ui-color-primary-faint);color:var(--ui-color-primary-hover)}
.live{display:inline-flex;align-items:center;gap:7px;padding:4px 10px;border:1px solid var(--ui-color-border);border-radius:999px;background:var(--ui-color-surface-sunken);color:var(--ui-color-text-secondary);font-size:12px;font-weight:600}
.live-dot{width:7px;height:7px;flex:none;border-radius:50%;background:var(--ui-color-online);box-shadow:0 0 0 3px color-mix(in srgb,var(--ui-color-online) 16%,transparent)}
.user-menu-wrap{position:relative}
.top-actions .user-menu-button{display:inline-flex;align-items:center;gap:8px;min-height:34px;padding:3px 9px 3px 4px;border:1px solid transparent;border-radius:var(--ui-radius);color:var(--ui-color-text);background:transparent;font-size:12px;font-weight:600}
.top-actions .user-menu-button:hover{background:var(--ui-color-primary-faint);color:var(--ui-color-primary-hover)}
.user-avatar{display:grid;place-items:center;width:28px;height:28px;flex:none;border-radius:50%;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep);font-size:12px;font-weight:750}
.user-menu{position:absolute;right:0;top:40px;z-index:40;min-width:176px;padding:6px;border:1px solid var(--ui-color-border);border-radius:10px;background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block)}
.user-menu[hidden]{display:none}
.user-menu-meta{padding:8px 10px;margin-bottom:4px;border-bottom:1px solid var(--ui-color-divider);color:var(--ui-color-muted);font-size:11px;white-space:nowrap}
.top-actions .user-menu button{display:block;width:100%;padding:8px 10px;border:0;border-radius:7px;color:var(--ui-color-text);background:transparent;font-size:12px;text-align:left;justify-content:flex-start}
.top-actions .user-menu button:hover{background:var(--ui-color-primary-faint);color:var(--ui-color-primary-hover)}
.shell{grid-template-columns:220px minmax(0,1fr);min-height:calc(100vh - 54px)}
.sidebar{display:flex;flex-direction:column;padding:18px 12px 14px;background:var(--ui-color-surface);border-right:1px solid var(--ui-color-divider)}
.sidebar-foot{display:flex;align-items:center;gap:10px;margin-top:auto;padding:12px 10px 2px;border-top:1px solid var(--ui-color-divider)}
.sidebar-account{min-width:0;flex:1}
.sidebar-account strong{display:block;font-size:12px;color:var(--ui-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sidebar-account span{display:block;font-size:11px;color:var(--ui-color-muted)}
.sidebar button{display:flex;align-items:center;gap:10px;min-height:40px;margin-bottom:4px;padding:9px 12px;border-radius:var(--ui-radius);font-size:13px;font-weight:600;color:var(--ui-color-nav)}
.sidebar button svg{width:17px;height:17px;flex:none;opacity:.82}
.sidebar button:hover{background:var(--ui-color-primary-faint);color:var(--ui-color-primary-hover)}
.sidebar button.active{background:var(--ui-color-primary-soft);color:var(--ui-color-primary-hover)}
.sidebar button.active svg,.sidebar button:hover svg{opacity:1;color:var(--ui-color-primary)}
.main{width:100%;max-width:1660px;margin:0 auto;padding:24px 28px 40px;background:var(--ui-color-bg)}
.titlebar{align-items:center;margin-bottom:14px}
.titlebar h1{font-size:25px;line-height:34px;margin:0;font-weight:750;letter-spacing:-.03em}
.titlebar h1:focus{outline:2px solid var(--ui-color-primary);outline-offset:4px}
table{font-size:var(--ui-font-size-note)}
th,td{padding:10px 12px;border-bottom:1px solid var(--ui-color-divider)}
th{background:var(--ui-color-surface-sunken);color:var(--ui-color-text-secondary);font-size:var(--ui-font-size-caption);font-weight:700;letter-spacing:0;text-transform:none}
tr:hover td{background:var(--ui-color-primary-ghost)}
.toast{background:var(--ui-color-text);color:var(--ui-color-surface)}
.toast.bad{background:var(--ui-color-danger)}
@media(max-width:760px){.shell{grid-template-columns:1fr;grid-template-rows:auto 1fr}
.sidebar{flex-direction:row;padding:var(--ui-space-1) var(--ui-space-2);border-right:0;border-bottom:1px solid var(--ui-color-divider)}
.sidebar-foot{display:none}
.sidebar button{min-height:36px}
.main{padding:var(--ui-space-3)}
}
@media(max-width:620px){.topbar{padding:0 var(--ui-space-2)}
.topbar .brand{white-space:nowrap}
.top-actions{gap:4px;min-width:0;flex-wrap:nowrap}
.top-actions button{white-space:nowrap;padding:5px 4px}
#theme-toggle span,#user-name{display:none}
.live{min-width:0;max-width:26vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.titlebar h1{font-size:23px}
}
:root[data-theme='dark']{
  color-scheme:dark;
  --ui-color-primary:#bd9ff2;--ui-color-primary-hover:#ceb5ff;--ui-color-primary-deep:#d9c6fe;
  --ui-color-primary-soft:#322a42;--ui-color-primary-faint:#2b2537;--ui-color-primary-ghost:#25212c;--ui-color-ring:#a98fd8;
  --ui-color-text:#eae8f0;--ui-color-text-secondary:#cbc9d1;--ui-color-nav:#b1b0b8;--ui-color-muted:#aba9b1;--ui-color-faint:#8c8b92;
  --ui-color-success:#6ecc8a;--ui-color-success-soft:#142d1b;--ui-color-online:#73cb87;
  --ui-color-danger:#ff847d;--ui-color-danger-soft:#3a1d1b;
  --ui-color-warning:#e1a948;--ui-color-warning-soft:#32230a;
  --ui-color-bg:#131218;--ui-color-surface:#1e1d24;--ui-color-surface-sunken:#0f0d14;--ui-color-fill:#26242b;
  --ui-color-border:#37353f;--ui-color-border-block:#37353f;--ui-color-divider:#2d2b35;
  --ui-shadow-block:inset 0 1px 0 #ffffff0a,0 1px 2px #00000052;
}
:root.theme-switching,:root.theme-switching *,:root.theme-switching *::before,:root.theme-switching *::after{transition:background-color .2s ease,border-color .2s ease,color .2s ease,box-shadow .2s ease,fill .2s ease,stroke .2s ease!important}
@media(prefers-reduced-motion:reduce){:root.theme-switching,:root.theme-switching *,:root.theme-switching *::before,:root.theme-switching *::after{transition:none!important}}

`
