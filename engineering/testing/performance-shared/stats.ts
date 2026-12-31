// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DistributionSummary {
  count: number
  min: number
  p50: number
  p95: number
  p99: number
  max: number
  avg: number
}

export function nearestRankPercentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new Error('percentile requires at least one sample')
  if (!Number.isFinite(q) || q <= 0 || q > 1) throw new Error(`invalid quantile: ${q}`)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  return sorted[index]!
}

export function distribution(values: readonly number[]): DistributionSummary {
  if (!values.length || values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('invalid measurement samples')
  }
  const sorted = [...values].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, value) => acc + value, 0)
  return {
    count: sorted.length,
    min: sorted[0]!,
    p50: nearestRankPercentile(sorted, 0.5),
    p95: nearestRankPercentile(sorted, 0.95),
    p99: nearestRankPercentile(sorted, 0.99),
    max: sorted[sorted.length - 1]!,
    avg: sum / sorted.length,
  }
}

export function linearSlope(points: ReadonlyArray<{ x: number; y: number }>): number {
  if (points.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
    throw new Error('trend requires finite samples')
  }
  if (points.length < 2) throw new Error('trend needs at least two samples')
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length
  const variance = points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0)
  if (!variance) throw new Error('trend needs distinct timestamps')
  return points.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0) / variance
}
