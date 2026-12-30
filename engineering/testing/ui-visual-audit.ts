// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Page } from 'playwright'

export type VisualTheme = 'light' | 'dark' | (string & {})

export interface VisualViewport {
  width: number
  height: number
  label?: string
}

export interface VisualBoundingBox {
  x: number
  y: number
  width: number
  height: number
}

export type VisualViolationType =
  | 'contrast'
  | 'focus-contrast'
  | 'unsupported-color'
  | 'no-contrast-samples'
  | 'horizontal-overflow'
  | 'out-of-bounds'
  | 'overlap'
  | 'missing-container'

export interface VisualAuditViolation {
  type: VisualViolationType
  theme: VisualTheme
  viewport: VisualViewport
  element: string
  selector?: string
  boundingBox?: VisualBoundingBox
  measured?: number
  threshold?: number
  unit?: 'ratio' | 'px'
  message: string
  details?: Record<string, unknown>
}

export interface ContrastTarget {
  selector: string
  label?: string
  minContrast?: number
  pseudo?: '::placeholder'
  mode?: 'text' | 'svg-text-in-rect'
}

export interface FocusContrastTarget {
  selector: string
  label?: string
  minContrast?: number
  mode?: 'outline' | 'svg-stroke' | 'auto'
  expectedColorToken?: string
  focusBeforeCheck?: boolean
  onlyWhenFocused?: boolean
}

export interface ContrastAuditOptions {
  enabled?: boolean
  selectors?: ReadonlyArray<string | ContrastTarget>
  extraSelectors?: ReadonlyArray<string | ContrastTarget>
  checkPlaceholders?: boolean
  minContrast?: number
  minFocusContrast?: number
  checkActiveFocus?: boolean
  focusTargets?: ReadonlyArray<string | FocusContrastTarget>
  excludeSelectors?: readonly string[]
  requireSamples?: boolean
}

export interface BoundsTarget {
  selector: string
  container?: string
  tolerancePx?: number
  axis?: 'both' | 'horizontal' | 'vertical'
  requireMatch?: boolean
}

export interface OverlapGroup {
  selector: string
  container?: string
  tolerancePx?: number
}

export interface LayoutAuditOptions {
  checkHorizontalOverflow?: boolean
  overflowTolerancePx?: number
  withinViewport?: ReadonlyArray<string | BoundsTarget>
  withinContainer?: ReadonlyArray<BoundsTarget & { container: string }>
  noOverlap?: ReadonlyArray<string | OverlapGroup>
  excludeSelectors?: readonly string[]
}

export interface VisualAuditOptions {
  theme?: VisualTheme
  viewport?: VisualViewport
  waitForTransitions?: boolean
  transitionTimeoutMs?: number
  contrast?: boolean | ContrastAuditOptions
  layout?: boolean | LayoutAuditOptions
  excludeSelectors?: readonly string[]
}

export interface VisualMatrixOptions extends Omit<VisualAuditOptions, 'theme' | 'viewport'> {
  themes?: readonly VisualTheme[]
  themeMode?: 'data-theme' | 'color-scheme' | 'both'
  applyTheme?: (page: Page, theme: VisualTheme) => Promise<void>
  viewports?: readonly VisualViewport[]
  beforeAudit?: (page: Page, context: { theme: VisualTheme; viewport: VisualViewport }) => Promise<void>
  restoreViewport?: boolean
}

export interface VisualAuditResult {
  ok: boolean
  theme: VisualTheme
  viewport: VisualViewport
  samples: number
  violations: VisualAuditViolation[]
}

export interface VisualMatrixAuditResult {
  ok: boolean
  runs: VisualAuditResult[]
  violations: VisualAuditViolation[]
}

export class VisualAuditError extends Error {
  readonly violations: VisualAuditViolation[]
  readonly result: VisualAuditResult | VisualMatrixAuditResult

  constructor(message: string, result: VisualAuditResult | VisualMatrixAuditResult) {
    super(message)
    this.name = 'VisualAuditError'
    this.result = result
    this.violations = result.violations
  }
}

export const DEFAULT_MIN_CONTRAST = 4.5
export const DEFAULT_MIN_FOCUS_CONTRAST = 3

