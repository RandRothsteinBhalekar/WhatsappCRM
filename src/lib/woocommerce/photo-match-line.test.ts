import { describe, expect, it } from 'vitest'
import { formatMatchLine, parseMatchNames, stripMatchLines } from './photo-match-line'

describe('photo match line', () => {
  it('formats names best first, separated by pipes', () => {
    expect(formatMatchLine(['Heritage Motif 7-Piece Set – Sage Green', 'Heritage Motif 7-Piece Set – Stone Grey'])).toBe(
      '[Closest catalogue match: Heritage Motif 7-Piece Set – Sage Green | Heritage Motif 7-Piece Set – Stone Grey]',
    )
  })

  it('returns null when there is nothing to show', () => {
    expect(formatMatchLine([])).toBeNull()
    expect(formatMatchLine(['  '])).toBeNull()
  })

  it('round-trips through parse, keeping order and dropping duplicates', () => {
    const line = formatMatchLine(['Alpha Set – Mint', 'Beta Set – Navy', 'Alpha Set – Mint'])!
    expect(parseMatchNames(`Customer sent a product photo.\n${line}`)).toEqual([
      'Alpha Set – Mint',
      'Beta Set – Navy',
    ])
  })

  it('strips the line so its names never reach the caption parser', () => {
    const text = 'Do you have this in queen\n[Closest catalogue match: Heritage Motif 7-Piece Set – Stone Grey]'
    expect(stripMatchLines(text)).not.toMatch(/Stone Grey|Heritage/)
    expect(stripMatchLines(text)).toMatch(/queen/)
  })
})
