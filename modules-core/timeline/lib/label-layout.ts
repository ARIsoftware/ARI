/**
 * Timeline module - pure label geometry for the chart.
 *
 * Labels are placed from estimated widths (the chart lays them out before the
 * browser has drawn them), so these helpers work in plain px numbers.
 */

/**
 * Where to center a label `halfWidth` px wide on each side so it stays inside a
 * box `width` px wide: as close to `x` as it can be, never nearer than
 * `halfWidth` to either edge (the left edge wins when the box is too narrow).
 * The same rule as CSS `clamp(halfWidth, x, width - halfWidth)`.
 */
export function keepInside(x: number, halfWidth: number, width: number): number {
  return Math.max(halfWidth, Math.min(x, width - halfWidth))
}

export interface AxisLabel {
  /** Preferred center, px from the left edge of the box. */
  center: number
  halfWidth: number
  /** Which label stays when two would overlap: the higher weight. */
  weight: number
}

/**
 * Lays out a row of axis labels in a box `width` px wide. Each label stays at
 * its preferred center unless it would stick out past an edge by more than
 * `edgeRoom` px (the box's side padding); then it is pushed in just enough.
 * Where two labels would come within `gap` px of each other, the one with the
 * higher weight stays (the earlier one on a tie) and the other is left out
 * (null), so labels never overlap.
 */
export function layoutAxisLabels(
  labels: readonly AxisLabel[],
  width: number,
  edgeRoom: number,
  gap: number
): (number | null)[] {
  const centers = labels.map(({ center, halfWidth }) =>
    keepInside(center, Math.max(0, halfWidth - edgeRoom), width)
  )
  const byWeight = labels.map((_, i) => i).sort((a, b) => labels[b].weight - labels[a].weight || a - b)
  const result: (number | null)[] = labels.map(() => null)
  const kept: number[] = []
  for (const i of byWeight) {
    const left = centers[i] - labels[i].halfWidth
    const right = centers[i] + labels[i].halfWidth
    const clear = kept.every(
      (j) =>
        left >= centers[j] + labels[j].halfWidth + gap ||
        right + gap <= centers[j] - labels[j].halfWidth
    )
    if (clear) {
      kept.push(i)
      result[i] = centers[i]
    }
  }
  return result
}

// Characters drawn about a full em wide: emoji and East Asian wide or
// fullwidth scripts (CJK, kana, Hangul, fullwidth forms).
const WIDE =
  /\p{Extended_Pictographic}|[⺀-꓏가-힯豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]/u
// Code points that join or modify the character before them and add no width:
// combining marks, zero-width joiner, variation selectors, skin-tone modifiers.
const ZERO_WIDTH = /[\p{M}‍︀-️\u{1F3FB}-\u{1F3FF}]/u

/**
 * Estimated width of `text` in px: `em` for each wide character, `charWidth`
 * (the font's average) for every other one, nothing for joiners and modifiers.
 * An emoji sequence joined with ZWJ counts each emoji in it, so it errs wide.
 */
export function estimateTextWidth(text: string, charWidth: number, em: number): number {
  let total = 0
  for (const ch of text) {
    if (ZERO_WIDTH.test(ch)) continue
    total += WIDE.test(ch) ? em : charWidth
  }
  return total
}