export const DEFAULT_CONTRAST_SELECTORS: readonly ContrastTarget[] = [
  { selector: '.ant-tag', label: 'tag' },
  { selector: '.ant-btn:not(.ant-btn-disabled):not(.ant-btn-loading):not([disabled]):not([aria-disabled="true"])', label: 'button' },
  { selector: '.ant-alert', label: 'alert' },
  { selector: '.ant-alert-message', label: '.ant-alert-message' },
  { selector: '.ant-alert-description', label: '.ant-alert-description' },
  { selector: '.ant-tooltip-inner', label: '.ant-tooltip-inner' },
  { selector: '.ant-table-cell', label: '.ant-table-cell' },
  { selector: '.ant-badge-status-text', label: '.ant-badge-status-text' },
  { selector: '.ant-typography', label: '.ant-typography' },
  { selector: '[data-visual-audit-text]', label: 'text' },
]

export const DEFAULT_MATRIX_THEMES: readonly VisualTheme[] = ['light', 'dark']

export const DEFAULT_MATRIX_VIEWPORTS: readonly VisualViewport[] = [
  { width: 1440, height: 1000, label: 'desktop' },
  { width: 390, height: 844, label: 'mobile' },
]

type RgbaTuple = readonly [number, number, number, number]

function parseCssColor(color: string): RgbaTuple {
  const trimmed = color.trim()
  if (trimmed.startsWith('#')) {
    const raw = trimmed.slice(1)
    if (raw.length === 3 || raw.length === 4) {
      const r = Number.parseInt(raw[0]! + raw[0]!, 16)
      const g = Number.parseInt(raw[1]! + raw[1]!, 16)
      const b = Number.parseInt(raw[2]! + raw[2]!, 16)
      const a = raw.length === 4 ? Number.parseInt(raw[3]! + raw[3]!, 16) / 255 : 1
      if ([r, g, b, a].some(Number.isNaN)) throw new Error(`unsupported color: ${color}`)
      return [r, g, b, a]
    }
    if (raw.length === 6 || raw.length === 8) {
      const r = Number.parseInt(raw.slice(0, 2), 16)
      const g = Number.parseInt(raw.slice(2, 4), 16)
      const b = Number.parseInt(raw.slice(4, 6), 16)
      const a = raw.length === 8 ? Number.parseInt(raw.slice(6, 8), 16) / 255 : 1
      if ([r, g, b, a].some(Number.isNaN)) throw new Error(`unsupported color: ${color}`)
      return [r, g, b, a]
    }
    throw new Error(`unsupported color: ${color}`)
  }
  const match = trimmed.match(/rgba?\(([^)]+)\)/)
  if (!match) throw new Error(`unsupported color: ${color}`)
  const parts = match[1]!.split(/[ ,/]+/).filter(Boolean).map(Number)
  if (parts.length < 3 || parts.some(Number.isNaN)) throw new Error(`unsupported color: ${color}`)
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] === undefined ? 1 : parts[3]!]
}

export function contrastRatio(front: string, back: string): number {
  const linear = (channel: number) => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const luminance = (color: string) => {
    const [red, green, blue, alpha] = parseCssColor(color)
    const channels = [
      red * alpha + 255 * (1 - alpha),
      green * alpha + 255 * (1 - alpha),
      blue * alpha + 255 * (1 - alpha),
    ]
    return 0.2126 * linear(channels[0]!) + 0.7152 * linear(channels[1]!) + 0.0722 * linear(channels[2]!)
  }
  const values = [luminance(front), luminance(back)]
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
}

interface NormalizedBrowserConfig {
  contrast: {
    enabled: boolean
    targets: Array<{
      selector: string
      label?: string
      minContrast: number
      pseudo?: '::placeholder'
      mode: 'text' | 'svg-text-in-rect'
    }>
    checkPlaceholders: boolean
    minContrast: number
    minFocusContrast: number
    checkActiveFocus: boolean
    focusTargets: Array<{
      selector: string
      label?: string
      minContrast: number
      mode: 'outline' | 'svg-stroke' | 'auto'
      expectedColorToken?: string
      onlyWhenFocused: boolean
    }>
    excludeSelectors: string[]
    requireSamples: boolean
  }
  layout: {
    enabled: boolean
    checkHorizontalOverflow: boolean
    overflowTolerancePx: number
    boundsChecks: Array<{
      selector: string
      container?: string
      tolerancePx: number
      axis: 'both' | 'horizontal' | 'vertical'
      requireMatch: boolean
    }>
    overlapGroups: Array<{
      selector: string
      container?: string
      tolerancePx: number
    }>
    excludeSelectors: string[]
  }
}

