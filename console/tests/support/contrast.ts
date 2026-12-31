// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Page } from 'playwright'
import { auditPageVisuals, contrastRatio, type ContrastTarget } from '../../../engineering/testing/ui-visual-audit.js'

export { contrastRatio }

const controlContrastTargets: readonly ContrastTarget[] = [
  { selector: '.ant-tag', label: 'tag' },
  { selector: '#instance-status', label: '#instance-status' },
  { selector: '.control-environment', label: '.control-environment' },
  { selector: '.titlebar .muted', label: '.titlebar .muted' },
  { selector: '.control-dependency-legend', label: '.control-dependency-legend' },
  { selector: '.control-dependency-list-meta', label: '.control-dependency-list-meta' },
  { selector: '.control-dependency-empty', label: '.control-dependency-empty' },
  { selector: '[data-dependency-edge-table] .ant-table-cell', label: '[data-dependency-edge-table] .ant-table-cell' },
  { selector: '.ant-tooltip-inner', label: '.ant-tooltip-inner' },
  { selector: '.ant-alert-message', label: '.ant-alert-message' },
  { selector: '.ant-alert-description', label: '.ant-alert-description' },
  { selector: '.ant-btn:not(.ant-btn-disabled):not(.ant-btn-loading):not([disabled]):not([aria-disabled="true"])', label: 'button' },
  { selector: '.ant-alert', label: 'alert' },
  { selector: '.control-dependency-node text', label: 'graph text', mode: 'svg-text-in-rect' },
  { selector: 'input[placeholder]', label: 'placeholder', pseudo: '::placeholder' },
]

export async function measuredContrast(page: Page): Promise<string[]> {
  const result = await auditPageVisuals(page, {
    layout: false,
    contrast: {
      selectors: controlContrastTargets,
      checkPlaceholders: false,
      minContrast: 4.5,
      minFocusContrast: 3,
      checkActiveFocus: false,
      focusTargets: [{
        selector: '.control-dependency-node',
        label: 'graph focus ring',
        minContrast: 3,
        mode: 'svg-stroke',
        expectedColorToken: '--ui-color-text',
        onlyWhenFocused: true,
      }],
      requireSamples: true,
    },
  })
  return result.violations.map(violation => violation.message)
}
