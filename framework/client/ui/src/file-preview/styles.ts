// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const filePreviewCss = `
.file-preview-dialog[open] {
  width: min(94vw, 1320px); height: 90dvh; max-width: 100vw; max-height: 100dvh;
  display: flex; flex-direction: column; gap: 12px; padding: 18px;
  border: 1px solid var(--ui-color-border); border-radius: var(--ui-radius-block);
  color: var(--ui-color-text); background: var(--ui-color-surface);
  box-shadow: var(--ui-shadow-block); overflow: auto;
}
.file-preview-dialog::backdrop { background: color-mix(in srgb, var(--ui-color-text) 32%, transparent); }
.file-preview-dialog.fp-full[open] { width: 100vw; height: 100dvh; border: 0; border-radius: 0; }
.file-preview-dialog .fp-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.file-preview-dialog iframe, .file-preview-dialog .fp-image {
  flex: 1; min-height: 140px; min-width: 0; width: 100%; border: 1px solid var(--ui-color-divider);
  background: var(--ui-color-surface-sunken); border-radius: var(--ui-radius-card);
}
.file-preview-dialog iframe { color-scheme: light; background: Canvas; }
.file-preview-dialog .fp-image { display: flex; overflow: auto; }
.file-preview-dialog .fp-image img { flex: none; height: auto; margin: auto; }
.file-preview-dialog .fp-outline { flex: 1 1 150px; min-width: 0; max-width: 260px; }
@media (max-width: 500px) {
  .file-preview-dialog .fp-outline { order: 1; flex-basis: 100%; max-width: 100%; }
}
.file-preview-dialog .fp-path { max-width: 52%; }
.file-preview-dialog .fp-layout, .file-preview-dialog .fp-content {
  display: flex; gap: 12px; min-height: 0; min-width: 0; flex: 1;
}
.file-preview-dialog .fp-content { flex-direction: column; overflow: auto; }
.file-preview-dialog .fp-sidebar {
  flex: 0 0 clamp(220px, 23%, 320px); min-width: 0; overflow: auto;
  border-right: 1px solid var(--ui-color-divider); padding-right: 12px;
}
.file-preview-dialog .fp-sidebar .ant-tree { min-width: max-content; background: transparent; }
.file-preview-dialog .fp-sidebar .ant-tree-treenode { min-height: 32px; align-items: center; }
@media (max-width: 720px) {
  .file-preview-dialog .fp-path { order: 1; flex-basis: 100%; max-width: 100%; }
  .file-preview-dialog .fp-layout { flex-direction: column; }
  .file-preview-dialog .fp-sidebar {
    flex: 0 1 auto; max-height: 23dvh; border-right: 0; border-bottom: 1px solid var(--ui-color-divider); padding: 0 0 8px;
  }
}
`