interface RawBrowserAuditOutput {
  detectedTheme: string
  viewportWidth: number
  viewportHeight: number
  samples: number
  violations: Array<{
    type: VisualViolationType
    element: string
    selector?: string
    boundingBox?: VisualBoundingBox
    measured?: number
    threshold?: number
    unit?: 'ratio' | 'px'
    message: string
    details?: Record<string, unknown>
  }>
}

const browserAuditBody = `((config) => {
  const parse = value => {
    if (!value || typeof value !== 'string') return null
    const match = value.match(/rgba?\\(([^)]+)\\)/)
    if (!match) return null
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number)
    if (parts.length < 3 || parts.some(Number.isNaN)) return null
    return [parts[0], parts[1], parts[2], parts[3] === undefined ? 1 : parts[3]]
  }
  const composite = (front, back) => [
    front[0] * front[3] + back[0] * (1 - front[3]),
    front[1] * front[3] + back[1] * (1 - front[3]),
    front[2] * front[3] + back[2] * (1 - front[3]),
  ]
  const linear = channel => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
  }
  const luminance = channels => 0.2126 * linear(channels[0]) + 0.7152 * linear(channels[1]) + 0.0722 * linear(channels[2])
  const ratio = (front, back) => {
    const foreground = composite(front, back)
    const values = [luminance(foreground), luminance(back)]
    return (Math.max.apply(null, values) + 0.05) / (Math.min.apply(null, values) + 0.05)
  }
  const toBox = rect => ({
    x: Number(rect.left.toFixed(2)),
    y: Number(rect.top.toFixed(2)),
    width: Number(rect.width.toFixed(2)),
    height: Number(rect.height.toFixed(2)),
  })
  const visible = element => {
    if (!element || !element.isConnected) return false
    const style = getComputedStyle(element)
    const box = element.getBoundingClientRect()
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && box.width > 0 && box.height > 0
  }
  const isExcluded = (element, excludeSelectors) => {
    for (let i = 0; i < excludeSelectors.length; i++) {
      const sel = excludeSelectors[i]
      if (element.matches(sel) || element.closest(sel)) return true
    }
    return false
  }
  const describeElement = element => {
    if (!element) return '<unknown>'
    const tag = element.tagName ? element.tagName.toLowerCase() : 'node'
    const id = element.id ? '#' + element.id : ''
    let classes = ''
    if (typeof element.className === 'string' && element.className.trim()) {
      classes = '.' + element.className.trim().split(/\\s+/).slice(0, 2).join('.')
    }
    const text = (element.textContent || '').replace(/\\s+/g, ' ').trim()
    const snippet = text ? ' "' + (text.length > 40 ? text.slice(0, 37) + '...' : text) + '"' : ''
    return tag + id + classes + snippet
  }
  const background = element => {
    const layers = []
    for (let current = element; current; current = current.parentElement) {
      const color = parse(getComputedStyle(current).backgroundColor)
      if (color && color[3] > 0) layers.push(color)
      if (color && color[3] >= 1) break
    }
    let result = [255, 255, 255]
    for (let index = layers.length - 1; index >= 0; index--) result = composite(layers[index], result)
    return result
  }
  const opacity = element => {
    let value = 1
    for (let current = element; current; current = current.parentElement) {
      const currentOpacity = Number(getComputedStyle(current).opacity)
      if (Number.isFinite(currentOpacity)) value *= currentOpacity
    }
    return value
  }
  const resolveTokenColor = tokenName => {
    const probe = document.createElement('span')
    probe.style.color = 'var(' + tokenName + ')'
    document.body.append(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    return resolved
  }

  const violations = []
  const samples = { count: 0 }

  if (config.contrast.enabled) {
    const checkTextContrast = (element, label, minContrast, selector, colorOverride) => {
      if (!visible(element) || element.matches(':disabled') || element.closest('[aria-disabled="true"]')) return false
      if (isExcluded(element, config.contrast.excludeSelectors)) return false
      const rawColor = colorOverride || getComputedStyle(element).color
      const foreground = parse(rawColor)
      const box = toBox(element.getBoundingClientRect())
      const desc = describeElement(element)
      if (!foreground) {
        violations.push({
          type: 'unsupported-color',
          element: desc,
          selector,
          boundingBox: box,
          message: (label || desc) + ' unsupported color',
          details: { color: rawColor },
        })
        return false
      }
      foreground[3] *= opacity(element)
      if (foreground[3] === 0) return false
      const value = ratio(foreground, background(element))
      samples.count++
      if (value < minContrast) {
        violations.push({
          type: 'contrast',
          element: desc,
          selector,
          boundingBox: box,
          measured: Number(value.toFixed(2)),
          threshold: minContrast,
          unit: 'ratio',
          message: (label || desc) + ' ' + value.toFixed(2) + ':1 (< ' + minContrast + ':1)',
        })
      }
      return true
    }

    for (const target of config.contrast.targets) {
      document.querySelectorAll(target.selector).forEach(element => {
        if (target.mode === 'svg-text-in-rect') {
          if (isExcluded(element, config.contrast.excludeSelectors)) return
          const group = element.closest('g')
          const rect = group && group.querySelector('rect')
          if (!rect || !visible(rect)) return
          const foreground = parse(getComputedStyle(element).fill)
          const fill = parse(getComputedStyle(rect).fill)
          const box = toBox(element.getBoundingClientRect())
          const desc = describeElement(element)
          if (!foreground || !fill) {
            violations.push({
              type: 'unsupported-color',
              element: desc,
              selector: target.selector,
              boundingBox: box,
              message: (target.label || 'graph text') + ' unsupported color',
            })
            return
          }
          foreground[3] *= opacity(element)
          if (foreground[3] === 0) return
          const value = ratio(foreground, fill)
          samples.count++
          if (value < target.minContrast) {
            violations.push({
              type: 'contrast',
              element: desc,
              selector: target.selector,
              boundingBox: box,
              measured: Number(value.toFixed(2)),
              threshold: target.minContrast,
              unit: 'ratio',
              message: (target.label || 'graph text') + ' ' + (element.textContent || '').trim() + ' ' + value.toFixed(2) + ':1',
            })
          }
          return
        }
        const text = (element.textContent || '').trim()
        const label = target.pseudo === '::placeholder'
          ? 'placeholder ' + (element.getAttribute('placeholder') || '')
          : target.label
            ? (target.label.startsWith('.') || target.label.startsWith('#') || target.label.startsWith('[')
              ? target.label
              : target.label + (text ? ' ' + text : ''))
            : target.selector
        const colorOverride = target.pseudo === '::placeholder'
          ? getComputedStyle(element, '::placeholder').color
          : undefined
        checkTextContrast(element, label, target.minContrast, target.selector, colorOverride)
      })
    }

    if (config.contrast.checkPlaceholders) {
      document.querySelectorAll('input[placeholder], textarea[placeholder]').forEach(input => {
        const placeholder = input.getAttribute('placeholder') || ''
        checkTextContrast(
          input,
          'placeholder ' + placeholder,
          config.contrast.minContrast,
          'input[placeholder], textarea[placeholder]',
          getComputedStyle(input, '::placeholder').color,
        )
      })
    }

    const checkFocusElement = (element, label, minContrast, mode, selector, expectedColorToken) => {
      if (!visible(element) || isExcluded(element, config.contrast.excludeSelectors)) return
      const box = toBox(element.getBoundingClientRect())
      const desc = describeElement(element)
      if (mode === 'svg-stroke' || (mode === 'auto' && element instanceof SVGElement)) {
        const rect = element.tagName.toLowerCase() === 'rect' ? element : element.querySelector('rect')
        if (!rect || !visible(rect)) return
        const rectStyle = getComputedStyle(rect)
        const stroke = parse(rectStyle.stroke)
        const fill = parse(rectStyle.fill)
        if (stroke && fill) {
          const value = ratio(stroke, fill)
          samples.count++
          if (value < minContrast) {
            violations.push({
              type: 'focus-contrast',
              element: desc,
              selector,
              boundingBox: toBox(rect.getBoundingClientRect()),
              measured: Number(value.toFixed(2)),
              threshold: minContrast,
              unit: 'ratio',
              message: (label || 'focus ring') + ' ' + value.toFixed(2) + ':1 (< ' + minContrast + ':1)',
            })
          }
        }
        if (expectedColorToken) {
          const expectedStroke = resolveTokenColor(expectedColorToken)
          if (rectStyle.stroke !== expectedStroke) {
            violations.push({
              type: 'focus-contrast',
              element: desc,
              selector,
              boundingBox: toBox(rect.getBoundingClientRect()),
              message: (label || 'focus ring') + ' does not use token ' + expectedColorToken,
              details: { actual: rectStyle.stroke, expected: expectedStroke, token: expectedColorToken },
            })
          }
        }
        return
      }

      const style = getComputedStyle(element)
      const outlineWidth = Number.parseFloat(style.outlineWidth)
      const hasOutline = style.outlineStyle !== 'none' && Number.isFinite(outlineWidth) && outlineWidth > 0
      if (!hasOutline) {
        if (selector) {
          violations.push({
            type: 'focus-contrast',
            element: desc,
            selector,
            boundingBox: box,
            measured: 0,
            threshold: minContrast,
            unit: 'ratio',
            message: (label || desc) + ' has no visible focus outline',
          })
        }
        return
      }
      const outlineColor = parse(style.outlineColor)
      if (!outlineColor) {
        violations.push({
          type: 'unsupported-color',
          element: desc,
          selector,
          boundingBox: box,
          message: (label || desc) + ' focus outline unsupported color',
          details: { outlineColor: style.outlineColor },
        })
        return
      }
      outlineColor[3] *= opacity(element)
      const outlineOffset = Number.parseFloat(style.outlineOffset)
      const bg = Number.isFinite(outlineOffset) && outlineOffset < 0
        ? background(element)
        : background(element.parentElement || element)
      const value = ratio(outlineColor, bg)
      samples.count++
      if (value < minContrast) {
        violations.push({
          type: 'focus-contrast',
          element: desc,
          selector,
          boundingBox: box,
          measured: Number(value.toFixed(2)),
          threshold: minContrast,
          unit: 'ratio',
          message: (label || 'focus ring ' + desc) + ' ' + value.toFixed(2) + ':1 (< ' + minContrast + ':1)',
        })
      }
      if (expectedColorToken) {
        const expected = resolveTokenColor(expectedColorToken)
        if (style.outlineColor !== expected) {
          violations.push({
            type: 'focus-contrast',
            element: desc,
            selector,
            boundingBox: box,
            message: (label || 'focus ring') + ' does not use token ' + expectedColorToken,
            details: { actual: style.outlineColor, expected, token: expectedColorToken },
          })
        }
      }
    }

    const checkedFocusElements = new Set()
    for (const target of config.contrast.focusTargets) {
      if (target.onlyWhenFocused) {
        const active = document.activeElement
        const matched = active && active.closest(target.selector)
        if (matched) {
          checkedFocusElements.add(matched)
          checkFocusElement(matched, target.label, target.minContrast, target.mode, target.selector, target.expectedColorToken)
        }
      } else {
        document.querySelectorAll(target.selector).forEach(element => {
          checkedFocusElements.add(element)
          checkFocusElement(element, target.label, target.minContrast, target.mode, target.selector, target.expectedColorToken)
        })
      }
    }

    if (config.contrast.checkActiveFocus) {
      const active = document.activeElement
      if (active && active !== document.body && active !== document.documentElement && !checkedFocusElements.has(active)) {
        checkFocusElement(active, undefined, config.contrast.minFocusContrast, 'auto', undefined, undefined)
      }
    }

    if (config.contrast.requireSamples && samples.count === 0) {
      violations.push({
        type: 'no-contrast-samples',
        element: 'document',
        message: 'no contrast samples',
      })
    }
  }

  if (config.layout.enabled) {
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight

    if (config.layout.checkHorizontalOverflow) {
      const scrollWidth = document.documentElement.scrollWidth
      const clientWidth = document.documentElement.clientWidth
      const overflowPx = scrollWidth - clientWidth
      if (overflowPx > config.layout.overflowTolerancePx) {
        violations.push({
          type: 'horizontal-overflow',
          element: 'html',
          boundingBox: { x: 0, y: 0, width: scrollWidth, height: document.documentElement.scrollHeight },
          measured: Number(overflowPx.toFixed(2)),
          threshold: config.layout.overflowTolerancePx,
          unit: 'px',
          message: 'horizontal overflow ' + overflowPx.toFixed(1) + 'px (scrollWidth=' + scrollWidth + ', clientWidth=' + clientWidth + ')',
          details: { scrollWidth, clientWidth },
        })
      }
    }

    for (const check of config.layout.boundsChecks) {
      const elements = Array.from(document.querySelectorAll(check.selector))
        .filter(element => visible(element) && !isExcluded(element, config.layout.excludeSelectors))
      if (check.requireMatch && elements.length === 0) {
        violations.push({
          type: 'missing-container',
          element: check.selector,
          selector: check.selector,
          message: 'expected visible element matching ' + check.selector,
        })
        continue
      }
      for (const element of elements) {
        const inner = element.getBoundingClientRect()
        let outer
        let containerLabel = 'viewport'
        if (check.container) {
          const containerEl = element.closest(check.container) || document.querySelector(check.container)
          if (!containerEl) {
            violations.push({
              type: 'missing-container',
              element: describeElement(element),
              selector: check.selector,
              boundingBox: toBox(inner),
              message: 'container not found: ' + check.container,
              details: { container: check.container },
            })
            continue
          }
          outer = containerEl.getBoundingClientRect()
          containerLabel = check.container
        } else {
          outer = { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight, width: viewportWidth, height: viewportHeight }
        }

        const leftOverflow = outer.left - inner.left
        const rightOverflow = inner.right - outer.right
        const topOverflow = outer.top - inner.top
        const bottomOverflow = inner.bottom - outer.bottom
        const horizontalMax = Math.max(0, leftOverflow, rightOverflow)
        const verticalMax = Math.max(0, topOverflow, bottomOverflow)
        const maxOverflow = check.axis === 'horizontal'
          ? horizontalMax
          : check.axis === 'vertical'
            ? verticalMax
            : Math.max(horizontalMax, verticalMax)

        if (maxOverflow > check.tolerancePx) {
          violations.push({
            type: 'out-of-bounds',
            element: describeElement(element),
            selector: check.selector,
            boundingBox: toBox(inner),
            measured: Number(maxOverflow.toFixed(2)),
            threshold: check.tolerancePx,
            unit: 'px',
            message: describeElement(element) + ' exceeds ' + containerLabel + ' by ' + maxOverflow.toFixed(1) + 'px',
            details: {
              container: containerLabel,
              containerBoundingBox: toBox(outer),
              overflows: {
                left: Number(Math.max(0, leftOverflow).toFixed(2)),
                right: Number(Math.max(0, rightOverflow).toFixed(2)),
                top: Number(Math.max(0, topOverflow).toFixed(2)),
                bottom: Number(Math.max(0, bottomOverflow).toFixed(2)),
              },
            },
          })
        }
      }
    }

    for (const group of config.layout.overlapGroups) {
      const scopes = group.container ? Array.from(document.querySelectorAll(group.container)) : [document]
      for (const scope of scopes) {
        const items = Array.from(scope.querySelectorAll(group.selector))
          .filter(element => visible(element) && !isExcluded(element, config.layout.excludeSelectors))
        const rects = items.map(element => ({ element, rect: element.getBoundingClientRect() }))
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const first = rects[i]
            const second = rects[j]
            if (first.element.contains(second.element) || second.element.contains(first.element)) continue
            const overlapX = Math.min(first.rect.right, second.rect.right) - Math.max(first.rect.left, second.rect.left)
            const overlapY = Math.min(first.rect.bottom, second.rect.bottom) - Math.max(first.rect.top, second.rect.top)
            if (overlapX > group.tolerancePx && overlapY > group.tolerancePx) {
              const overlapDepth = Math.min(overlapX, overlapY)
              violations.push({
                type: 'overlap',
                element: describeElement(first.element),
                selector: group.selector,
                boundingBox: toBox(first.rect),
                measured: Number(overlapDepth.toFixed(2)),
                threshold: group.tolerancePx,
                unit: 'px',
                message: describeElement(first.element) + ' overlaps ' + describeElement(second.element) + ' by ' + overlapX.toFixed(1) + 'x' + overlapY.toFixed(1) + 'px',
                details: {
                  otherElement: describeElement(second.element),
                  otherBoundingBox: toBox(second.rect),
                  overlapWidth: Number(overlapX.toFixed(2)),
                  overlapHeight: Number(overlapY.toFixed(2)),
                },
              })
            }
          }
        }
      }
    }
  }

  const detectedTheme = document.documentElement.dataset.theme
    || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')

  return {
    detectedTheme,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    samples: samples.count,
    violations,
  }
})`

