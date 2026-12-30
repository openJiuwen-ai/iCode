// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const adoptionStyle = `
  [data-icode-adoption] [hidden]{display:none!important}
  [data-icode-adoption] [data-adoption-nav]{display:flex;flex:none;gap:var(--ui-space-3);border-bottom:1px solid var(--ui-color-divider);padding:0 var(--ui-space-3);margin:0 calc(-1 * var(--ui-space-3))}
  [data-icode-adoption] [data-adoption-nav] button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent;color:var(--ui-color-muted);padding:var(--ui-space-2) 0;font:inherit;white-space:nowrap}
  [data-icode-adoption] [data-adoption-nav] button[aria-selected=true]{color:var(--ui-color-primary);border-bottom-color:var(--ui-color-primary)}
  [data-icode-adoption] [data-adoption-scroll]{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:var(--ui-space-3);padding:var(--ui-space-3) 0;min-width:0}
  [data-icode-adoption] [data-adoption-status]{margin:0!important;overflow-wrap:anywhere;color:var(--ui-color-text-secondary)}
  [data-icode-adoption] [data-adoption-status]:empty{display:none}
  [data-icode-adoption] [data-adoption-existing]{display:flex;flex-direction:column;gap:var(--ui-space-3);min-width:0}
  [data-icode-adoption] h3{font-size:var(--ui-font-size-note);margin:0 0 var(--ui-space-2);font-weight:600}
  [data-icode-adoption] [data-existing-choices]{display:flex;flex-direction:column;gap:var(--ui-space-1)}
  [data-icode-adoption] [data-existing-choice]{display:flex;align-items:center;gap:var(--ui-space-2);padding:var(--ui-space-2);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);min-width:0}
  [data-icode-adoption] [data-existing-choice]:has(input:checked){border-color:var(--ui-color-primary);background:var(--ui-color-primary-soft)}
  [data-icode-adoption] [data-existing-choice] input{flex:none;accent-color:var(--ui-color-primary)}
  [data-icode-adoption] [data-choice-content]{display:flex;flex-direction:column;flex:1;min-width:0;gap:var(--ui-space-1)}
  [data-icode-adoption] [data-choice-path]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);overflow-wrap:anywhere}
  [data-icode-adoption] [data-choice-state]{flex:none;font-size:var(--ui-font-size-note);color:var(--ui-color-muted);overflow-wrap:anywhere}
  [data-icode-adoption] [data-choice-state=attached]{color:var(--ui-color-success)}
  [data-icode-adoption] [data-existing-path]{border-top:1px solid var(--ui-color-divider);padding-top:var(--ui-space-3)}
  [data-icode-adoption] [data-existing-path]>summary{color:var(--ui-color-primary);cursor:pointer}
  [data-icode-adoption] [data-adoption-path-form]{margin:0;padding-top:var(--ui-space-3);min-width:0}
  [data-icode-adoption] [data-adoption-path-form] input{width:100%;min-width:0;box-sizing:border-box}
  [data-icode-adoption] [data-adoption-path-form]>button{justify-self:end}
  [data-icode-adoption] [data-path-result]{margin:0!important;overflow-wrap:anywhere}
  [data-icode-adoption] [data-path-result]:empty{display:none}
  [data-icode-adoption] [data-adoption-footer]{flex:none;display:flex;justify-content:flex-end;align-items:center;gap:var(--ui-space-1);margin:0 calc(-1 * var(--ui-space-3));padding:var(--ui-space-2) var(--ui-space-3);background:var(--ui-color-surface);border-top:1px solid var(--ui-color-divider)}
  [data-icode-adoption] [data-install-actions]{display:contents}
  [data-icode-adoption] [data-install-gate]{display:flex;flex-direction:column;gap:var(--ui-space-2);overflow-wrap:anywhere}
`
