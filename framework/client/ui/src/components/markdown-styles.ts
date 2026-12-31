// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const markdownCss = `
.md-outline { width: min(320px, 74vw); max-height: min(420px, 44dvh); overflow: auto; overscroll-behavior: contain; }
.md-reader {
  flex: 1; min-width: 0; min-height: 140px; overflow: auto; overscroll-behavior: contain; container-type: size;
  color: var(--ui-color-text); background: var(--ui-color-surface); line-height: 1.75;
  border: 1px solid var(--ui-color-divider); border-radius: var(--ui-radius-card);
}
.md-reader .md-content { max-width: 56rem; margin: auto; padding: 20px clamp(14px, 4cqw, 36px); overflow-wrap: anywhere; }
.md-reader .md-last-section { min-height: calc(100cqh - 40px); }
.md-reader :is(h1,h2,h3,h4,h5,h6) { line-height: 1.4; font-weight: 600; margin: 1.4em 0 .65em; }
.md-reader h1 { font-size: 1.7em; }
.md-reader h2 { font-size: 1.35em; padding-bottom: .3em; border-bottom: 1px solid var(--ui-color-divider); }
.md-reader h3 { font-size: 1.14em; }
.md-reader :is(p,ul,ol,pre,blockquote,table) { margin: 0 0 1em; }
.md-reader .md-content > :first-child { margin-top: 0; }
.md-reader :is(ul,ol) { padding-left: 1.6em; }
.md-reader li + li { margin-top: .32em; }
.md-reader li > :is(ul,ol) { margin-bottom: 0; }
.md-reader blockquote { border-left: 3px solid var(--ui-color-border); color: var(--ui-color-muted); padding-left: 1em; }
.md-reader hr { border: 0; border-top: 1px solid var(--ui-color-divider); margin: 1.5em 0; }
.md-reader code { background: var(--ui-color-fill); border-radius: 4px; font-size: .9em; padding: .14em .32em; }
.md-reader pre { background: var(--ui-color-surface-sunken); border-radius: var(--ui-radius-card); padding: .85em 1em; overflow: auto; }
.md-reader pre code { padding: 0; background: transparent; }
.md-reader img { max-width: 100%; }
.md-reader table { display: block; overflow: auto; border-collapse: collapse; }
.md-reader :is(th,td) { padding: .35em .75em; border: 1px solid var(--ui-color-border); }
.md-reader th { background: var(--ui-color-surface-sunken); }
`