function normalizeContrastOptions(
  input: boolean | ContrastAuditOptions | undefined,
  globalExcludes: readonly string[],
): NormalizedBrowserConfig['contrast'] {
  if (input === false) {
    return {
      enabled: false,
      targets: [],
      checkPlaceholders: false,
      minContrast: DEFAULT_MIN_CONTRAST,
      minFocusContrast: DEFAULT_MIN_FOCUS_CONTRAST,
      checkActiveFocus: false,
      focusTargets: [],
      excludeSelectors: [...globalExcludes],
      requireSamples: false,
    }
  }
  const opts: ContrastAuditOptions = typeof input === 'object' ? input : {}
  const minContrast = opts.minContrast ?? DEFAULT_MIN_CONTRAST
  const minFocusContrast = opts.minFocusContrast ?? DEFAULT_MIN_FOCUS_CONTRAST
  const baseTargets = opts.selectors ?? DEFAULT_CONTRAST_SELECTORS
  const combinedTargets = [...baseTargets, ...(opts.extraSelectors ?? [])]
  const targets = combinedTargets.map(item => {
    if (typeof item === 'string') {
      return { selector: item, minContrast, mode: 'text' as const }
    }
    return {
      selector: item.selector,
      label: item.label,
      minContrast: item.minContrast ?? minContrast,
      pseudo: item.pseudo,
      mode: item.mode ?? 'text',
    }
  })
  const focusTargets = (opts.focusTargets ?? []).map(item => {
    if (typeof item === 'string') {
      return {
        selector: item,
        minContrast: minFocusContrast,
        mode: 'auto' as const,
        onlyWhenFocused: false,
      }
    }
    return {
      selector: item.selector,
      label: item.label,
      minContrast: item.minContrast ?? minFocusContrast,
      mode: item.mode ?? 'auto',
      expectedColorToken: item.expectedColorToken,
      onlyWhenFocused: item.onlyWhenFocused ?? false,
    }
  })

  return {
    enabled: opts.enabled ?? true,
    targets,
    checkPlaceholders: opts.checkPlaceholders ?? true,
    minContrast,
    minFocusContrast,
    checkActiveFocus: opts.checkActiveFocus ?? true,
    focusTargets,
    excludeSelectors: [...globalExcludes, ...(opts.excludeSelectors ?? [])],
    requireSamples: opts.requireSamples ?? true,
  }
}

