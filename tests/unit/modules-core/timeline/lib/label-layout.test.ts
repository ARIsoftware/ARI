import { describe, it, expect, vi } from 'vitest'
import {
  keepInside,
  layoutAxisLabels,
  estimateTextWidth,
} from '@/modules-core/timeline/lib/label-layout'

// ─── keepInside ───────────────────────────────────────────────────────────────

describe('keepInside', () => {
  it('leaves a label away from the edges where it is', () => {
    expect(keepInside(500, 100, 1000)).toBe(500)
  })

  it('pushes a label at the right edge inward by its half-width', () => {
    // The chart ends a few days after the last event, so its label sits at the edge.
    expect(keepInside(990, 143, 1000)).toBe(857)
    expect(keepInside(1000, 143, 1000)).toBe(857)
  })

  it('pushes a label at the left edge inward by its half-width', () => {
    expect(keepInside(0, 60, 1000)).toBe(60)
    expect(keepInside(-20, 60, 1000)).toBe(60)
  })

  it('keeps the left edge visible when the box is narrower than the label', () => {
    expect(keepInside(50, 143, 200)).toBe(143)
  })
})

// ─── layoutAxisLabels ─────────────────────────────────────────────────────────

describe('layoutAxisLabels', () => {
  it('keeps labels that fit at their centers', () => {
    const labels = [
      { center: 100, halfWidth: 20, weight: 30 },
      { center: 300, halfWidth: 20, weight: 30 },
    ]
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([100, 300])
  })

  it('pushes a cut-short last label in from the right edge instead of dropping it', () => {
    // 'JAN 2027' when only a few January days show: centered 20px from the edge.
    const labels = [
      { center: 680, halfWidth: 20, weight: 30 }, // 'DEC'
      { center: 980, halfWidth: 52, weight: 2 }, // 'JAN 2027'
    ]
    // May use the 16px padding: right edge at 1016.
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([680, 964])
  })

  it('pushes a short first label in from the left edge', () => {
    expect(layoutAxisLabels([{ center: 10, halfWidth: 26, weight: 5 }], 1000, 16, 8)).toEqual([10])
    expect(layoutAxisLabels([{ center: 2, halfWidth: 26, weight: 5 }], 1000, 16, 8)).toEqual([10])
  })

  it('on overlap keeps the longer segment, even when it comes second', () => {
    // Fit view running to 2040: the Sep–Dec 2026 segment is ~23px wide.
    const labels = [
      { center: 12, halfWidth: 26, weight: 121 }, // '2026'
      { center: 58, halfWidth: 26, weight: 364 }, // '2027'
      { center: 128, halfWidth: 26, weight: 365 }, // '2028'
    ]
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([null, 58, 128])
  })

  it('on overlap drops a cut-short last label next to a full neighbor', () => {
    const labels = [
      { center: 920, halfWidth: 20, weight: 30 }, // right edge 940
      { center: 990, halfWidth: 52, weight: 2 }, // pushed to 964, left edge 912
    ]
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([920, null])
  })

  it('keeps the earlier label on a tie', () => {
    const labels = [
      { center: 100, halfWidth: 30, weight: 10 },
      { center: 130, halfWidth: 30, weight: 10 },
    ]
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([100, null])
  })

  it('a left-out label does not block the ones around it', () => {
    const labels = [
      { center: 100, halfWidth: 50, weight: 10 }, // 50–150
      { center: 155, halfWidth: 10, weight: 1 }, // overlaps both neighbors: left out
      { center: 165, halfWidth: 5, weight: 5 }, // 160 >= 150 + 8: kept
    ]
    expect(layoutAxisLabels(labels, 1000, 16, 8)).toEqual([100, null, 165])
  })
})

// ─── estimateTextWidth ────────────────────────────────────────────────────────

describe('estimateTextWidth', () => {
  const width = (text: string) => estimateTextWidth(text, 10, 20)

  it('counts ordinary characters at the average width', () => {
    expect(width('')).toBe(0)
    expect(width('Gym')).toBe(30)
  })

  it('counts East Asian wide characters at a full em', () => {
    expect(width('会议')).toBe(40)
    expect(width('한')).toBe(20)
    expect(width('Tokyo 東京')).toBe(100)
  })

  it('counts halfwidth katakana as ordinary characters', () => {
    expect(width('ｶﾀ')).toBe(20)
  })

  it('counts an emoji at a full em, adding nothing for selectors and skin tones', () => {
    expect(width('⭐')).toBe(20)
    expect(width('✈️')).toBe(20)
    expect(width('👍🏽')).toBe(20)
  })

  it('errs wide on joined emoji: each emoji in the sequence counts', () => {
    expect(width('👨‍👩‍👧')).toBe(60)
    expect(width('👨‍👩‍👧 trip')).toBe(110)
  })

  it('adds nothing for combining accents', () => {
    expect(width('é')).toBe(10)
  })

  it('does not rely on Intl.Segmenter (missing before Firefox 125)', () => {
    vi.stubGlobal('Intl', Object.assign(Object.create(Intl), { Segmenter: undefined }))
    try {
      expect(width('Gym 会')).toBe(60)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