function normalizeLayoutOptions(
  input: boolean | LayoutAuditOptions | undefined,
  globalExcludes: readonly string[],
): NormalizedBrowserConfig['layout'] {
  if (input === false) {
    return {
      enabled: false,
      checkHorizontalOverflow: false,
      overflowTolerancePx: 1,
      boundsChecks: [],
      overlapGroups: [],
      excludeSelectors: [...globalExcludes],
    }
  }
  const opts: LayoutAuditOptions = typeof input === 'object' ? input : {}
  const boundsChecks: NormalizedBrowserConfig['layout']['boundsChecks'] = []
  for (const item of opts.withinViewport ?? []) {
    if (typeof item === 'string') {
      boundsChecks.push({ selector: item, tolerancePx: 1, axis: 'both', requireMatch: false })
    } else {
      boundsChecks.push({
        selector: item.selector,
        container: item.container,
        tolerancePx: item.tolerancePx ?? 1,
        axis: item.axis ?? 'both',
        requireMatch: item.requireMatch ?? false,
      })
    }
  }
  for (const item of opts.withinContainer ?? []) {
    boundsChecks.push({
      selector: item.selector,
      container: item.container,
      tolerancePx: item.tolerancePx ?? 1,
      axis: item.axis ?? 'both',
      requireMatch: item.requireMatch ?? false,
    })
  }
  const overlapGroups = (opts.noOverlap ?? []).map(item => {
    if (typeof item === 'string') {
      return { selector: item, tolerancePx: 1 }
    }
    return {
      selector: item.selector,
      container: item.container,
      tolerancePx: item.tolerancePx ?? 1,
    }
  })
  return {
    enabled: true,
    checkHorizontalOverflow: opts.checkHorizontalOverflow ?? true,
    overflowTolerancePx: opts.overflowTolerancePx ?? 1,
    boundsChecks,
    overlapGroups,
    excludeSelectors: [...globalExcludes, ...(opts.excludeSelectors ?? [])],
  }
}

export async function waitForVisualStability(page: Page, timeoutMs = 5000): Promise<void> {
  await page.waitForFunction(
    () => document.fonts.status === 'loaded'
      && !document.querySelector('[class*="-enter-prepare"], [class*="-appear-prepare"], [class*="-leave-prepare"]')
      && document.getAnimations().every(animation => {
        if (!(animation instanceof CSSTransition || animation instanceof CSSAnimation)) return true
        if (animation.effect?.getTiming().iterations === Infinity) return true
        return !animation.pending && animation.playState !== 'running'
      }),
    undefined,
    { timeout: timeoutMs },
  )
}

export function formatVisualAuditViolations(
  violations: readonly VisualAuditViolation[],
  heading = 'Visual audit failed',
): string {
  const lines = violations.map(violation => {
    const vp = violation.viewport.label
      ? `${violation.viewport.label} (${violation.viewport.width}x${violation.viewport.height})`
      : `${violation.viewport.width}x${violation.viewport.height}`
    const box = violation.boundingBox
      ? ` @(${violation.boundingBox.x},${violation.boundingBox.y} ${violation.boundingBox.width}x${violation.boundingBox.height})`
      : ''
    return `- [${violation.type}] [${violation.theme} ${vp}] ${violation.message}${box}`
  })
  return `${heading} (${violations.length} violation${violations.length === 1 ? '' : 's'}):\n${lines.join('\n')}`
}

export async function auditPageVisuals(
  page: Page,
  options: VisualAuditOptions = {},
): Promise<VisualAuditResult> {
  const globalExcludes = options.excludeSelectors ?? []
  const contrastConfig = normalizeContrastOptions(options.contrast, globalExcludes)
  const layoutConfig = normalizeLayoutOptions(options.layout, globalExcludes)

  if (typeof options.contrast === 'object' && options.contrast.focusTargets) {
    for (const target of options.contrast.focusTargets) {
      if (typeof target !== 'string' && target.focusBeforeCheck) {
        const locator = page.locator(target.selector).first()
        if (await locator.count()) await locator.focus()
      }
    }
  }

  if (options.waitForTransitions !== false) {
    await waitForVisualStability(page, options.transitionTimeoutMs ?? 5000)
  }

  const browserConfig: NormalizedBrowserConfig = {
    contrast: contrastConfig,
    layout: layoutConfig,
  }
  const raw = await page.evaluate<RawBrowserAuditOutput>(`${browserAuditBody}(${JSON.stringify(browserConfig)})`)

  const theme: VisualTheme = options.theme ?? raw.detectedTheme
  const pageViewport = page.viewportSize()
  const viewport: VisualViewport = options.viewport ?? {
    width: pageViewport?.width ?? raw.viewportWidth,
    height: pageViewport?.height ?? raw.viewportHeight,
  }

  const violations: VisualAuditViolation[] = raw.violations.map(item => ({
    ...item,
    theme,
    viewport,
  }))

  return {
    ok: violations.length === 0,
    theme,
    viewport,
    samples: raw.samples,
    violations,
  }
}

export async function assertPageVisuals(
  page: Page,
  options: VisualAuditOptions = {},
  heading = 'Page visual audit failed',
): Promise<VisualAuditResult> {
  const result = await auditPageVisuals(page, options)
  if (!result.ok) {
    throw new VisualAuditError(formatVisualAuditViolations(result.violations, heading), result)
  }
  return result
}

async function applyDefaultTheme(
  page: Page,
  theme: VisualTheme,
  mode: 'data-theme' | 'color-scheme' | 'both',
): Promise<void> {
  if (mode === 'color-scheme' || mode === 'both') {
    const colorScheme: 'light' | 'dark' | undefined = theme === 'light' ? 'light' : theme === 'dark' ? 'dark' : undefined
    if (colorScheme) {
      await page.emulateMedia({ colorScheme })
    }
  }
  if (mode === 'data-theme' || mode === 'both') {
    await page.evaluate(nextTheme => {
      document.documentElement.dataset.theme = nextTheme
    }, theme)
  }
}

export async function auditVisualMatrix(
  page: Page,
  options: VisualMatrixOptions = {},
): Promise<VisualMatrixAuditResult> {
  const themes = options.themes ?? DEFAULT_MATRIX_THEMES
  const viewports = options.viewports ?? DEFAULT_MATRIX_VIEWPORTS
  const themeMode = options.themeMode ?? 'both'
  const originalViewport = page.viewportSize()
  const runs: VisualAuditResult[] = []

  try {
    for (const theme of themes) {
      if (options.applyTheme) {
        await options.applyTheme(page, theme)
      } else {
        await applyDefaultTheme(page, theme, themeMode)
      }
      for (const viewport of viewports) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height })
        if (options.beforeAudit) {
          await options.beforeAudit(page, { theme, viewport })
        }
        const run = await auditPageVisuals(page, {
          ...options,
          theme,
          viewport,
        })
        runs.push(run)
      }
    }
  } finally {
    if (options.restoreViewport !== false && originalViewport) {
      await page.setViewportSize(originalViewport)
    }
  }

  const violations = runs.flatMap(run => run.violations)
  return {
    ok: violations.length === 0,
    runs,
    violations,
  }
}

export async function assertVisualMatrix(
  page: Page,
  options: VisualMatrixOptions = {},
  heading = 'Visual matrix audit failed',
): Promise<VisualMatrixAuditResult> {
  const result = await auditVisualMatrix(page, options)
  if (!result.ok) {
    throw new VisualAuditError(formatVisualAuditViolations(result.violations, heading), result)
  }
  return result
}
